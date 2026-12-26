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

/** Puts a session in D1 and returns its token. */
export async function signIn(id: number, login = `user${String(id)}`, expires = "2999-01-01T00:00:00.000Z") {
  const token = crypto.randomUUID().replaceAll("-", "") + "x".repeat(11);
  await env.DB.prepare("INSERT INTO sessions VALUES (?, ?, ?, '2026-12-26T00:00:00.000Z', ?)")
    .bind(await sha256Hex(token), id, login, expires)
    .run();
  return token;
}

export const block = (id: number) =>
  env.DB.prepare("INSERT INTO blocked_publishers VALUES (?, 'x', 'spam', 1, '2026-12-26T00:00:00Z')").bind(id).run();

export const addAdmin = (id: number) =>
  env.DB.prepare("INSERT INTO admins VALUES (?, 'x', 1, '2026-12-26T00:00:00Z')").bind(id).run();
