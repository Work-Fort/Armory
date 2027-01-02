// SPDX-License-Identifier: Apache-2.0
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { JsonObject } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import worker from "../../src/worker/index";
import { contractEntries, goldenEntries, manifestOf } from "../fixtures/catalog-entry-vectors";
import { exampleManifest } from "../fixtures/example-app";
import { addAccount, addAdmin, ORIGIN, send, signIn } from "./client";
import { addScan } from "./scans";
import { publicAnswers, publicDigests } from "./public";

const { standard_app: standard, manifest_mutations: mutations, endpoint_samples: samples } = goldenEntries;
const ADMIN = 1;
const PUBLISHER = 10;

interface Tagged { id: string; tags: string[] }

/** Submits a manifest and approves it, as a publisher and an admin do. */
async function publish(publisher: string, admin: string, app: object) {
  const answer = await send("/api/v1/submissions", { method: "POST", token: publisher, json: { app } });
  expect(answer.status).toBe(201);
  const { submission } = await answer.json<{ submission: { id: string } }>();
  await addScan(submission.id);
  const approval = await send(`/api/v1/admin/submissions/${submission.id}/approve`, {
    method: "POST", token: admin, json: { revision: 1 },
  });
  expect(approval.status).toBe(200);
}

it("entry_digest_changes_when_published_manifest_changes", async () => {
  await addAdmin(ADMIN);
  const [admin, publisher] = [await signIn(ADMIN), await signIn(PUBLISHER)];
  // Back to the first manifest at the end: the same manifest has the same digest.
  for (const { id, app, entry_digest } of [standard, ...mutations, standard]) {
    await publish(publisher, admin, manifestOf(app));
    expect(await publicDigests("example-app"), id).toEqual([entry_digest, entry_digest, entry_digest]);
  }
});

it("public_answers_match_the_golden_endpoint_samples", async () => {
  const { app, owner_login, created_at, updated_at } = (samples.get_app_response as {
    app: { app: JsonObject; owner_login: string; created_at: string; updated_at: string };
  }).app;
  await addAccount(1, owner_login);
  await env.DB.exec("UPDATE accounts SET handle = NULL");
  const icon = /^(https:.*)\/icons\/([0-9a-f]{64})\.png$/.exec(app.icon_url as string);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO apps (id, owner_account, owner_github_login, manifest_json, category, label, tagline,
         description, icon_sha256, icon_ext, status, published_revision_id, created_at, updated_at)
       VALUES (?, 1, ?, ?, 'c', 'l', 't', 'd', ?, 'png', 'published', 'rev_1', ?, ?)`,
    ).bind(app.id, owner_login, JSON.stringify(manifestOf(app)), icon?.[2], created_at, updated_at),
    env.DB.prepare("UPDATE catalog_meta SET updated_at = ?").bind(updated_at),
  ]);
  expect(await publicAnswers("example-app", icon?.[1]))
    .toEqual([{ ...samples.catalog, workflows: [] }, samples.list_apps_response, samples.get_app_response]);
});

it("catalog_and_search_api_emit_and_match_app_tags", async () => {
  await addAdmin(ADMIN);
  const [admin, publisher] = [await signIn(ADMIN), await signIn(PUBLISHER)];
  const tagsOf = async (id: string) => {
    const [catalog, list, detail] = (await publicAnswers(id)) as unknown as
      [{ apps: Tagged[] }, { items: { app: Tagged }[] }, { app: { app: Tagged } }];
    return [catalog.apps, list.items.map(({ app }) => app), [detail.app.app]].map((apps) => apps.find((app) => app.id === id)?.tags);
  };
  /** The IDs of the apps that a search finds, never from the edge cache. */
  const found = async (q: string) => {
    await caches.default.delete(`${ORIGIN}/api/v1/apps?${new URLSearchParams({ q: q.replace("-", " "), category: "", page: "1", limit: "24" }).toString()}`);
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request<unknown, IncomingRequestCfProperties>(`${ORIGIN}/api/v1/apps?q=${q}`), env, ctx,
    );
    await waitOnExecutionContext(ctx);
    const { items, total } = await response.json<{ items: { app: Tagged }[]; total: number }>();
    expect(total).toBe(items.length);
    return items.map(({ app }) => app.id);
  };

  await publish(publisher, admin, exampleManifest("plain"));
  await publish(publisher, admin, { ...exampleManifest("tagged"), tags: ["self-hosted", "matrix"] });
  expect(await tagsOf("tagged")).toEqual(Array(3).fill(["self-hosted", "matrix"]));
  expect(await tagsOf("plain")).toEqual(Array(3).fill([]));
  for (const q of ["matrix", "matr", "self-hosted", "hosted"]) expect(await found(q), q).toEqual(["tagged"]);

  // An update takes the old tags out of the index.
  await publish(publisher, admin, { ...exampleManifest("tagged"), tags: ["federated"] });
  expect(await tagsOf("tagged")).toEqual(Array(3).fill(["federated"]));
  expect(await found("matrix")).toEqual([]);
  expect(await found("federated")).toEqual(["tagged"]);
});

it("publisher_cannot_supply_entry_digest_in_submission", async () => {
  const token = await signIn(PUBLISHER);
  let id = "";
  for (const { id: name, request, app, status, code } of contractEntries.inputs) {
    const [method, path] = request === "UpdateSubmissionRequest"
      ? ["PUT", `/api/v1/submissions/${id}`]
      : ["POST", "/api/v1/submissions"];
    // An app can have only one pending submission.
    if (id && status === 201) await send(`/api/v1/submissions/${id}/withdraw`, { method: "POST", token });
    const answer = await send(path, { method, token, json: { app } });
    const json = await answer.json<{ code?: string; errors?: { location: string }[]; submission?: { id: string; app: object } }>();
    expect([name, answer.status, json.code]).toEqual([name, status, code]);
    if (Object.hasOwn(app, "entry_digest")) expect(json.errors?.map(({ location }) => location), name).toEqual(["body.app.entry_digest"]);
    if (json.submission) {
      ({ id } = json.submission);
      expect(json.submission.app).not.toHaveProperty("entry_digest");
    }
  }
  const { results } = await env.DB.prepare("SELECT manifest_json FROM submission_revisions").all<{ manifest_json: string }>();
  expect(results).toHaveLength(contractEntries.inputs.filter(({ status }) => status === 201).length);
  for (const { manifest_json } of results) expect(manifest_json).not.toContain("entry_digest");
});
