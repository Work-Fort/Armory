// SPDX-License-Identifier: Apache-2.0
import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import staticHeaders from "../../web/public/_headers?raw";
import worker from "../../src/worker/index";
import { HSTS, noStore, SECURITY_HEADERS } from "../../src/worker/responses";

const get = (path: string, init?: RequestInit) =>
  exports.default.fetch(new Request(`https://armory.test${path}`, init));

function expectSecurityHeaders(response: Response) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    expect(response.headers.get(name), name).toBe(value);
  }
}

describe("GET /health", () => {
  it("returns the time of the last catalog change", async () => {
    await env.DB.prepare("UPDATE catalog_meta SET updated_at = ?")
      .bind("2027-01-02T03:04:05Z")
      .run();
    const response = await get("/health");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ status: "ok", updated_at: "2027-01-02T03:04:05Z" });
  });

  it("returns 503 without details when D1 fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await env.DB.exec("DROP TABLE catalog_meta");
    const response = await get("/health");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: "unavailable" });
    expectSecurityHeaders(response);
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });

  it("refuses other methods", async () => {
    const response = await get("/health", { method: "POST" });
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET, HEAD");
    expect(await response.json()).toMatchObject({ status: 405, code: "method_not_allowed" });
  });
});

describe("routing", () => {
  it.each(["/api/v1/nope", "/auth/nope", "/icons/x.png", "/assets/gone.js"])(
    "answers %s with a Problem 404, not the SPA",
    async (path) => {
      const response = await get(path);
      expect(response.status).toBe(404);
      expect(response.headers.get("Content-Type")).toBe("application/problem+json; charset=utf-8");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({
        title: "Not Found", status: 404, detail: "not found", code: "not_found",
      });
      expectSecurityHeaders(response);
    },
  );

  it("serves other paths from the static assets, with security headers", async () => {
    const assets = { fetch: () => Promise.resolve(new Response("<html>")) } as unknown as Fetcher;
    const response = await worker.fetch(
      new Request("https://armory.test/apps/x"),
      { ...env, ASSETS: assets },
      createExecutionContext(),
    );
    expect(await response.text()).toBe("<html>");
    expectSecurityHeaders(response);
  });

  it("turns an unexpected error into a 500 with security headers and no details", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const assets = { fetch: () => Promise.reject(new Error("secret")) } as unknown as Fetcher;
    const response = await worker.fetch(
      new Request("https://armory.test/"),
      { ...env, ASSETS: assets },
      createExecutionContext(),
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      title: "Internal Server Error", status: 500, detail: "internal error", code: "internal_error",
    });
    expectSecurityHeaders(response);
    log.mockRestore();
  });
});

describe("headers", () => {
  it("sends HSTS on HTTPS only", async () => {
    expect((await get("/health")).headers.get("Strict-Transport-Security")).toBe(HSTS);
    const plain = await exports.default.fetch(new Request("http://localhost/health"));
    expect(plain.headers.has("Strict-Transport-Security")).toBe(false);
  });

  it("gives static files the same headers through _headers", () => {
    const expected = { ...SECURITY_HEADERS, "Strict-Transport-Security": HSTS };
    const block = /^\/\*\n((?: {2}.+\n)+)/m.exec(staticHeaders)?.[1] ?? "";
    const actual = Object.fromEntries(
      block
        .trim()
        .split("\n")
        .map((line) => line.trim().split(/: (.*)/s, 2)),
    ) as Record<string, string>;
    expect(actual).toEqual(expected);
  });

  it("noStore keeps the status, body and other headers", async () => {
    const response = noStore(new Response("hi", { status: 201, headers: { "X-Test": "1" } }));
    expect(response.status).toBe(201);
    expect(response.headers.get("X-Test")).toBe("1");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).toBe("hi");
  });
});
