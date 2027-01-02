// SPDX-License-Identifier: Apache-2.0
// A client of any standard OpenID Connect issuer: the authorization code flow with PKCE. It asks the
// issuer for its endpoints and keys at every sign-in, and forgets every token once it is checked.
// Log nothing from the issuer's answers here: they have tokens and addresses in them.
import { SUBJECT_MAX, type Profile } from "./accounts";
import { HIDDEN } from "./manifest";

const TIMEOUT_MS = 10_000;
const SKEW_SECONDS = 60;
const NAME_MAX = 100;

type Json = Record<string, unknown>;

export interface OidcClient {
  issuer: string;
  id: string;
  secret: string;
}

export interface Provider {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  userinfoEndpoint: string | undefined;
  /** Whether the client's secret goes into the Authorization header, which is the standard's default. */
  isBasic: boolean;
  /** How to ask for another account. Every issuer knows "login". */
  switchPrompt: "select_account" | "login";
}

/** Whether tokens may go there: https, or http on this computer for local development. */
function isSafeUrl(value: unknown): value is string {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const { protocol, hostname, username, password, hash } = new URL(value);
  const isLocal = protocol === "http:" && ["localhost", "127.0.0.1"].includes(hostname);
  return (protocol === "https:" || isLocal) && !username && !password && !hash;
}

/** The configured client, or undefined if sign-in isn't set up. */
export function oidcClient(env: Cloudflare.Env): OidcClient | undefined {
  const { OIDC_ISSUER: issuer, OIDC_CLIENT_ID: id, OIDC_CLIENT_SECRET: secret } = env;
  if (!issuer || !id || !secret) return undefined;
  if (isSafeUrl(issuer) && !issuer.includes("?")) return { issuer, id, secret };
  console.error("OIDC_ISSUER is not an https address");
  return undefined;
}

async function fetchJson(what: string, url: string, init: RequestInit = {}): Promise<Json | undefined> {
  try {
    const response = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) {
      console.error("the OpenID Connect issuer refused", what, response.status);
      return undefined;
    }
    const json: unknown = await response.json();
    return typeof json === "object" && json !== null && !Array.isArray(json) ? (json as Json) : undefined;
  } catch {
    console.error("no usable answer from the OpenID Connect issuer for", what);
    return undefined;
  }
}

