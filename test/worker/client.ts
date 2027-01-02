// SPDX-License-Identifier: Apache-2.0
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import worker from "../../src/worker/index";
import { sha256Hex } from "../../src/worker/wire";

export const ORIGIN = "https://armory.test";
export const COOKIE = "__Host-armory_session";

export interface SendOptions {
  method?: string;
  /** A session token. */
  token?: string;
  cookie?: string;
  /** null leaves the header out. */
  origin?: string | null;
  json?: unknown;
  body?: BodyInit;
  headers?: Record<string, string>;
  bindings?: Partial<Cloudflare.Env>;
  base?: string;
}

/** Sends a request as the web app would. Every answer must be uncacheable and closed to other origins. */
export async function send(path: string, options: SendOptions = {}): Promise<Response> {
  const { method = "GET", token, base = ORIGIN, origin = base, json, bindings } = options;
  const headers = new Headers(options.headers);
  const cookie = options.cookie ?? (token && `${COOKIE}=${token}`);
  if (cookie) headers.set("Cookie", cookie);
  if (origin !== null && method !== "GET") headers.set("Origin", origin);
  const body = json === undefined ? options.body : JSON.stringify(json);
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request<unknown, IncomingRequestCfProperties>(base + path, { method, headers, body }),
    { ...env, ...bindings },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  expect(response.headers.get("Cache-Control"), path).toBe("no-store");
  expect(response.headers.has("Access-Control-Allow-Origin"), path).toBe(false);
  expect(response.headers.has("Access-Control-Allow-Credentials"), path).toBe(false);
  if (response.status >= 400) {
    expect(response.headers.get("Content-Type")).toBe("application/problem+json; charset=utf-8");
  }
  return response;
}

/** The configured issuer: see vitest.config.ts. */
export const ISSUER = "https://id.test/realms/armory";
export const subjectOf = (id: number) => `subject-${String(id)}`;
export const addressOf = (id: number) => `user${String(id)}@mail.test`;
/** How a request names a user by account. */
export const keyOf = (id: number) => ({ issuer: ISSUER, subject: subjectOf(id) });

/**
 * Puts an account in D1 as if its user had signed in, or renames it. Its number is also its GitHub
 * ID, as of a linked user from before accounts. `null` is an address that is not verified.
 */
export const addAccount = (id: number, login = `user${String(id)}`, email: string | null = addressOf(id)) =>
  env.DB.prepare(
    `INSERT INTO accounts (id, issuer, subject, handle, display_name, verified_email, github_user_id, github_login, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?1, ?4, '2026-12-26T00:00:00.000Z', '2026-12-26T00:00:00.000Z')
     ON CONFLICT (id) DO UPDATE SET handle = ?4, github_login = ?4, verified_email = ?5`,
  ).bind(id, ISSUER, subjectOf(id), login, email).run();

/** Puts a session and its account in D1 and returns the session's token. */
export async function signIn(id: number, login?: string, expires = "2999-01-01T00:00:00.000Z", email?: string | null) {
  const token = crypto.randomUUID().replaceAll("-", "") + "x".repeat(11);
  await addAccount(id, login, email);
  await env.DB.prepare("INSERT INTO sessions VALUES (?, ?, '2026-12-26T00:00:00.000Z', ?)")
    .bind(await sha256Hex(token), id, expires)
    .run();
  return token;
}

export const block = (id: number) =>
  env.DB.prepare("INSERT INTO blocked_publishers VALUES (?, 'spam', 1, '2026-12-26T00:00:00Z')").bind(id).run();

export const addAdmin = (id: number) =>
  env.DB.prepare("INSERT INTO admins VALUES (?, 1, '2026-12-26T00:00:00Z')").bind(id).run();
