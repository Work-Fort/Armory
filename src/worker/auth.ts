// SPDX-License-Identifier: Apache-2.0
// Sign-in with GitHub, and looking up its users. These are the only requests the Worker makes to another
// server, and only to github.com and api.github.com.
import { MeResponseSchema } from "@workfort/proto";
import type { Fields } from "./body";
import { errorResponse } from "./responses";
import {
  base64Url,
  currentUser,
  endSession,
  randomToken,
  readCookie,
  setCookie,
  startSession,
} from "./session";
import { JSON_TYPE, messageJson } from "./wire";

const OAUTH_COOKIE = "armory_oauth";
const OAUTH_SECONDS = 10 * 60;
const GITHUB_TIMEOUT_MS = 10_000;
const RETURN_MAX = 512;

const callbackUrl = (request: Request) => `${new URL(request.url).origin}/auth/github/callback`;

async function rateLimited(request: Request, env: Cloudflare.Env): Promise<Response | undefined> {
  const key = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!env.SIGN_IN_RATE_LIMITER || (await env.SIGN_IN_RATE_LIMITER.limit({ key })).success) return undefined;
  return errorResponse(429, "rate_limited", "too many requests", { headers: { "Retry-After": "60" } });
}

const unavailable = () => errorResponse(503, "sign_in_unavailable", "sign-in is not set up");

/** The path of this site to open after the sign-in, or "/" for anything that isn't one. */
function returnPath(request: Request, path: string | null): string {
  // One leading slash only: browsers read "//host" and "/\host" as another site.
  const isPath = (text: string) => text.length <= RETURN_MAX && /^\/(?![/\\])/.test(text);
  // Browsers drop some control characters, which can join two slashes.
  if (path === null || !isPath(path) || /[\u0000-\u001f\u007f-\u009f]/.test(path)) return "/";
  const { origin } = new URL(request.url);
  const url = new URL(path, origin);
  // Checked again in the form that is sent: "/.//host" becomes "//host", and other scripts get longer.
  const normalized = url.pathname + url.search;
  return url.origin === origin && isPath(normalized) ? normalized : "/";
}

/** The path as githubSignIn put it in the cookie. */
function keptPath(request: Request, encoded: string): string {
  try {
    return returnPath(request, decodeURIComponent(encoded));
  } catch {
    return "/";
  }
}

/** GET /auth/github: sends the browser to GitHub. ?return_to= is the path to open afterwards. */
export async function githubSignIn(request: Request, env: Cloudflare.Env): Promise<Response> {
  const limited = await rateLimited(request, env);
  if (limited) return limited;
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return unavailable();

  const state = randomToken();
  const verifier = randomToken();
  const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const path = returnPath(request, new URL(request.url).searchParams.get("return_to"));
  const kept = [state, verifier, ...(path === "/" ? [] : [encodeURIComponent(path)])].join(".");
  // No "scope": the public profile is all Armory needs.
  const query = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: callbackUrl(request),
    state,
    code_challenge: base64Url(new Uint8Array(challenge)),
    code_challenge_method: "S256",
  });
  return new Response(null, {
    status: 302,
    headers: {
      Location: `https://github.com/login/oauth/authorize?${query.toString()}`,
      "Set-Cookie": setCookie(request, OAUTH_COOKIE, kept, OAUTH_SECONDS),
    },
  });
}

/** GET /auth/github/callback: GitHub sends the browser back here. */
export async function githubCallback(request: Request, env: Cloudflare.Env): Promise<Response> {
  const response = (await rateLimited(request, env)) ?? (await finishSignIn(request, env));
  // A state is good for one attempt, whatever its result.
  response.headers.append("Set-Cookie", setCookie(request, OAUTH_COOKIE, "", 0));
  return response;
}

async function finishSignIn(request: Request, env: Cloudflare.Env): Promise<Response> {
  const { GITHUB_CLIENT_ID: clientId, GITHUB_CLIENT_SECRET: clientSecret } = env;
  if (!clientId || !clientSecret) return unavailable();

  const params = new URL(request.url).searchParams;
  // The path comes last because it can contain dots.
  const [state, verifier, ...path] = (readCookie(request, OAUTH_COOKIE) ?? "").split(".");
  if (!state || !verifier || params.get("state") !== state) {
    return errorResponse(400, "invalid_state", "this sign-in has expired or was not started here");
  }
  const code = params.get("code");
  if (!code) return errorResponse(400, "sign_in_refused", "GitHub did not confirm the sign-in");

  const user = await githubUser({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: callbackUrl(request),
    code_verifier: verifier,
  });
  if (!user) return errorResponse(502, "github_error", "GitHub did not confirm the sign-in");
  return new Response(null, {
    status: 302,
    headers: {
      Location: keptPath(request, path.join(".")),
      "Set-Cookie": await startSession(request, env, user),
    },
  });
}

