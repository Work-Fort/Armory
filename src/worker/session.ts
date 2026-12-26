// SPDX-License-Identifier: Apache-2.0
import { GITHUB_ID } from "./body";
import { errorResponse } from "./responses";
import { sha256Hex } from "./wire";

const SESSION_SECONDS = 7 * 24 * 60 * 60;
const SESSION_COOKIE = "armory_session";

export interface User {
  id: number;
  login: string;
  isAdmin: boolean;
  isBlocked: boolean;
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
  user: { id: number; login: string },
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
      `INSERT INTO sessions (token_hash, github_user_id, github_login, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(await sha256Hex(token), user.id, user.login, now.toISOString(), expires.toISOString()),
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

/** The admins from the configuration. Further ones are in the table admins. */
export function bootstrapAdmins(env: Cloudflare.Env): number[] {
  const ids = (env.ADMIN_GITHUB_IDS ?? "").split(",").map((id) => id.trim());
  return [...new Set(ids.filter((id) => GITHUB_ID.test(id)).map(Number))];
}

/** The signed-in user. Admin rights and blocks are read every time, never kept in the session. */
export async function currentUser(request: Request, env: Cloudflare.Env): Promise<User | undefined> {
  const hash = await sessionHash(request);
  if (hash === undefined) return undefined;
  const row = await env.DB.prepare(
    `SELECT github_user_id AS id, github_login AS login,
       EXISTS (SELECT 1 FROM admins WHERE admins.github_user_id = sessions.github_user_id) AS admin,
       EXISTS (SELECT 1 FROM blocked_publishers AS b WHERE b.github_user_id = sessions.github_user_id) AS blocked
     FROM sessions WHERE token_hash = ? AND expires_at > ?`,
  )
    .bind(hash, new Date().toISOString())
    .first<{ id: number; login: string; admin: number; blocked: number }>();
  if (!row) return undefined;
  return {
    id: row.id,
    login: row.login,
    isAdmin: row.admin === 1 || bootstrapAdmins(env).includes(row.id),
    isBlocked: row.blocked === 1,
  };
}

/** The signed-in user if they may publish, or the response that refuses the request. */
export async function requirePublisher(request: Request, env: Cloudflare.Env): Promise<User | Response> {
  const user = await currentUser(request, env);
  if (!user) return errorResponse(401, "unauthenticated", "sign in first");
  if (user.isBlocked) return errorResponse(403, "blocked", "this account may not publish apps");
  return user;
}

/** The signed-in user if they are an admin, or the response that refuses the request. */
export async function requireAdmin(request: Request, env: Cloudflare.Env): Promise<User | Response> {
  const user = await currentUser(request, env);
  if (!user) return errorResponse(401, "unauthenticated", "sign in first");
  return user.isAdmin ? user : errorResponse(403, "not_admin", "only admins may do this");
}
