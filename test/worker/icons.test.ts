// SPDX-License-Identifier: Apache-2.0
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../../src/worker/index";
import { deleteUnusedIcons } from "../../src/worker/icons";
import { sha256Hex } from "../../src/worker/wire";
import { exampleManifest } from "../fixtures/example-app";
import { addAdmin, block, COOKIE, ORIGIN, send, signIn } from "./client";

const PATH = "/api/v1/icons";
const DAY = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const bytesOf = (signature: number[], size: number, seed: number) => {
  const bytes = new Uint8Array(size).fill(seed);
  bytes.set(signature);
  return bytes;
};
const png = (seed = 0, size = 64) => bytesOf([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], size, seed);
const webp = (seed = 0) =>
  bytesOf([0x52, 0x49, 0x46, 0x46, 0x38, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], 64, seed);

const upload = (token: string | undefined, body: BodyInit, headers: Record<string, string> = {}, origin?: string | null) =>
  send(PATH, { method: "POST", token, body, headers, ...(origin === undefined ? {} : { origin }) });

async function uploaded(token: string, body: Uint8Array<ArrayBuffer>) {
  const response = await upload(token, body);
  expect(response.status).toBe(201);
  return response.json<{ sha256: string; ext: string; url: string }>();
}

async function refused(response: Promise<Response>, status: number, code: string) {
  const answer = await response;
  expect([answer.status, (await answer.json<{ code: string }>()).code]).toEqual([status, code]);
}

const count = (table: string) => env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>("n");
const age = (sha256: string, ms: number) =>
  env.DB.batch(
    ["icons", "icon_uploads"].map((table) =>
      env.DB.prepare(`UPDATE ${table} SET created_at = ? WHERE sha256 = ?`).bind(ago(ms), sha256),
    ),
  );

/** GET /icons/..., whose answer can be public, unlike those that `send` checks. */
async function view(path: string, token?: string) {
  const ctx = createExecutionContext();
  const headers = token ? { Cookie: `${COOKIE}=${token}` } : undefined;
  const response = await worker.fetch(
    new Request<unknown, IncomingRequestCfProperties>(ORIGIN + path, { headers }), env, ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

const submit = (token: string, icon_sha256: string, name = "slate") =>
  send("/api/v1/submissions", { method: "POST", token, json: { app: exampleManifest(name), icon_sha256 } });

describe("POST /api/v1/icons", () => {
  it("stores a PNG and a WebP by their signature, whatever the Content-Type says", async () => {
    const token = await signIn(1);
    for (const [ext, bytes] of [["png", png()], ["webp", webp()]] as const) {
      const sha256 = await sha256Hex(bytes);
      const response = await upload(token, bytes, { "Content-Type": "image/svg+xml" });
      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ sha256, ext, url: `/icons/${sha256}.${ext}` });
      expect(await env.DB.prepare("SELECT ext, content_type, size_bytes FROM icons WHERE sha256 = ?").bind(sha256).first())
        .toEqual({ ext, content_type: `image/${ext}`, size_bytes: 64 });
    }
  });

  it.each([
    ["an SVG", '<svg xmlns="http://www.w3.org/2000/svg"/>'],
    ["a JPEG", new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])],
    ["a GIF", "GIF89a0000000000"],
    ["another RIFF file", "RIFF0000WAVEfmt "],
    ["half a PNG signature", png().slice(0, 7)],
    ["nothing", ""],
  ])("refuses %s that claims to be a PNG", async (_name, body) => {
    const token = await signIn(1);
    await refused(upload(token, body, { "Content-Type": "image/png" }), 415, "unsupported_icon");
    expect(await count("icons")).toBe(0);
    expect(await count("icon_uploads")).toBe(0);
  });

  it("allows 128 KiB, with or without a Content-Length", async () => {
    const token = await signIn(1);
    const max = 128 * 1024;
    const stream = (bytes: Uint8Array<ArrayBuffer>) => new Response(bytes).body ?? "";
    await uploaded(token, png(1, max));
    expect((await upload(token, stream(png(2, max)))).status).toBe(201);
    await refused(upload(token, png(3, max + 1)), 413, "body_too_large");
    await refused(upload(token, stream(png(3, max + 1))), 413, "body_too_large");
    expect(await count("icons")).toBe(2);
  });

  it("needs a publisher who is not blocked, and this site's Origin", async () => {
    await refused(upload(undefined, png()), 401, "unauthenticated");
    const token = await signIn(1);
    for (const origin of [null, "https://evil.test"]) {
      await refused(upload(token, png(), {}, origin), 403, "origin_mismatch");
    }
    await block(1);
    await refused(upload(token, png()), 403, "blocked");
    expect(await count("icons")).toBe(0);
  });

  it("lets two publishers use the same picture", async () => {
    const [first, second, third] = [await signIn(1), await signIn(2), await signIn(3)];
    const { sha256 } = await uploaded(first, png());
    await uploaded(second, png());
    expect([await count("icons"), await count("icon_uploads")]).toEqual([1, 2]);
    expect((await submit(second, sha256)).status).toBe(201);
    await refused(submit(third, sha256, "other"), 422, "invalid_submission");
  });

  it("allows 20 icons in 24 hours, also when they arrive together", async () => {
    const token = await signIn(1);
    const { sha256 } = await uploaded(token, png(0));
    const answers = await Promise.all(Array.from({ length: 22 }, (_, i) => upload(token, png(i + 1))));
    expect(answers.filter(({ status }) => status === 201)).toHaveLength(19);
    await refused(upload(token, png(99)), 429, "daily_limit");
    expect([await count("icons"), await count("icon_uploads")]).toEqual([20, 20]);
    // The same one again costs nothing, and others have their own limit.
    await uploaded(token, png(0));
    await uploaded(await signIn(2), png(99));

    await age(sha256, DAY + 1000);
    await uploaded(token, png(100));
    // Now 20 others are in the window, so the old one counts again.
    await refused(upload(token, png(0)), 429, "daily_limit");
  });
});

