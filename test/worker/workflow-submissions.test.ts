// SPDX-License-Identifier: Apache-2.0
// Workflows from their publisher, until their review.
import { createScheduledController } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { ListMyWorkflowSubmissionsResponseSchema, WorkflowSubmissionResponseSchema } from "@workfort/proto";
import { describe, expect, it } from "vitest";
import worker from "../../src/worker/index";
import { bundleWith, exampleWorkflow, fullBundle, minimalBundle } from "../fixtures/workflow-vectors";
import { block, send, signIn } from "./client";
import { admin, bundleNamed, count, edit, FULL, messageOf, PATH, publish, publisher, QUEUE, refused, submissionOf, submit, upload } from "./workflows";

describe("submitting a workflow", () => {
  it("names every problem, and stores nothing of what it refuses", async () => {
    const bad = exampleWorkflow("purchases", { version: "1", bundle_url: "https://example.org/x", icon_url: "https://example.org/y" });
    const entry = await refused(submit(bad, { bundle: bundleWith(["team_id"], "t") }), 422, "invalid_manifest");
    expect(entry.errors?.map(({ location }) => location)).toEqual(expect.arrayContaining([
      "body.workflow.version", "body.workflow.bundle_url", "body.workflow.icon_url",
    ]));
    expect(entry.errors?.some(({ location }) => location?.startsWith("body.bundle"))).toBe(true);
    for (const bundle of [undefined, null, fullBundle.bundle, "", "PK\u0003\u0004", ` ${FULL}`, `${FULL}\n`, FULL.replace("{", '{"key":"x",'), "\ud800"]) {
      await refused(submit(exampleWorkflow(), { bundle }), 422, "invalid_bundle");
    }
    await refused(submit(exampleWorkflow(), { extra: 1 }), 422, "invalid_submission");
    await refused(submit(exampleWorkflow(), { icon_sha256: "x" }), 422, "invalid_submission");
    await refused(send(PATH, { method: "POST", token: publisher, body: "x".repeat(1536 * 1024 + 1) }), 413, "body_too_large");
    expect(await count("workflow_submissions")).toBe(0);
    expect(await count("workflow_bundles")).toBe(0);
  });

  it("is for publishers who are not blocked, and from this site only", async () => {
    await refused(send(PATH, { method: "POST", json: {} }), 401, "unauthenticated");
    await refused(send(PATH, { method: "POST", token: publisher, json: {}, origin: "https://evil.example" }), 403, "origin_mismatch");
    await block(1);
    await refused(submit(), 403, "blocked");
    await refused(send(QUEUE, { token: publisher }), 403, "not_admin");
  });

  it("keeps reserved names for admins, and the start of the bundles' address for nobody", async () => {
    await refused(submit(exampleWorkflow("admin")), 422, "invalid_manifest");
    await submissionOf(submit(exampleWorkflow("admin"), {}, admin), 201);
    await refused(submit(exampleWorkflow("sha256"), {}, admin), 422, "invalid_manifest");
  });

  it("accepts only pictures and icons of the publisher or of the workflow", async () => {
    const theirs = await upload(await signIn(2), 3);
    const assets = (sha256: string) => exampleWorkflow("purchases", { preview_assets: [{ digest: `sha256:${sha256}`, alt: "x" }] });
    const problem = await refused(submit(assets(theirs.sha256), { icon_sha256: theirs.sha256 }), 422, "invalid_submission");
    expect(problem.errors?.map(({ location }) => location)).toEqual(["body.icon_sha256", "body.workflow.preview_assets[0].digest"]);

    const own = await upload(publisher, 4);
    await publish(assets(own.sha256));
    await env.DB.prepare("DELETE FROM icon_uploads").run();
    await submissionOf(submit({ ...assets(own.sha256), version: "0.2.0" }), 201);
    await env.DB.prepare("UPDATE icons SET created_at = '2020-01-01T00:00:00.000Z'").run();
    await worker.scheduled(createScheduledController(), env);
    const { results } = await env.DB.prepare("SELECT sha256 FROM icons").all<{ sha256: string }>();
    expect(results).toEqual([{ sha256: own.sha256 }]);
  });

  it("lets only the owner update a workflow, and only one submission of it wait", async () => {
    await publish();
    await refused(submit(exampleWorkflow("purchases", { version: "0.2.0" }), {}, await signIn(2)), 403, "not_owner");
    await submissionOf(submit(exampleWorkflow("purchases", { version: "0.2.0" })), 201);
    await refused(submit(exampleWorkflow("purchases", { version: "0.3.0" })), 409, "pending_exists");
    await refused(submit(exampleWorkflow("purchases", { version: "0.3.0" }), {}, admin), 409, "pending_exists");
  });

  it("allows 5 pending submissions, also when they arrive together", async () => {
    const answers = await Promise.all(Array.from({ length: 7 }, (_, i) => submit(exampleWorkflow(`flow-${String(i)}`), { bundle: minimalBundle.canonical })));
    expect(answers.map(({ status }) => status).sort()).toEqual([201, 201, 201, 201, 201, 429, 429]);
    expect(await count("workflow_submission_revisions")).toBe(5);
    expect(await count("workflow_bundles")).toBe(1);
  });

  it("adds revisions, and keeps the bytes of only the latest", async () => {
    const { id } = await submissionOf(submit(), 201);
    const other = bundleNamed("Other");
    expect(await submissionOf(edit(id, exampleWorkflow(), { bundle: other, expected_revision: 1 }))).toMatchObject({ revision: 2 });
    await refused(edit(id, exampleWorkflow(), { expected_revision: 1 }), 409, "stale_revision");
    await refused(edit(id, exampleWorkflow("renamed")), 422, "invalid_submission");
    await refused(edit(id, exampleWorkflow(), {}, await signIn(2)), 404, "not_found");
    expect(await count("workflow_submission_revisions")).toBe(2);
    expect(await count("workflow_bundles")).toBe(2);
    await worker.scheduled(createScheduledController(), env);
    expect(await count("workflow_bundles")).toBe(1);
    const own = await messageOf(WorkflowSubmissionResponseSchema, send(`${PATH}/${id}`, { token: publisher }));
    expect(own.bundle).toBe(other);
    expect((await send(`${PATH}/${id}`, { token: admin })).status).toBe(404);
    expect((await send(`${QUEUE}/${id}`, { token: admin })).status).toBe(200);
    expect((await send(`${PATH}/${id}`, { token: await signIn(3) })).status).toBe(404);
  });

  it("withdraws once, and lists only the caller's", async () => {
    const { id } = await submissionOf(submit(), 201);
    await submissionOf(submit(exampleWorkflow("other"), {}, await signIn(2)), 201);
    expect(await submissionOf(send(`${PATH}/${id}/withdraw`, { method: "POST", token: publisher }))).toMatchObject({ status: "withdrawn" });
    await refused(send(`${PATH}/${id}/withdraw`, { method: "POST", token: publisher }), 409, "not_pending");
    await refused(edit(id, exampleWorkflow()), 409, "not_pending");
    const mine = await messageOf(ListMyWorkflowSubmissionsResponseSchema, send(`${PATH}/mine`, { token: publisher }));
    expect([mine.total, mine.items.map((item) => item.id)]).toEqual([1, [id]]);
  });
});
