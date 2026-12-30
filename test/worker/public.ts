// SPDX-License-Identifier: Apache-2.0
// Reading an app from all three public endpoints.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { JsonObject } from "@bufbuild/protobuf";
import { expect } from "vitest";
import worker from "../../src/worker/index";
import { ORIGIN } from "./client";

/** GET /catalog.json, /api/v1/apps and /api/v1/apps/{id}, never from the edge cache. */
export async function publicAnswers(id: string, origin = ORIGIN, bindings: Partial<Cloudflare.Env> = {}) {
  const answers: JsonObject[] = [];
  for (const [path, key] of [
    ["/catalog.json"],
    // The list is cached under its complete query.
    ["/api/v1/apps", "/api/v1/apps?q=&category=&page=1&limit=24"],
    [`/api/v1/apps/${id}`],
  ] as [string, string?][]) {
    await caches.default.delete(origin + (key ?? path));
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request<unknown, IncomingRequestCfProperties>(origin + path), { ...env, ...bindings }, ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(response.status, path).toBe(200);
    answers.push(await response.json<JsonObject>());
  }
  return answers;
}

interface Listed { app: { id: string; entry_digest?: string } }

/** The app's entry_digest in each of them. */
export async function publicDigests(id: string, origin?: string, bindings?: Partial<Cloudflare.Env>) {
  const [catalog, list, detail] = (await publicAnswers(id, origin, bindings)) as unknown as
    [{ apps: Listed["app"][] }, { items: Listed[] }, { app: Listed }];
  const apps = [catalog.apps, list.items.map(({ app }) => app), [detail.app.app]];
  return apps.map((found) => found.find((app) => app.id === id)?.entry_digest);
}
