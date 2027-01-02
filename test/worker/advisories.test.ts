// SPDX-License-Identifier: Apache-2.0
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { JsonObject } from "@bufbuild/protobuf";
import { AdvisoryFeedSchema } from "@workfort/proto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { updateAllAdvisories } from "../../src/worker/advisories";
import worker from "../../src/worker/index";
import { ORIGIN } from "./client";
import { APP, critical, feed, release, rescan, sha } from "./releases";
import { audit, finding, found, postScan, workflowReport } from "./scans";
import { messageOf, post, publish, read } from "./workflows";

const ADVISORY = "CVE-2027-0001";

afterEach(() => {
  vi.restoreAllMocks();
});

/** Reads an address as anybody would, from the edge cache if it is there. */
async function get(path: string, init: RequestInit = {}) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request<unknown, IncomingRequestCfProperties>(ORIGIN + path, init as RequestInit<IncomingRequestCfProperties>), env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
type Entry = JsonObject & { version: string; entry_digest: string; security_scan: JsonObject };
const indexed = async (response: Promise<Response>) => (await (await response).json<{ apps: Entry[] }>()).apps.find(({ id }) => id === APP);
/** What an installer asks right before it installs. */
const fresh = async () => (await (await get(`/api/v1/apps/${APP}`)).json<{ app: { app: Entry } }>()).app.app;