/**
 * Trades the code for a token, reads who it belongs to and forgets the token.
 * Log nothing from GitHub's answers here: they can contain it.
 */
async function githubUser(
  exchange: Record<string, string>,
): Promise<{ id: number; login: string } | undefined> {
  const { json: answer } = await githubJson("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json" },
    body: new URLSearchParams(exchange),
  });
  // GitHub answers 200 without a token if it refuses the code.
  const token = answer?.access_token;
  if (typeof token !== "string" || !token) return undefined;

  const { json } = await githubJson("https://api.github.com/user", {
    headers: { ...API_HEADERS, Authorization: `Bearer ${token}` },
  });
  return userOf(json);
}

const API_HEADERS = {
  Accept: "application/vnd.github+json",
  "User-Agent": "workfort-armory",
  "X-GitHub-Api-Version": "2022-11-28",
};

function userOf(profile: Record<string, unknown> | undefined): { id: number; login: string } | undefined {
  const { id, login } = profile ?? {};
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 && typeof login === "string" && login
    ? { id, login }
    : undefined;
}

/**
 * The user in the fields github_user_id and github_login, or the response that
 * refuses the request. GitHub must know the ID by that login, so a mistyped ID
 * can't give rights to a stranger or block one. Organizations have an ID and a
 * login too, but can't sign in.
 */
export async function namedUser(
  env: Cloudflare.Env,
  fields: Fields,
): Promise<{ id: number; login: string } | Response> {
  const id = fields.githubId("github_user_id");
  const login = fields.text("github_login", { max: 100 });
  const invalid = fields.refusal();
  if (invalid) return invalid;

  // Without the app's credentials GitHub allows only 60 requests an hour per
  // address, and Workers share their addresses.
  const { GITHUB_CLIENT_ID: clientId, GITHUB_CLIENT_SECRET: clientSecret } = env;
  const { json, status } = await githubJson(`https://api.github.com/user/${String(id)}`, {
    headers: {
      ...API_HEADERS,
      ...(clientId && clientSecret ? { Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}` } : {}),
    },
  });
  if (status === 404) return errorResponse(409, "login_mismatch", `GitHub has no user with the ID ${String(id)}`);
  const user = userOf(json);
  if (user?.id !== id) return errorResponse(502, "github_error", "GitHub did not confirm the user: try again later");
  if (user.login.toLowerCase() !== login.toLowerCase()) {
    return errorResponse(409, "login_mismatch", `the GitHub user with the ID ${String(id)} is ${user.login}`);
  }
  return json?.type === "User"
    ? user
    : errorResponse(409, "not_a_user", `${user.login} is not a user on GitHub, such as an organization`);
}

async function githubJson(
  url: string,
  init: RequestInit,
): Promise<{ status?: number; json?: Record<string, unknown> }> {
  try {
    const response = await fetch(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    if (response.ok) return { status: response.status, json: await response.json() };
    console.error("GitHub answered", url, response.status);
    return { status: response.status };
  } catch {
    console.error("no usable answer from", url);
    return {};
  }
}

/** POST /auth/logout */
export async function logout(request: Request, env: Cloudflare.Env): Promise<Response> {
  return new Response(null, { status: 204, headers: { "Set-Cookie": await endSession(request, env) } });
}

/** GET /api/v1/me */
export async function me(request: Request, env: Cloudflare.Env): Promise<Response> {
  const user = await currentUser(request, env);
  const body = messageJson(MeResponseSchema, {
    authenticated: user !== undefined,
    user: user && {
      githubUserId: BigInt(user.id),
      githubLogin: user.login,
      isAdmin: user.isAdmin,
      isBlocked: user.isBlocked,
    },
  });
  return new Response(body, { headers: { "Content-Type": JSON_TYPE } });
}
