// SPDX-License-Identifier: Apache-2.0
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import { SECURITY_HEADERS } from "../../src/worker/responses";
import { exampleManifest } from "../fixtures/example-app";
import { parseCatalog } from "../fixtures/scope-catalog";
import { addAccount } from "./client";

const ORIGIN = "https://armory.test";
const NOW = "2026-12-26T12:00:00Z";
const SHA = "ab".repeat(32);
/** test/worker/entry-digest.test.ts checks its value. */
const entry_digest = expect.stringMatching(/^sha256:[0-9a-f]{64}$/) as string;
const CACHED = "public, max-age=60, s-maxage=60";

/** Sends a request and waits until its response is in the cache. */
async function get(path: string, init?: RequestInit, bindings: Partial<Cloudflare.Env> = {}) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request<unknown, IncomingRequestCfProperties>(ORIGIN + path, init as RequestInit<IncomingRequestCfProperties>),
    { ...env, ...bindings },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  expect(response.headers.get("Access-Control-Allow-Origin"), path).toBe("*");
  expect(response.headers.has("Access-Control-Allow-Credentials")).toBe(false);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    expect(response.headers.get(name), name).toBe(value);
  }
  return response;
}

const revalidate = (path: string, etag: string) => get(path, { headers: { "If-None-Match": etag } });

interface AppOptions {
  status?: string;
  label?: string;
  tagline?: string;
  description?: string;
  category?: string;
  /** The extension of the app's icon, if it has one. */
  icon?: "png" | "webp";
}

async function addApp(name: string, options: AppOptions = {}) {
  const { status = "published", icon, ...fields } = options;
  const manifest = { ...exampleManifest(name), label: name, ...fields };
  await addAccount(1, "octocat");
  await env.DB.prepare(
    `INSERT INTO apps (id, owner_account, owner_github_login, manifest_json, category, label, tagline,
       description, icon_sha256, icon_ext, status, published_revision_id, created_at, updated_at)
     VALUES (?, 1, 'octocat', ?, ?, ?, ?, ?, ?, ?, ?, 'rev_1', ?, ?)`,
  )
    .bind(
      name, JSON.stringify(manifest), manifest.category, manifest.label, manifest.tagline,
      manifest.description, icon ? SHA : null, icon ?? null, status, NOW, NOW,
    )
    .run();
  return manifest;
}

interface AppList {
  items: { app: { id: string }; owner_login: string; created_at: string; updated_at: string }[];
  total: number;
  page: number;
  limit: number;
}

async function list(query: string) {
  const response = await get(`/api/v1/apps${query}`);
  expect(response.status, query).toBe(200);
  const body = await response.json<AppList>();
  return { ...body, ids: body.items.map(({ app }) => app.id) };
}

describe("GET /catalog.json", () => {
  it("serves an empty catalog with its apps list", async () => {
    const response = await get("/catalog.json");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe(CACHED);
    expect(await response.json()).toEqual({ schema_version: 1, updated_at: "2026-12-26T00:00:00Z", apps: [], workflows: [] });
  });

  it("serves the published apps so that Scope reads all of them", async () => {
    const second = await addApp("b-app");
    const first = await addApp("a-app", { icon: "png" });
    await addApp("gone", { status: "delisted" });
    const body = await (await get("/catalog.json")).json<{ apps: unknown[] }>();
    expect(body.apps).toEqual([
      { ...first, tags: [], icon_url: `${ORIGIN}/icons/${SHA}.png`, entry_digest },
      { ...second, tags: [], entry_digest },
    ]);
    const { catalog, warnings } = parseCatalog(body);
    expect(warnings).toEqual([]);
    expect(catalog.apps.map(({ id }) => id)).toEqual(["a-app", "b-app"]);
    // An absent "required" would mean true.
    expect(catalog.apps[0]?.container.volumes[1]?.required).toBe(false);
  });

  it("takes updated_at and the ETag from catalog_meta, never from the clock", async () => {
    const first = await get("/catalog.json");
    await caches.default.delete(`${ORIGIN}/catalog.json`);
    const second = await get("/catalog.json");
    expect(second.headers.get("ETag")).toBe(first.headers.get("ETag"));
    expect(await second.text()).toBe(await first.text());

    await env.DB.exec("UPDATE catalog_meta SET version = 2, updated_at = '2027-01-01T00:00:00Z'");
    await caches.default.delete(`${ORIGIN}/catalog.json`);
    const third = await get("/catalog.json");
    expect(third.headers.get("ETag")).not.toBe(first.headers.get("ETag"));
    expect(await third.json()).toMatchObject({ updated_at: "2027-01-01T00:00:00Z" });
  });

  it("answers 304 to a client that has it, from D1 and from the cache", async () => {
    const etag = (await get("/catalog.json")).headers.get("ETag") ?? "";
    expect(etag).toMatch(/^"[^"]+"$/);
    await caches.default.delete(`${ORIGIN}/catalog.json`);
    for (const known of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const response = await revalidate("/catalog.json", known);
      expect(response.status, known).toBe(304);
      expect(response.headers.get("ETag")).toBe(etag);
      expect(response.headers.get("Cache-Control")).toBe(CACHED);
      expect(await response.text()).toBe("");
    }
    expect((await revalidate("/catalog.json", '"other"')).status).toBe(200);
  });

  it("shares one cache entry between all query strings", async () => {
    await get("/catalog.json?a=1");
    await addApp("late");
    for (const path of ["/catalog.json", "/catalog.json?b=2"]) {
      expect(await (await get(path)).json(), path).toMatchObject({ apps: [] });
    }
  });

  it("refuses other methods and answers HEAD", async () => {
    const response = await get("/catalog.json", { method: "POST" });
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET, HEAD");
    expect((await get("/catalog.json", { method: "HEAD" })).status).toBe(200);
  });
});

