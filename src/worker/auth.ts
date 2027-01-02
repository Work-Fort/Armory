// SPDX-License-Identifier: Apache-2.0
// Sign-in with an account of the configured OpenID Connect issuer.
import { MeResponseSchema } from "@workfort/proto";
import { githubOf, identityOf, storeAccount } from "./accounts";
import { discover, oidcClient, profileOf, type Provider } from "./oidc";
import { errorResponse } from "./responses";
import {
  base64Url,
  currentUser,
  endSession,
  randomToken,
  readCookie,
  requirePublisher,
  setCookie,
  startSession,
} from "./session";
import { JSON_TYPE, messageJson } from "./wire";
import { bindDraft, bindHandoff, claimAtSignIn, handoffGone, readToken } from "./workflow-handoffs";

const SIGN_IN_COOKIE = "armory_sign_in";
const SIGN_IN_SECONDS = 10 * 60;
const RETURN_MAX = 512;

/** The page that takes a handoff. */
const SHARE_PAGE = "/submit-workflow";

const callbackUrl = (request: Request) => `${new URL(request.url).origin}/auth/callback`;

async function rateLimited(request: Request, env: Cloudflare.Env): Promise<Response | undefined> {
  const key = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!env.SIGN_IN_RATE_LIMITER || (await env.SIGN_IN_RATE_LIMITER.limit({ key })).success) return undefined;
  return errorResponse(429, "rate_limited", "too many requests", { headers: { "Retry-After": "60" } });
}

const unavailable = () => errorResponse(503, "sign_in_unavailable", "sign-in is not set up");
const unconfirmed = () => errorResponse(502, "issuer_error", "the sign-in was not confirmed: try again later");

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

/** The path as signIn put it in the cookie. */
function keptPath(request: Request, encoded: string): string {
  try {
    return returnPath(request, decodeURIComponent(encoded));
  } catch {
    return "/";
  }
}

interface Started {
  /** Names this sign-in. Only the browser that has the cookie can finish it. */
  state: string;
  location: string;
  cookie: string;
}

/** Prepares a sign-in, after which the browser opens `path`. */
async function prepare(
  request: Request,
  env: Cloudflare.Env,
  path: string,
  promptOf?: (provider: Provider) => string,
): Promise<Started | Response> {
  const limited = await rateLimited(request, env);
  if (limited) return limited;
  const client = oidcClient(env);
  if (!client) return unavailable();
  const provider = await discover(client.issuer);
  if (!provider) return unconfirmed();

  const [state, verifier, nonce] = [randomToken(), randomToken(), randomToken()];
  const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const kept = [state, verifier, nonce, ...(path === "/" ? [] : [encodeURIComponent(path)])].join(".");
  // The endpoint can have a query of its own.
  const location = new URL(provider.authorizationEndpoint);
  for (const [name, value] of Object.entries({
    response_type: "code",
    client_id: client.id,
    redirect_uri: callbackUrl(request),
    scope: "openid profile email",
    state,
    nonce,
    code_challenge: base64Url(new Uint8Array(challenge)),
    code_challenge_method: "S256",
    ...(promptOf && { prompt: promptOf(provider) }),
  })) location.searchParams.set(name, value);
  return { state, location: location.href, cookie: setCookie(request, SIGN_IN_COOKIE, kept, SIGN_IN_SECONDS) };
}

const startedResponse = (status: 201 | 302, { location, cookie }: Started) =>
  new Response(null, { status, headers: { Location: location, "Set-Cookie": cookie } });

/** GET /auth/login: sends the browser to the issuer. ?return_to= is the path to open afterwards. */
export async function signIn(request: Request, env: Cloudflare.Env): Promise<Response> {
  const started = await prepare(request, env, returnPath(request, new URL(request.url).searchParams.get("return_to")));
  return started instanceof Response ? started : startedResponse(302, started);
}

/**
 * POST /auth/login: starts a sign-in that takes a workflow along, and keeps that in D1 meanwhile.
 * Without a query, the body is a ClaimWorkflowHandoffRequest. With ?draft=, the caller gives
 * that draft of theirs to the account that signs in. The web app opens the Location itself,
 * because a form may not lead to another site (form-action in the Content-Security-Policy).
 */
export async function startSignIn(request: Request, env: Cloudflare.Env): Promise<Response> {
  const draft = new URL(request.url).searchParams.get("draft");
  if (draft !== null) {
    const user = await requirePublisher(request, env);
    if (user instanceof Response) return user;
    const started = await prepare(
      request, env, returnPath(request, `${SHARE_PAGE}?draft=${encodeURIComponent(draft)}`), ({ switchPrompt }) => switchPrompt,
    );
    if (started instanceof Response) return started;
    return (await bindDraft(env, draft, user.id, started.state)) ? startedResponse(201, started) : handoffGone();
  }
  const token = await readToken(request);
  if (token instanceof Response) return token;
  const started = await prepare(request, env, `${SHARE_PAGE}?handoff=ended`);
  if (started instanceof Response) return started;
  return (await bindHandoff(env, token, started.state)) ? startedResponse(201, started) : handoffGone();
}

/** GET /auth/callback: the issuer sends the browser back here. */
export async function signInCallback(request: Request, env: Cloudflare.Env): Promise<Response> {
  const response = (await rateLimited(request, env)) ?? (await finishSignIn(request, env));
  // A state is good for one attempt, whatever its result.
  response.headers.append("Set-Cookie", setCookie(request, SIGN_IN_COOKIE, "", 0));
  return response;
}

async function finishSignIn(request: Request, env: Cloudflare.Env): Promise<Response> {
  const client = oidcClient(env);
  if (!client) return unavailable();

  const params = new URL(request.url).searchParams;
  // The path comes last because it can contain dots.
  const [state, verifier, nonce, ...path] = (readCookie(request, SIGN_IN_COOKIE) ?? "").split(".");
  if (!state || !verifier || !nonce || params.get("state") !== state) {
    return errorResponse(400, "invalid_state", "this sign-in has expired or was not started here");
  }
  // RFC 9207: an answer that another issuer gave.
  if ((params.get("iss") ?? client.issuer) !== client.issuer) {
    return errorResponse(400, "wrong_issuer", "another issuer answered this sign-in");
  }
  const code = params.get("code");
  if (!code) return errorResponse(400, "sign_in_refused", "the sign-in was not confirmed");

  const provider = await discover(client.issuer);
  const profile = provider && (await profileOf(client, provider, { code, redirectUri: callbackUrl(request), verifier, nonce }));
  if (!profile) return unconfirmed();
  const account = await storeAccount(env, profile);
  const kept = keptPath(request, path.join("."));
  const claimed = kept.startsWith(SHARE_PAGE) ? await claimAtSignIn(env, state, account.id) : undefined;
  return new Response(null, {
    status: 302,
    headers: {
      Location: claimed === undefined ? kept : `${SHARE_PAGE}?draft=${claimed}`,
      "Set-Cookie": await startSession(request, env, account),
    },
  });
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
      githubUserId: githubOf(user).id,
      githubLogin: githubOf(user).login,
      account: identityOf(user),
      emailVerified: user.hasVerifiedEmail,
      isAdmin: user.isAdmin,
      isBlocked: user.isBlocked,
    },
  });
  return new Response(body, { headers: { "Content-Type": JSON_TYPE } });
}
