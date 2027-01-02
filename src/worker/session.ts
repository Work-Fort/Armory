// SPDX-License-Identifier: Apache-2.0
import { accountColumn, readAccount, type Account } from "./accounts";
import { errorResponse } from "./responses";
import { sha256Hex } from "./wire";

const SESSION_SECONDS = 7 * 24 * 60 * 60;
const SESSION_COOKIE = "armory_session";

/** A signed-in user, whose issuer and subject are always known. */
export interface User extends Account {
  isAdmin: boolean;
  isBlocked: boolean;
  /** Whether the issuer said at the last sign-in that the user's address is verified. Publishing needs it. */
  hasVerifiedEmail: boolean;
}

/** 32 random bytes as base64url, without padding. */
export const randomToken = () => base64Url(crypto.getRandomValues(new Uint8Array(32)));

export const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

/**
 * Browsers accept a __Host- cookie only over HTTPS, with Path=/ and without a
 * Domain, so no other site of the domain can set it. They would drop it on
 * http://localhost, so local development uses the plain name.
 */
function cookieRules(request: Request, name: string): { name: string; attributes: string } {
  const { protocol, hostname } = new URL(request.url);
  return protocol === "http:" && ["localhost", "127.0.0.1"].includes(hostname)
    ? { name, attributes: "Path=/; HttpOnly; SameSite=Lax" }
    : { name: `__Host-${name}`, attributes: "Path=/; HttpOnly; Secure; SameSite=Lax" };
}

/** A Set-Cookie header. An age of 0 deletes the cookie. */
export function setCookie(request: Request, cookie: string, value: string, maxAge: number): string {
  const { name, attributes } = cookieRules(request, cookie);
  return `${name}=${value}; ${attributes}; Max-Age=${String(maxAge)}`;
}

export function readCookie(request: Request, cookie: string): string | undefined {
  const prefix = `${cookieRules(request, cookie).name}=`;
  return (request.headers.get("Cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
    ?.slice(prefix.length);
}

/** The key of the caller's session in D1, whether or not it exists. */
async function sessionHash(request: Request): Promise<string | undefined> {
  const token = readCookie(request, SESSION_COOKIE);
  return token !== undefined && /^[\w-]{43}$/.test(token) ? sha256Hex(token) : undefined;
}

/** Signs a user in, in place of any session the browser had. Returns the Set-Cookie header. */
export async function startSession(
  request: Request,
  env: Cloudflare.Env,
  account: Pick<Account, "id">,
): Promise<string> {
  const token = randomToken();
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_SECONDS * 1000);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE token_hash = ? OR expires_at <= ?").bind(
      (await sessionHash(request)) ?? "",
      now.toISOString(),
    ),
    env.DB.prepare(
      "INSERT INTO sessions (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
    ).bind(await sha256Hex(token), account.id, now.toISOString(), expires.toISOString()),
  ]);
  return setCookie(request, SESSION_COOKIE, token, SESSION_SECONDS);
}

/** Signs the caller out. Returns the Set-Cookie header. */
export async function endSession(request: Request, env: Cloudflare.Env): Promise<string> {
  const hash = await sessionHash(request);
  if (hash !== undefined) {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(hash).run();
  }
  return setCookie(request, SESSION_COOKIE, "", 0);
}

/** The admins from the configuration, each as [issuer, subject]. Further ones are in the table admins. */
export function bootstrapAdmins(env: Cloudflare.Env): [issuer: string, subject: string][] {
  const issuer = env.OIDC_ISSUER;
  if (!issuer) return [];
  const subjects = (env.ADMIN_SUBJECTS ?? "").split(",").map((subject) => subject.trim()).filter((subject) => subject !== "");
  return [...new Set(subjects)].map((subject) => [issuer, subject]);
}

export const isBootstrapAdmin = (env: Cloudflare.Env, { issuer, subject }: Pick<Account, "issuer" | "subject">) =>
  bootstrapAdmins(env).some(([own, admin]) => own === issuer && admin === subject);

/** The accounts of the configured admins, as SQL. `json` is the parameter with `bootstrapAdmins` as JSON. */
export const configuredAdmins = (json: string) => `(
  SELECT ca.id FROM json_each(${json}) AS j JOIN accounts AS ca ON ca.issuer = j.value ->> 0 AND ca.subject = j.value ->> 1)`;

/**
 * The signed-in user. Admin rights and blocks are read every time, never kept in the session. A
 * session ends with the configuration of its issuer: nobody else may vouch for a user.
 */
export async function currentUser(request: Request, env: Cloudflare.Env): Promise<User | undefined> {
  const hash = await sessionHash(request);
  if (hash === undefined || !env.OIDC_ISSUER) return undefined;
  const row = await env.DB.prepare(
    `SELECT ${accountColumn("a.id")} AS account, a.verified_email IS NOT NULL AS verified,
       EXISTS (SELECT 1 FROM admins WHERE admins.account_id = a.id) AS admin,
       EXISTS (SELECT 1 FROM blocked_publishers AS b WHERE b.account_id = a.id) AS blocked
     FROM sessions AS s JOIN accounts AS a ON a.id = s.account_id
     WHERE s.token_hash = ? AND s.expires_at > ? AND a.issuer = ?`,
  )
    .bind(hash, new Date().toISOString(), env.OIDC_ISSUER)
    .first<{ account: string; verified: number; admin: number; blocked: number }>();
  const account = row && readAccount(row.account);
  if (!account) return undefined;
  return {
    ...account,
    isAdmin: row.admin === 1 || isBootstrapAdmin(env, account),
    isBlocked: row.blocked === 1,
    hasVerifiedEmail: row.verified === 1,
  };
}

/** The signed-in user, or the response that refuses the request. */
export const requireUser = async (request: Request, env: Cloudflare.Env): Promise<User | Response> =>
  (await currentUser(request, env)) ?? errorResponse(401, "unauthenticated", "sign in first");

/** The signed-in user if they aren't blocked, or the response that refuses the request. To publish, see `requireVerified`. */
export async function requirePublisher(request: Request, env: Cloudflare.Env): Promise<User | Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  if (user.isBlocked) return errorResponse(403, "blocked", "this account may not publish apps");
  return user;
}

/** The signed-in user if they may upload, submit and edit, which needs a verified address. */
export async function requireVerified(request: Request, env: Cloudflare.Env): Promise<User | Response> {
  const user = await requirePublisher(request, env);
  return user instanceof Response || user.hasVerifiedEmail
    ? user
    : errorResponse(403, "email_unverified", "verify the email address of this account first, and then sign in again");
}

/** The signed-in user if they are an admin, or the response that refuses the request. */
export async function requireAdmin(request: Request, env: Cloudflare.Env): Promise<User | Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  return user.isAdmin ? user : errorResponse(403, "not_admin", "only admins may do this");
}