describe("TestAdvisoryLocalMatchNoInventory", () => {
  it("keeps the digests of an older version after a later one fixed the problem, and after a delisting", async () => {
    const first = await release("1.0.0", "1");
    await rescan(first, 50, [critical()]);
    const [found] = (await feed()).advisories;
    expect(found).toEqual({
      advisory_id: ADVISORY, advisory_version: 1, status: "ADVISORY_STATUS_ACTIVE", entry_kind: "CATALOG_ENTRY_KIND_CONTAINER_APP", entry_id: APP,
      affected_entry_digests: [first.entry_digest], affected_content_digests: [sha("1"), sha("d"), sha("e")].sort(),
      severity: "SECURITY_SCAN_SEVERITY_CRITICAL", summary: "openssl lets a remote caller run code. Update it.",
      published_at: expect.stringMatching(/^[\d-]{10}T[\d:]{8}Z$/) as string, updated_at: expect.stringMatching(/Z$/) as string,
    });

    await release("1.1.0", "2", 40);
    const [fixed] = (await feed()).advisories;
    expect(fixed).toMatchObject({
      advisory_id: ADVISORY, advisory_version: 2, status: "ADVISORY_STATUS_RESOLVED", fixed_version: "1.1.0",
      affected_entry_digests: [first.entry_digest], published_at: found?.published_at,
    });
    // What the fixed version has too can't be the problem, or its installations would match.
    expect(fixed?.affected_content_digests).toEqual([sha("1")]);

    expect((await post(`apps/${APP}/delist`, { reason: "Gone" })).status).toBe(204);
    expect((await get(`/api/v1/apps/${APP}`)).status).toBe(404);
    await updateAllAdvisories(env);
    expect((await feed()).advisories).toEqual([fixed]);
  });

  it("lists every affected version, also one whose problem is found after it was replaced or delisted", async () => {
    const first = await release("1.0.0", "1");
    const second = await release("1.1.0", "2", 55);
    await post(`apps/${APP}/delist`, { reason: "Gone" });
    await rescan(first, 30, [critical()]);
    expect((await feed()).advisories).toMatchObject([{ advisory_version: 1, status: "ADVISORY_STATUS_ACTIVE", affected_entry_digests: [first.entry_digest] }]);
    await rescan(second, 29, [critical()]);
    expect((await feed()).advisories).toMatchObject([
      { advisory_version: 2, status: "ADVISORY_STATUS_ACTIVE", affected_entry_digests: [first.entry_digest, second.entry_digest].sort() },
    ]);
  });

  it("only ever raises the version, withdraws instead of removing, and can come back", async () => {
    const first = await release("1.0.0", "1");
    const states: unknown[] = [];
    for (const [minutes, findings] of [[50, [critical()]], [49, [critical()]], [45, []], [40, [critical()]]] as [number, JsonObject[]][]) {
      await rescan(first, minutes, findings);
      const [only, ...others] = (await feed()).advisories;
      expect(others).toEqual([]);
      states.push([only?.advisory_version, only?.status]);
    }
    expect(states).toEqual([
      [1, "ADVISORY_STATUS_ACTIVE"], [1, "ADVISORY_STATUS_ACTIVE"], [2, "ADVISORY_STATUS_WITHDRAWN"], [3, "ADVISORY_STATUS_ACTIVE"],
    ]);
    // An older result that arrives late changes nothing.
    await rescan(first, 48, []);
    expect((await feed()).advisories).toMatchObject([{ advisory_version: 3 }]);
    for (const sql of ["UPDATE advisories SET version = 3", "UPDATE advisories SET version = 9, published_at = 'x'", "DELETE FROM advisories"]) {
      await expect(env.DB.prepare(sql).run(), sql).rejects.toThrow(/must grow|never deleted/);
    }
  });

  it("has workflows too, and nothing about what was never published or is not critical", async () => {
    const workflow = await publish();
    await postScan(await workflowReport(workflow.id, found(finding("CRITICAL", { code: "unsafe_default" }), finding("HIGH"))));
    const { advisories } = await feed();
    expect(advisories).toMatchObject([{ advisory_id: "unsafe_default", entry_kind: "CATALOG_ENTRY_KIND_WORKFLOW", entry_id: "purchases" }]);
    const catalog = await (await read("/catalog.json")).json<{ workflows: Entry[] }>();
    expect(advisories[0]?.affected_entry_digests).toEqual([catalog.workflows[0]?.entry_digest]);

    const other = await release("1.0.0", "1");
    await rescan(other, 30, [finding("HIGH")]);
    const pending = await post("workflows/purchases/delist", { reason: "x" });
    expect(pending.status).toBe(204);
    expect((await feed()).advisories).toHaveLength(1);
  });

  it("is public, cached and answers 304 until an advisory changes", async () => {
    const empty = await get("/advisories.json", { headers: { Origin: "https://anybody.test" } });
    expect(empty.status).toBe(200);
    expect(empty.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(empty.headers.get("Cache-Control")).toMatch(/^public, max-age=60/);
    expect(await empty.json()).toEqual({ schema_version: 1, generated_at: "2027-01-02T00:00:00Z", advisories: [] });
    const etag = empty.headers.get("ETag") ?? "";
    const again = () => read("/advisories.json", { "If-None-Match": etag });
    expect((await get("/advisories.json", { headers: { "If-None-Match": etag } })).status).toBe(304);

    // A release alone changes the catalog, not the feed.
    const first = await release("1.0.0", "1");
    expect((await again()).status).toBe(304);
    await rescan(first, 50, [critical()]);
    const changed = await again();
    expect(changed.status).toBe(200);
    expect(changed.headers.get("ETag")).not.toBe(etag);
    await updateAllAdvisories(env);
    expect((await read("/advisories.json")).headers.get("ETag")).toBe(changed.headers.get("ETag"));
    await messageOf(AdvisoryFeedSchema, read("/advisories.json"));
  });

  it("gives everybody the same, and takes nothing about what they have installed", async () => {
    const first = await release("1.0.0", "1");
    await rescan(first, 50, [critical()]);
    await caches.default.delete(`${ORIGIN}/advisories.json`);
    const all = await (await get("/advisories.json")).text();
    const before = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).results.length;
    for (const query of ["?installed=example-app", `?entry_digest=${first.entry_digest}`, "?entry_id=other"]) {
      // The address of the cached copy has no query, so nothing of it is kept either.
      const response = await get(`/advisories.json${query}`, { headers: { "X-Installed": "example-app" } });
      expect(await response.text(), query).toBe(all);
      expect(await caches.default.match(`${ORIGIN}/advisories.json${query}`)).toBeUndefined();
    }
    const response = await get("/advisories.json", { method: "POST", body: JSON.stringify({ installed: ["example-app"] }) });
    expect([response.status, response.headers.get("Allow")]).toEqual([405, "GET, HEAD"]);
    expect((await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).results).toHaveLength(before);
  });

  it("is repaired by the cron trigger if the update after a scan failed", async () => {
    const first = await release("1.0.0", "1");
    vi.spyOn(console, "error").mockReturnValue();
    await env.DB.exec("CREATE TRIGGER broken BEFORE INSERT ON advisories BEGIN SELECT RAISE(ABORT, 'broken'); END");
    await rescan(first, 50, [critical()]);
    expect((await feed()).advisories).toEqual([]);
    await env.DB.exec("DROP TRIGGER broken");
    await worker.scheduled(createScheduledController(), env);
    expect((await feed()).advisories).toMatchObject([{ advisory_id: ADVISORY, advisory_version: 1 }]);
  });
});