describe("GET /icons/:file before approval", () => {
  it("shows an icon only to its uploaders and admins, and without caching", async () => {
    const [first, second, stranger, admin] = [await signIn(1), await signIn(2), await signIn(3), await signIn(4)];
    await addAdmin(4);
    const { url, sha256 } = await uploaded(first, png());
    await uploaded(second, png());
    await submit(first, sha256);
    for (const token of [first, second, admin]) {
      const response = await view(url, token);
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/png");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(response.headers.has("Access-Control-Allow-Origin")).toBe(false);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(png());
    }
    // The previews above must not have put it in the cache.
    const unknown = await (await view(`/icons/${"0".repeat(64)}.png`)).text();
    for (const token of [undefined, stranger, "x".repeat(43)]) {
      const response = await view(url, token);
      expect(response.status).toBe(404);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.text()).toBe(unknown);
    }
    expect((await view(url.replace("png", "webp"), first)).status).toBe(404);
    await block(1);
    expect((await view(url, first)).status).toBe(404);
  });
});

describe("the cleanup of unused icons", () => {
  const left = async () =>
    (await env.DB.prepare("SELECT sha256 FROM icons").all<{ sha256: string }>()).results.map(({ sha256 }) => sha256).sort();

  it("deletes only what nothing used for a day", async () => {
    const token = await signIn(1);
    const old = await uploaded(token, png(1));
    const recent = await uploaded(token, png(2));
    const submitted = await uploaded(token, png(3));
    const published = await uploaded(token, png(4));
    const again = await uploaded(token, png(5));
    const { submission } = await (await submit(token, submitted.sha256)).json<{ submission: { id: string } }>();
    // Another revision without the icon doesn't free it: the first one stays readable.
    await send(`/api/v1/submissions/${submission.id}`, { method: "PUT", token, json: { app: exampleManifest("slate") } });
    await env.DB.prepare(
      `INSERT INTO apps VALUES ('live', 1, 'x', '{}', 'c', 'l', 't', 'd', ?, 'png', 'delisted', 'rev_0', 'x', 'x', 'why')`,
    ).bind(published.sha256).run();
    for (const { sha256 } of [old, submitted, published, again]) await age(sha256, DAY + 1000);
    await age(recent.sha256, DAY - 60_000);
    await uploaded(await signIn(2), png(5));

    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController(), env);
    await waitOnExecutionContext(ctx);
    expect(await left()).toEqual([recent, submitted, published, again].map(({ sha256 }) => sha256).sort());
    expect(await env.DB.prepare("SELECT count(*) AS n FROM icon_uploads WHERE sha256 = ?").bind(old.sha256).first("n")).toBe(0);
    await refused(submit(token, old.sha256, "other"), 422, "invalid_submission");

    await deleteUnusedIcons(env, new Date(Date.now() + 2 * DAY));
    expect(await left()).toEqual([submitted, published].map(({ sha256 }) => sha256).sort());
  });

  it("can't leave a revision without its icon", async () => {
    const insert = env.DB.prepare(
      "INSERT INTO submission_revisions (id, submission_id, revision_number, manifest_json, icon_sha256, created_at) VALUES ('r', 's', 1, '{}', 'gone', 'x')",
    );
    await expect(insert.run()).rejects.toThrow("the icon does not exist");
  });
});
