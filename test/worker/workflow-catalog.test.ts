// SPDX-License-Identifier: Apache-2.0
// Workflows in the catalog, as a reader sees them.
import { env } from "cloudflare:workers";
import type { JsonObject } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/worker/wire";
import { catalogWorkflow } from "../../src/worker/workflow-catalog";
import { workflowDigest } from "../../src/worker/workflow-manifest";
import { exampleWorkflow, fullBundle } from "../fixtures/workflow-vectors";
import { ORIGIN, signIn } from "./client";
import { approve, bundleNamed, bundlePath, catalog, found, FULL, listKey, publish, publisher, read, refused, submissionOf, submit, upload } from "./workflows";

describe("TestArmoryWorkflowManifestAndDigest: publishing", () => {
  it("publishes exactly the reviewed bytes, with the same digest in all three answers", async () => {
    const icon = await upload(publisher, 1);
    const picture = await upload(publisher, 2);
    const workflow = exampleWorkflow("purchases", { preview_assets: [{ digest: `sha256:${picture.sha256}`, alt: "The board" }] });
    const pending = await submissionOf(submit(workflow, { icon_sha256: icon.sha256, note: "Hello" }), 201);
    expect(pending).toMatchObject({ status: "pending", revision: 1, note: "Hello", submitterGithubId: 1n, submitterGithubLogin: "alice", iconSha256: icon.sha256 });
    const path = await bundlePath(FULL);

    // Nothing is public before its review.
    expect((await catalog()).workflows).toEqual([]);
    for (const hidden of [path, icon.url, picture.url, "/api/v1/workflows/purchases"]) expect((await read(hidden)).status, hidden).toBe(404);
    const before = (await read("/catalog.json")).headers.get("ETag");

    await submissionOf(approve(pending.id));
    const { apps, workflows: [entry, ...others] } = await catalog();
    expect([apps, others]).toEqual([[], []]);
    const digest = `sha256:${await sha256Hex(FULL)}`;
    expect(digest).toBe(fullBundle.bundle_digest);
    expect(entry).toMatchObject({
      ...workflow,
      icon_url: ORIGIN + icon.url,
      bundle_digest: digest,
      bundle_size_bytes: fullBundle.bundle_size_bytes,
      bundle_url: ORIGIN + path,
      preview_assets: [{ digest: `sha256:${picture.sha256}`, media_type: "image/png", alt: "The board", url: ORIGIN + picture.url }],
    });
    expect(entry?.entry_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const list = await (await read("/api/v1/workflows", {}, listKey())).json<{ items: { workflow: JsonObject; owner_login: string }[]; total: number }>();
    const detail = await (await read("/api/v1/workflows/purchases")).json<{ workflow: { workflow: JsonObject; owner_login: string } }>();
    expect([list.total, list.items[0]?.owner_login, detail.workflow.owner_login]).toEqual([1, "alice", "alice"]);
    expect([list.items[0]?.workflow, detail.workflow.workflow]).toEqual([entry, entry]);

    const answer = await read(path);
    expect(answer.status).toBe(200);
    expect(answer.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(answer.headers.get("Cache-Control")).toContain("immutable");
    expect(await answer.text()).toBe(FULL);
    for (const open of [icon.url, picture.url]) expect((await read(open)).status, open).toBe(200);
    const after = (await read("/catalog.json")).headers.get("ETag");
    expect(after).not.toBe(before);
  });

  it("answers to every origin, from the cache of the edge, and with 304 for what is known", async () => {
    await publish();
    for (const [path, key] of [["/catalog.json"], ["/api/v1/workflows", listKey()], ["/api/v1/workflow-categories"], [await bundlePath(FULL)]] as [string, string?][]) {
      const response = await read(path, {}, key);
      expect([response.status, response.headers.get("Access-Control-Allow-Origin")], path).toEqual([200, "*"]);
      expect(response.headers.get("Cache-Control"), path).toMatch(/^public, max-age=/);
      const etag = response.headers.get("ETag") ?? "";
      expect(etag, path).not.toBe("");
      expect((await read(path, { "If-None-Match": etag }, key)).status, path).toBe(304);
      expect(await caches.default.match(ORIGIN + (key ?? path)), path).toBeDefined();
    }
    // Whoever installs it asks here whether that is paused, so no copy may be older than D1.
    const detail = await read("/api/v1/workflows/purchases");
    expect([detail.status, detail.headers.get("Access-Control-Allow-Origin"), detail.headers.get("Cache-Control")]).toEqual([200, "*", "no-store"]);
    expect((await read("/api/v1/workflows/purchases", { "If-None-Match": detail.headers.get("ETag") ?? "" })).status).toBe(304);
    expect(await caches.default.match(`${ORIGIN}/api/v1/workflows/purchases`)).toBeUndefined();
    expect((await read("/api/v1/workflows/gone")).status).toBe(404);
    expect((await read("/api/v1/workflows?page=0")).status).toBe(400);
    expect((await read("/workflows/sha256/nothing.json")).status).toBe(404);
  });

  it("finds workflows by their words, their tags and their category, apart from the apps", async () => {
    await publish();
    await publish(exampleWorkflow("bug-triage", { label: "Bug triage", tagline: "Sort reports", category: "development", tags: ["self-hosted"] }), {}, await signIn(2));
    expect(await found("")).toEqual(["bug-triage", "purchases"]);
    expect(await found("budg")).toEqual(["purchases"]);
    expect(await found("self-hosted")).toEqual(["bug-triage"]);
    expect(await found("", "finance")).toEqual(["purchases"]);
    expect(await (await read("/api/v1/workflow-categories")).json()).toEqual({ categories: [{ name: "development", count: 1 }, { name: "finance", count: 1 }] });
    expect(await (await read("/api/v1/categories")).json()).toEqual({ categories: [] });
    await publish(exampleWorkflow("purchases", { tags: ["orders"], version: "0.2.0" }));
    expect(await found("budget")).toEqual(["purchases"]); // still in its tagline
    expect(await found("approvals")).toEqual([]);
    expect(await found("orders")).toEqual(["purchases"]);
  });

  it("never lets a version come back with other bytes", async () => {
    await publish();
    const problem = await refused(submit(exampleWorkflow(), { bundle: bundleNamed("Other") }), 422, "invalid_submission");
    expect(problem.errors?.map(({ location }) => location)).toEqual(["body.workflow.version"]);
    // The same bytes with a better description are no other bytes.
    await publish(exampleWorkflow("purchases", { description: "Better" }));
    await publish(exampleWorkflow("purchases", { version: "0.2.0" }), { bundle: bundleNamed("Other") });
  });

  it("checks the version again when it publishes", async () => {
    const mine = await submissionOf(submit(), 201);
    // For a name that nobody has yet, two publishers can wait at the same time.
    const other = await submissionOf(submit(exampleWorkflow(), { bundle: bundleNamed("Other") }, await signIn(2)), 201);
    await submissionOf(approve(mine.id));
    await refused(approve(other.id), 409, "not_pending");
    // As if it had been edited while the first was approved.
    await env.DB.prepare("UPDATE workflow_submissions SET status = 'pending', submitter_account = 1 WHERE id = ?").bind(other.id).run();
    await refused(approve(other.id), 409, "version_taken");
    expect((await catalog()).workflows[0]?.bundle_digest).toBe(fullBundle.bundle_digest);
  });
});

it("writes the same entry_digest as the contract for what it stores", async () => {
  await publish();
  const row = await env.DB.prepare("SELECT manifest_json, icon_sha256, icon_ext FROM workflows").first<{ manifest_json: string; icon_sha256: null; icon_ext: null }>();
  if (!row) throw new Error("nothing is published");
  const [here, elsewhere] = await Promise.all([ORIGIN, "https://other.test"].map((origin) => catalogWorkflow(row, origin)));
  if (!here || !elsewhere) throw new Error("no workflow");
  expect(elsewhere.bundleUrl).not.toBe(here.bundleUrl);
  expect(elsewhere.entryDigest).toBe(here.entryDigest);
  expect(await workflowDigest(here)).toBe(here.entryDigest);
  // Worked out on its own, from the words of the contract.
  const { bundle_digest, bundle_size_bytes } = fullBundle;
  const hashed: JsonObject = { ...exampleWorkflow(), bundle_digest, bundle_size_bytes };
  const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, member]) => [key, sorted(member)]))
      : value;
  expect(here.entryDigest).toBe(`sha256:${await sha256Hex(JSON.stringify(sorted(hashed)))}`);
});