describe("TestPausedCatalogInstall", () => {
  it("shows a critical finding at once where an installer asks, even while the cached index does not have it", async () => {
    const first = await release("1.0.0", "1");
    await caches.default.delete(`${ORIGIN}/catalog.json`);
    const before = await indexed(get("/catalog.json"));
    expect(before?.security_scan).toMatchObject({ status: "passed", installs_paused: false });
    expect((await fresh()).security_scan).toMatchObject({ installs_paused: false });
    const etag = (await get("/catalog.json")).headers.get("ETag") ?? "";

    await rescan(first, 30, [critical()]);
    // The edge still has the old index, so it can't be what an install trusts.
    expect(await indexed(get("/catalog.json"))).toEqual(before);
    const now = await fresh();
    expect(now.security_scan).toMatchObject({
      status: "failed", waived: false, installs_paused: true, advisory_id: ADVISORY, advisory_summary: "openssl lets a remote caller run code. Update it.",
    });
    expect((await get(`/api/v1/apps/${APP}`)).headers.get("Cache-Control")).toBe("no-store");

    // The pause is no part of the release.
    expect(now.entry_digest).toBe(before?.entry_digest);
    expect({ ...now, security_scan: null }).toEqual({ ...before, security_scan: null });
    const index = await read("/catalog.json", { "If-None-Match": etag });
    expect(index.status).toBe(200);
    expect(index.headers.get("ETag")).not.toBe(etag);
    expect(await indexed(Promise.resolve(index))).toEqual(now);
    expect(await audit("pause_installs")).toMatchObject([{ target_id: APP, details: { entry_digest: first.entry_digest } }]);
  });

  it("resumes with a fixed release", async () => {
    const first = await release("1.0.0", "1");
    await rescan(first, 30, [critical()]);
    expect((await fresh()).security_scan).toMatchObject({ installs_paused: true });
    const second = await release("1.0.1", "2", 20);
    expect(await fresh()).toMatchObject({ version: "1.0.1", entry_digest: second.entry_digest, security_scan: { status: "passed", installs_paused: false } });
    // The old one is still known to be bad.
    expect((await feed()).advisories).toMatchObject([{ status: "ADVISORY_STATUS_RESOLVED", affected_entry_digests: [first.entry_digest] }]);
  });

  it("resumes with an exception by an admin, only for exactly that release and what was found in it", async () => {
    const first = await release("1.0.0", "1");
    await rescan(first, 30, [critical()]);
    const reason = "Nothing here uses that part.";
    expect((await post(`submissions/${first.id}/approve`, { revision: 1, security_waiver_reason: reason })).status).toBe(200);
    expect(await fresh()).toMatchObject({ entry_digest: first.entry_digest, security_scan: { status: "failed", waived: true, waiver_disclosure: reason, installs_paused: false } });
    expect((await feed()).advisories).toMatchObject([{ advisory_version: 2, status: "ADVISORY_STATUS_WAIVED", affected_entry_digests: [first.entry_digest] }]);
    expect(await audit("waive_security")).toMatchObject([{ actor_github_id: 100, details: { security_waiver_reason: reason } }]);
    expect((await env.DB.prepare("SELECT w.entry_digest FROM security_waivers AS w JOIN audit_log AS a ON a.id = w.audit_id").all()).results)
      .toEqual([{ entry_digest: first.entry_digest }]);

    // Something else in the same release.
    await rescan(first, 25, [critical(), critical("CVE-2027-0002")]);
    expect((await fresh()).security_scan).toMatchObject({ waived: false, installs_paused: true });
    expect((await feed()).advisories.map(({ status }) => status)).toEqual(["ADVISORY_STATUS_ACTIVE", "ADVISORY_STATUS_ACTIVE"]);

    // The same in another release.
    const second = await release("1.0.1", "2", 20);
    expect((await fresh()).security_scan).toMatchObject({ installs_paused: false });
    await rescan(second, 10, [critical()]);
    expect((await fresh()).security_scan).toMatchObject({ waived: false, installs_paused: true });
  });

  it("pauses workflows in the same way", async () => {
    const workflow = await publish();
    await postScan(await workflowReport(workflow.id, found(critical())));
    const detail = await (await get("/api/v1/workflows/purchases")).json<{ workflow: { workflow: Entry } }>();
    expect(detail.workflow.workflow.security_scan).toMatchObject({ installs_paused: true, advisory_id: ADVISORY });
  });
});
