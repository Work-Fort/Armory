// SPDX-License-Identifier: Apache-2.0
// An OpenID Connect issuer that signs real ID tokens, in place of every outgoing request.
import { expect, vi } from "vitest";
import { base64Url } from "../../src/worker/session";
import { ISSUER, ORIGIN, send } from "./client";

export const CLIENT_ID = "armory client";
export const CLIENT_SECRET = "s3cret:/+%";
export const ACCESS_TOKEN = "access-must-never-be-kept";
export const oidcBindings: Partial<Cloudflare.Env> = { OIDC_CLIENT_ID: CLIENT_ID, OIDC_CLIENT_SECRET: CLIENT_SECRET };

const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const newKey = () =>
  crypto.subtle.generateKey({ ...RS256, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;
const keys = { own: newKey(), stranger: newKey() };

const encoded = (value: unknown) => base64Url(new TextEncoder().encode(JSON.stringify(value)));

/** An ID token of the issuer, signed by its key unless `key` says otherwise. */
export async function signedToken(claims: object, { header = {}, key = "own" }: { header?: object; key?: keyof typeof keys } = {}) {
  const text = `${encoded({ alg: "RS256", kid: "k1", typ: "JWT", ...header })}.${encoded(claims)}`;
  const signature = await crypto.subtle.sign(RS256, (await keys[key]).privateKey, new TextEncoder().encode(text));
  return `${text}.${base64Url(new Uint8Array(signature))}`;
}

export async function jwks() {
  const { kty, n, e } = await crypto.subtle.exportKey("jwk", (await keys.own).publicKey) as JsonWebKey;
  return { keys: [{ kty, n, e, kid: "k1", use: "sig", alg: "RS256" }] };
}

/** What the issuer says about its configuration. */
export const configuration = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize?tenant=1`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: `${ISSUER}/keys`,
  userinfo_endpoint: `${ISSUER}/userinfo`,
};

export interface Answers {
  configuration?: unknown;
  /** Replaces or removes claims of the ID token. */
  claims?: Record<string, unknown>;
  /** Replaces the whole answer to the code. */
  token?: unknown;
  signing?: Parameters<typeof signedToken>[1];
  userinfo?: unknown;
  status?: number;
}

/** Who signs in, unless the claims say otherwise. */
export const ALICE = {
  sub: "9f1c-alice", preferred_username: "alice", name: "Alice A.", email: "alice@mail.test", email_verified: true,
};

/** Any request that isn't to the issuer fails. `nonce` is that of the last sign-in that `start` began. */
export function mockIssuer(answers: Answers = {}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const json = (value: unknown) => Response.json(value, { status: answers.status ?? 200 });
    switch (input) {
      case `${ISSUER}/.well-known/openid-configuration`:
        return Response.json(answers.configuration ?? configuration);
      case configuration.jwks_uri:
        return json(await jwks());
      case configuration.token_endpoint: {
        const now = Math.floor(Date.now() / 1000);
        const claims = { iss: ISSUER, aud: CLIENT_ID, iat: now, exp: now + 300, nonce: last.nonce, ...ALICE, ...answers.claims };
        return json("token" in answers ? answers.token : {
          access_token: ACCESS_TOKEN, token_type: "Bearer", id_token: await signedToken(claims, answers.signing),
        });
      }
      case configuration.userinfo_endpoint:
        return json(answers.userinfo ?? {});
      default:
        throw new Error("unexpected request");
    }
  });
}

const last = { nonce: "" };

/** GET /auth/login, and what the browser takes from it to the callback. Needs `mockIssuer`. */
export async function start(base = ORIGIN, query = "") {
  const response = await send(`/auth/login${query}`, { bindings: oidcBindings, base });
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("Location") ?? "");
  const setCookie = response.headers.get("Set-Cookie") ?? "";
  last.nonce = location.searchParams.get("nonce") ?? "";
  return { location, setCookie, cookie: setCookie.split(";")[0] ?? "", state: location.searchParams.get("state") ?? "" };
}

export const callback = (query: string, cookie?: string, base = ORIGIN, bindings: Partial<Cloudflare.Env> = {}) =>
  send(`/auth/callback?${query}`, { bindings: { ...oidcBindings, ...bindings }, cookie, base });

/** A whole sign-in. Returns the token of its session. */
export async function signInAs(claims: Record<string, unknown> = {}, bindings: Partial<Cloudflare.Env> = {}): Promise<string> {
  const issuer = mockIssuer({ claims });
  const { cookie, state } = await start();
  const response = await callback(`code=c&state=${state}`, cookie, ORIGIN, bindings);
  issuer.mockRestore();
  expect(response.status, await response.clone().text()).toBe(302);
  return /armory_session=([\w-]{43});/.exec(response.headers.getSetCookie()[0] ?? "")?.[1] ?? "";
}
