// SPDX-License-Identifier: Apache-2.0
// Sign-in with GitHub. These are the only requests the Worker makes to another
// server, and only to fixed URLs.
import { MeResponseSchema } from "@workfort/proto";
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

const callbackUrl = (request: Request) => `${new URL(request.url).origin}/auth/github/callback`;

async function rateLimited(request: Request, env: Cloudflare.Env): Promise<Response | undefined> {
  const key = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!env.SIGN_IN_RATE_LIMITER || (await env.SIGN_IN_RATE_LIMITER.limit({ key })).success) return undefined;
  return errorResponse(429, "rate_limited", "too many requests", { headers: { "Retry-After": "60" } });
}

const unavailable = () => errorResponse(503, "sign_in_unavailable", "sign-in is not set up");

/** GET /auth/github: sends the browser to GitHub. */
export async function githubSignIn(request: Request, env: Cloudflare.Env): Promise<Response> {
  const limited = await rateLimited(request, env);
  if (limited) return limited;
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return unavailable();

  const state = randomToken();
  const verifier = randomToken();
  const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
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
      "Set-Cookie": setCookie(request, OAUTH_COOKIE, `${state}.${verifier}`, OAUTH_SECONDS),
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
  const [state, verifier] = (readCookie(request, OAUTH_COOKIE) ?? "").split(".");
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
    headers: { Location: "/", "Set-Cookie": await startSession(request, env, user) },
  });
}

/**
 * Trades the code for a token, reads who it belongs to and forgets the token.
 * Log nothing from GitHub's answers here: they can contain it.
 */
async function githubUser(
  exchange: Record<string, string>,
): Promise<{ id: number; login: string } | undefined> {
  const answer = await githubJson("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json" },
    body: new URLSearchParams(exchange),
  });
  // GitHub answers 200 without a token if it refuses the code.
  const token = answer?.access_token;
  if (typeof token !== "string" || !token) return undefined;

  const profile = await githubJson("https://api.github.com/user", {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "workfort-armory",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  const { id, login } = profile ?? {};
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 && typeof login === "string" && login
    ? { id, login }
    : undefined;
}

async function githubJson(url: string, init: RequestInit): Promise<Record<string, unknown> | undefined> {
  try {
    const response = await fetch(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    if (response.ok) return await response.json();
    console.error("sign-in: GitHub answered", url, response.status);
  } catch {
    console.error("sign-in: no usable answer from", url);
  }
  return undefined;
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