describe("GET /api/v1/apps", () => {
  it("lists published apps by label, in pages", async () => {
    await addApp("c-app", { label: "alpha" });
    await addApp("a-app", { label: "Beta" });
    await addApp("b-app", { label: "gamma" });
    await addApp("gone", { status: "delisted" });
    const all = await list("");
    expect(all).toMatchObject({ ids: ["c-app", "a-app", "b-app"], total: 3, page: 1, limit: 24 });
    expect(all.items[0]).toMatchObject({ owner_login: "octocat", owner_handle: "octocat", created_at: NOW, updated_at: NOW });
    expect(await list("?limit=2&page=2")).toMatchObject({ ids: ["b-app"], total: 3, page: 2, limit: 2 });
    expect(await list("?page=9")).toMatchObject({ items: [], total: 3 });
  });

  it("searches with FTS5, by prefix, for all words, best match first", async () => {
    await addApp("notes", { label: "Notes", description: "Works with the slate board" });
    await addApp("slate", { label: "Slate", tagline: "Shared whiteboard", category: "media" });
    await addApp("old-slate", { status: "delisted" });
    expect(await list("?q=slate")).toMatchObject({ ids: ["slate", "notes"], total: 2 });
    expect(await list("?q=slate&limit=1&page=2")).toMatchObject({ ids: ["notes"], total: 2 });
    expect((await list("?q=WHITE")).ids).toEqual(["slate"]);
    expect((await list("?q=slate+shared")).ids).toEqual(["slate"]);
    expect((await list("?q=slate&category=productivity")).ids).toEqual(["notes"]);
    expect((await list("?category=media")).ids).toEqual(["slate"]);
    expect((await list("?q=nothing")).total).toBe(0);
  });

  it("reads no search as FTS5 syntax", async () => {
    await addApp("slate");
    for (const q of ['"', "slate\"", "label:slate", "slate*", "(slate", "slate-", "^slate", "'; DROP TABLE apps; --",
      "NOT", "slate OR", "NEAR(slate)", "\u0000", "!!!", "\u0301", "क्षि", "\u{1fbf0}", "𞤀"]) {
      const response = await get(`/api/v1/apps?q=${encodeURIComponent(q)}`);
      expect(response.status, q).toBe(200);
    }
    expect((await list("?q=!!!")).total).toBe(0);
    expect((await list("?q=%20%20")).total).toBe(1);
    expect((await list("?q=(slate")).total).toBe(1);
  });

  it("refuses parameters out of range", async () => {
    for (const query of [`q=${"x".repeat(101)}`, "category=A", "category=a%20b", `category=${"x".repeat(33)}`, "page=0",
      "page=-1", "page=1.5", "page=01", "page=x", "page=10001", "limit=0", "limit=51", "limit=1e1"]) {
      const response = await get(`/api/v1/apps?${query}`);
      expect(response.status, query).toBe(400);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Content-Type")).toBe("application/problem+json; charset=utf-8");
      const [name] = query.split("=");
      expect(await response.json(), query).toMatchObject({
        title: "Bad Request", status: 400, code: "invalid_query", errors: [{ location: `query.${name ?? ""}` }],
      });
    }
    const all = await get("/api/v1/apps?q=" + "x".repeat(101) + "&category=A&page=0&limit=0");
    expect((await all.json<{ errors: unknown[] }>()).errors).toEqual([
      { location: "query.q", message: "must be at most 100 characters" },
      { location: "query.category", message: "is not a valid category name" },
      { location: "query.page", message: "must be an integer from 1 to 10000" },
      { location: "query.limit", message: "must be an integer from 1 to 50" },
    ]);
    expect((await list(`?q=%20${"x".repeat(100)}%20`)).total).toBe(0);
    expect((await list("?q=&category=&page=&limit=")).limit).toBe(24);
  });

  it("builds cache keys only from normalized parameters", async () => {
    await addApp("slate");
    const put = vi.spyOn(caches.default, "put");
    for (const query of ["?q=Slate", "?q=%20slate%20&utm=1", "?limit=24&page=1&q=SLATE&q=x", "?q=slate!&category="]) {
      expect((await list(query)).total).toBe(1);
    }
    expect(put.mock.calls.map(([key]) => key)).toEqual([
      `${ORIGIN}/api/v1/apps?q=slate&category=&page=1&limit=24`,
    ]);
    put.mockRestore();
  });

  it("limits searches that reach D1, when the limiter is bound", async () => {
    const limit = vi.fn(() => Promise.resolve({ success: true }));
    const bindings = { SEARCH_RATE_LIMITER: { limit } };
    const init = { headers: { "CF-Connecting-IP": "192.0.2.1" } };
    expect((await get("/api/v1/apps?q=a", init, bindings)).status).toBe(200);
    expect(limit).toHaveBeenCalledExactlyOnceWith({ key: "192.0.2.1" });

    limit.mockResolvedValue({ success: false });
    expect((await get("/api/v1/apps?q=a", init, bindings)).status).toBe(200);
    const refused = await get("/api/v1/apps?q=b", init, bindings);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBe("60");
    expect(await refused.json()).toMatchObject({ status: 429, code: "rate_limited" });
    expect((await get("/api/v1/apps?q=b")).status).toBe(200);
  });
});

