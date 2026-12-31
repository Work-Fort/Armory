// SPDX-License-Identifier: Apache-2.0
import { env } from "cloudflare:workers";
import type { JsonObject } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import { contractEntries, goldenEntries, manifestOf } from "../fixtures/catalog-entry-vectors";
import { addAdmin, send, signIn } from "./client";
import { publicAnswers, publicDigests } from "./public";

const { standard_app: standard, manifest_mutations: mutations, endpoint_samples: samples } = goldenEntries;
const ADMIN = 1;
const PUBLISHER = 10;

/** Submits a manifest and approves it, as a publisher and an admin do. */
async function publish(publisher: string, admin: string, app: JsonObject) {
  const answer = await send("/api/v1/submissions", { method: "POST", token: publisher, json: { app } });
  expect(answer.status).toBe(201);
  const { submission } = await answer.json<{ submission: { id: string } }>();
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
  const icon = /^(https:.*)\/icons\/([0-9a-f]{64})\.png$/.exec(app.icon_url as string);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO apps (id, owner_github_id, owner_github_login, manifest_json, category, label, tagline,
         description, icon_sha256, icon_ext, status, published_revision_id, created_at, updated_at)
       VALUES (?, 1, ?, ?, 'c', 'l', 't', 'd', ?, 'png', 'published', 'rev_1', ?, ?)`,
    ).bind(app.id, owner_login, JSON.stringify(manifestOf(app)), icon?.[2], created_at, updated_at),
    env.DB.prepare("UPDATE catalog_meta SET updated_at = ?").bind(updated_at),
  ]);
  expect(await publicAnswers("example-app", icon?.[1]))
    .toEqual([samples.catalog, samples.list_apps_response, samples.get_app_response]);
});

it("publisher_cannot_supply_entry_digest_in_submission", async () => {
  const token = await signIn(PUBLISHER);
  let id = "";
  for (const { id: name, request, app, status, code } of contractEntries.inputs) {
    const [method, path] = request === "UpdateSubmissionRequest"
      ? ["PUT", `/api/v1/submissions/${id}`]
      : ["POST", "/api/v1/submissions"];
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
  expect(results).toHaveLength(1);
  expect(results[0]?.manifest_json).not.toContain("entry_digest");
});