/** The issuer's endpoints, if it really is the configured one. */
export async function discover(issuer: string): Promise<Provider | undefined> {
  const json = await fetchJson("the configuration", `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, {
    headers: { Accept: "application/json" },
  });
  if (!json) return undefined;
  const {
    authorization_endpoint: authorizationEndpoint, token_endpoint: tokenEndpoint, jwks_uri: jwksUri,
    userinfo_endpoint: userinfoEndpoint, token_endpoint_auth_methods_supported: methods, prompt_values_supported: prompts,
  } = json;
  if (json.issuer !== issuer || !isSafeUrl(authorizationEndpoint) || !isSafeUrl(tokenEndpoint) || !isSafeUrl(jwksUri)) {
    console.error("the configuration of the OpenID Connect issuer is not valid");
    return undefined;
  }
  return {
    authorizationEndpoint, tokenEndpoint, jwksUri,
    userinfoEndpoint: isSafeUrl(userinfoEndpoint) ? userinfoEndpoint : undefined,
    isBasic: !Array.isArray(methods) || methods.includes("client_secret_basic") || !methods.includes("client_secret_post"),
    switchPrompt: Array.isArray(prompts) && prompts.includes("select_account") ? "select_account" : "login",
  };
}

/** As application/x-www-form-urlencoded, which RFC 6749 demands for both parts of the header. */
const formEncoded = (text: string) => new URLSearchParams({ "": text }).toString().slice(1);

export interface Exchange {
  code: string;
  redirectUri: string;
  verifier: string;
  nonce: string;
}

/** Trades the code for tokens, checks who they are about and forgets them. */
export async function profileOf(client: OidcClient, provider: Provider, exchange: Exchange): Promise<Profile | undefined> {
  const { code, redirectUri, verifier, nonce } = exchange;
  const answer = await fetchJson("the code", provider.tokenEndpoint, {
    method: "POST",
    headers: {
      Accept: "application/json",
      ...(provider.isBasic && { Authorization: `Basic ${btoa(`${formEncoded(client.id)}:${formEncoded(client.secret)}`)}` }),
    },
    body: new URLSearchParams({
      grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier,
      ...(!provider.isBasic && { client_id: client.id, client_secret: client.secret }),
    }),
  });
  const { id_token: idToken, access_token: accessToken } = answer ?? {};
  if (typeof idToken !== "string") return undefined;
  const jwks = await fetchJson("the keys", provider.jwksUri, { headers: { Accept: "application/json" } });
  const claims = jwks && (await verifiedClaims(idToken, jwks.keys, client, nonce, Date.now() / 1000));
  if (!claims) {
    console.error("the ID token is not valid");
    return undefined;
  }
  // Issuers may leave these claims out of the ID token if there is an access token too.
  let about = claims;
  if (claims.email_verified === undefined && provider.userinfoEndpoint !== undefined && typeof accessToken === "string") {
    const info = await fetchJson("the user", provider.userinfoEndpoint, {
      headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
    });
    // It may only add to what the ID token says, and only about the same user.
    if (info?.sub === claims.sub) about = { ...info, ...claims };
  }
  return {
    issuer: client.issuer,
    subject: claims.sub,
    handle: displayText(about.preferred_username),
    displayName: displayText(about.name),
    verifiedEmail: about.email_verified === true ? address(about.email) : null,
  };
}

/** A name to show. One with an "@" can be an address, which must never get out. */
const displayText = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" && value.length <= NAME_MAX && !value.includes("@") && !HIDDEN.test(value)
    ? value.trim()
    : null;

/** One plain address, which can't add a recipient or a header. */
const address = (value: unknown): string | null =>
  typeof value === "string" && value.length <= 254 && /^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+$/.test(value) && !HIDDEN.test(value)
    ? value
    : null;

function decode(part: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[\w-]+$/.test(part)) return undefined;
  try {
    return Uint8Array.from(atob(part.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
  } catch {
    return undefined;
  }
}

function decodeJson(part: string): Json | undefined {
  const bytes = decode(part);
  if (!bytes) return undefined;
  try {
    const json: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return typeof json === "object" && json !== null && !Array.isArray(json) ? (json as Json) : undefined;
  } catch {
    return undefined;
  }
}

/** The signatures that are accepted: only those with a public key, never "none" or HMAC. */
const ALGORITHMS = {
  RS256: { kty: "RSA", key: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, sign: { name: "RSASSA-PKCS1-v1_5" } },
  PS256: { kty: "RSA", key: { name: "RSA-PSS", hash: "SHA-256" }, sign: { name: "RSA-PSS", saltLength: 32 } },
  ES256: { kty: "EC", key: { name: "ECDSA", namedCurve: "P-256" }, sign: { name: "ECDSA", hash: "SHA-256" } },
} as const;

async function isSigned(token: string[], header: Json, keys: unknown): Promise<boolean> {
  const { alg, kid, crit } = header;
  if (typeof alg !== "string" || !Object.hasOwn(ALGORITHMS, alg) || crit !== undefined || !Array.isArray(keys)) return false;
  const algorithm = ALGORITHMS[alg as keyof typeof ALGORITHMS];
  const signature = decode(token[2] ?? "");
  if (!signature) return false;
  const signed = new TextEncoder().encode(`${token[0] ?? ""}.${token[1] ?? ""}`);
  for (const key of keys as (Json | null)[]) {
    if (
      key?.kty !== algorithm.kty || (key.use !== undefined && key.use !== "sig") || (key.alg !== undefined && key.alg !== alg) ||
      (kid !== undefined && key.kid !== kid)
    ) continue;
    const { kty, n, e, crv, x, y } = key as Record<string, string>;
    try {
      const jwk = algorithm.kty === "RSA" ? { kty, n, e } : { kty, crv, x, y };
      const imported = await crypto.subtle.importKey("jwk", jwk as JsonWebKey, algorithm.key, false, ["verify"]);
      if (await crypto.subtle.verify(algorithm.sign, imported, signature, signed)) return true;
    } catch {
      // A key that can't be used. Another one may fit.
    }
  }
  return false;
}

/** The claims of an ID token if it is valid: "ID Token Validation" in OpenID Connect Core. */
export async function verifiedClaims(
  idToken: string,
  keys: unknown,
  client: Pick<OidcClient, "issuer" | "id">,
  nonce: string,
  now: number,
): Promise<(Json & { sub: string }) | undefined> {
  const token = idToken.split(".");
  const [header, claims] = [decodeJson(token[0] ?? ""), decodeJson(token[1] ?? "")];
  if (token.length !== 3 || !header || !claims || !(await isSigned(token, header, keys))) return undefined;
  const { iss, aud, azp, exp, iat, nbf, sub } = claims;
  const audiences: unknown[] = Array.isArray(aud) ? aud : [aud];
  const isValid =
    iss === client.issuer &&
    audiences.includes(client.id) &&
    (azp === undefined ? audiences.length === 1 : azp === client.id) &&
    typeof exp === "number" && exp > now - SKEW_SECONDS &&
    typeof iat === "number" && iat < now + SKEW_SECONDS &&
    (nbf === undefined || (typeof nbf === "number" && nbf < now + SKEW_SECONDS)) &&
    claims.nonce === nonce &&
    typeof sub === "string" && sub.trim() !== "" && sub.length <= SUBJECT_MAX && !HIDDEN.test(sub);
  return isValid ? { ...claims, sub } : undefined;
}