describe("GET /api/v1/apps/:id", () => {
  it("returns a published app, with ETag and 304", async () => {
    const manifest = await addApp("slate", { icon: "png" });
    const response = await get("/api/v1/apps/slate?x=1");
    // Whoever installs it asks here whether that is paused, so no copy may be older than D1.
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      app: {
        app: { ...manifest, tags: [], icon_url: `${ORIGIN}/icons/${SHA}.png`, entry_digest },
        owner_login: "octocat",
        owner_handle: "octocat",
        created_at: NOW,
        updated_at: NOW,
      },
    });
    const etag = response.headers.get("ETag") ?? "";
    expect((await revalidate("/api/v1/apps/slate", etag)).status).toBe(304);

    await env.DB.exec("UPDATE accounts SET github_login = 'hubot'");
    expect((await revalidate("/api/v1/apps/slate", etag)).status).toBe(200);
  });

  it("answers 404 for unknown and delisted apps, and caches no 404", async () => {
    await addApp("gone", { status: "delisted" });
    for (const id of ["gone", "unknown", "Bad", "%62ad", "a".repeat(41)]) {
      expect((await get(`/api/v1/apps/${id}`)).status, id).toBe(404);
    }
    await env.DB.exec("UPDATE apps SET status = 'published'");
    expect((await get("/api/v1/apps/gone")).status).toBe(200);
  });
});

describe("GET /api/v1/categories", () => {
  it("counts the published apps", async () => {
    await addApp("a", { category: "media" });
    await addApp("b", { category: "media" });
    await addApp("c", { category: "games" });
    await addApp("d", { category: "hidden", status: "delisted" });
    const response = await get("/api/v1/categories");
    expect(response.headers.get("Cache-Control")).toBe(CACHED);
    expect(await response.json()).toEqual({
      categories: [
        { name: "games", count: 1 },
        { name: "media", count: 2 },
      ],
    });
  });
});

describe("GET /icons/:file", () => {
  const addIcon = (ext: string, bytes = new Uint8Array([1])) =>
    env.DB.prepare("INSERT INTO icons VALUES (?, ?, 'text/html', ?, ?, 1, ?)")
      .bind(SHA, ext, bytes, bytes.length, NOW)
      .run();

  it.each(["png", "webp"] as const)("serves the bytes of a %s forever", async (ext) => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    await addIcon(ext, bytes);
    await addApp("slate", { icon: ext });
    // The second answer comes from the cache.
    for (let i = 0; i < 2; i++) {
      const response = await get(`/icons/${SHA}.${ext}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe(`image/${ext}`);
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    }
    expect((await get(`/icons/${SHA}.${ext === "png" ? "webp" : "png"}`)).status).toBe(404);
  });

  it("answers 404 for an unknown icon", async () => {
    await addApp("slate", { icon: "png" });
    expect((await get(`/icons/${SHA}.png`)).status).toBe(404);
  });

  it("serves an icon only while a published app uses it", async () => {
    const status = async () => {
      const response = await get(`/icons/${SHA}.png`);
      if (response.status === 404) {
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        expect(await response.json()).toMatchObject({ status: 404, code: "not_found" });
      }
      return response.status;
    };
    await addIcon("png");
    expect(await status(), "unused").toBe(404);
    await addApp("gone", { icon: "png", status: "delisted" });
    await addApp("other-type", { icon: "webp" });
    await addApp("no-icon");
    expect(await status(), "delisted").toBe(404);
    await env.DB.exec("UPDATE apps SET status = 'published' WHERE id = 'gone'");
    expect(await status(), "published").toBe(200);
  });

  it("keeps an icon at the edge for only 60 seconds, so a delist reaches it", async () => {
    await addIcon("png");
    await addApp("slate", { icon: "png" });
    await get(`/icons/${SHA}.png`);
    const cached = await caches.default.match(`${ORIGIN}/icons/${SHA}.png`);
    expect(cached?.headers.get("Cache-Control")).toBe(CACHED);
  });
});
