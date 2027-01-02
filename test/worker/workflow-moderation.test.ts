// SPDX-License-Identifier: Apache-2.0
// Reviewing, delisting and transferring workflows.
import { env } from "cloudflare:workers";
import { ListWorkflowReviewsResponseSchema, WorkflowReviewResponseSchema, WorkflowSubmissionResponseSchema } from "@workfort/proto";
import { describe, expect, it, vi } from "vitest";
import { exampleWorkflow } from "../fixtures/workflow-vectors";
import { block, COOKIE, send, signIn } from "./client";
import { admin, approve, bundleNamed, bundlePath, catalog, edit, found, FULL, messageOf, PATH, post, publish, publisher, QUEUE, read, refused, submissionOf, submit, upload } from "./workflows";

describe("moderating workflows", () => {
  const audit = async () =>
    (await env.DB.prepare("SELECT action, target_type, target_id, details_json FROM audit_log ORDER BY rowid").all<{ action: string; target_type: string; target_id: string; details_json: string }>()).results;

  it("shows the admin both bundles, and publishes only the revision on the page", async () => {
    await publish();
    const other = bundleNamed("Other");
    const { id } = await submissionOf(submit(exampleWorkflow("purchases", { version: "0.2.0" }), { bundle: other }), 201);
    const queue = await messageOf(ListWorkflowReviewsResponseSchema, send(QUEUE, { token: admin }));
    expect(queue.items.map(({ submission }) => submission?.id)).toEqual([id]);
    const review = await messageOf(WorkflowReviewResponseSchema, send(`${QUEUE}/${id}`, { token: admin }));
    expect([review.bundle, review.publishedBundle]).toEqual([other, FULL]);
    expect(review.review?.publishedWorkflow).toMatchObject({ version: "0.1.0" });
    await edit(id, exampleWorkflow("purchases", { version: "0.3.0" }), { bundle: other });
    await refused(approve(id), 409, "stale_revision");
    await submissionOf(approve(id, 2));
    expect((await catalog()).workflows).toMatchObject([{ version: "0.3.0" }]);
    expect((await read(await bundlePath(FULL))).status).toBe(404);
    expect((await audit()).map(({ action, target_type, target_id }) => [action, target_type, target_id]).at(-1)).toEqual(["approve", "workflow_submission", id]);
  });

  it("rejects with a reason", async () => {
    const { id } = await submissionOf(submit(), 201);
    await refused(post(`workflow-submissions/${id}/reject`, { revision: 1 }), 422, "invalid_request");
    expect(await submissionOf(post(`workflow-submissions/${id}/reject`, { revision: 1, reason: "No" }))).toMatchObject({ status: "rejected", reviewNote: "No" });
    await refused(approve(id), 409, "not_pending");
    expect((await catalog()).workflows).toEqual([]);
    const rejected = await messageOf(ListWorkflowReviewsResponseSchema, send(`${QUEUE}?status=rejected`, { token: admin }));
    expect(rejected.total).toBe(1);
  });

  it("doesn't publish for somebody who was blocked", async () => {
    const { id } = await submissionOf(submit(), 201);
    await block(1);
    await refused(approve(id), 409, "blocked");
    expect(await audit()).toEqual([]);
  });

  it("delists: nothing of it stays public, and its name stays with the owner", async () => {
    const icon = await upload();
    await publish(exampleWorkflow(), { icon_sha256: icon.sha256 });
    const { id } = await submissionOf(submit(exampleWorkflow("purchases", { version: "0.2.0" })), 201);
    expect((await post("workflows/purchases/delist", { reason: "Unsafe" })).status).toBe(204);
    await refused(post("workflows/purchases/delist", { reason: "Unsafe" }), 409, "not_published");
    await refused(post("workflows/gone/delist", { reason: "Unsafe" }), 404, "not_found");
    expect((await catalog()).workflows).toEqual([]);
    expect(await found("")).toEqual([]);
    for (const path of ["/api/v1/workflows/purchases", await bundlePath(FULL), icon.url]) expect((await read(path)).status, path).toBe(404);
    expect((await messageOf(WorkflowSubmissionResponseSchema, send(`${PATH}/${id}`, { token: publisher }))).submission?.status).toBe("rejected");
    expect((await audit()).at(-1)).toMatchObject({ action: "delist", target_type: "workflow", target_id: "purchases" });
    await refused(submit(exampleWorkflow("purchases", { version: "0.2.0" }), {}, await signIn(2)), 403, "not_owner");

    const again = await submissionOf(submit(exampleWorkflow("purchases", { version: "0.2.0" })), 201);
    const { review } = await messageOf(WorkflowReviewResponseSchema, send(`${QUEUE}/${again.id}`, { token: admin }));
    expect(review?.warnings).toMatchObject([{ code: "previously_delisted", message: "This workflow was delisted: Unsafe" }]);
    await submissionOf(approve(again.id));
    expect(await found("")).toEqual(["purchases"]);
  });

  it("transfers a workflow, which its old owner can't update any more", async () => {
    const github = vi.spyOn(globalThis, "fetch").mockImplementation(() => Promise.resolve(Response.json({ id: 2, login: "bob", type: "User" })));
    try {
      await publish();
      const before = (await read("/catalog.json")).headers.get("ETag");
      expect((await post("workflows/purchases/transfer-owner", { github_user_id: "2", github_login: "bob" })).status).toBe(204);
      await refused(post("workflows/purchases/transfer-owner", { github_user_id: "2", github_login: "bob" }), 409, "already_owner");
      await refused(submit(exampleWorkflow("purchases", { version: "0.2.0" })), 403, "not_owner");
      expect((await read("/catalog.json")).headers.get("ETag")).toBe(before);
      expect((await audit()).at(-1)).toMatchObject({ action: "transfer_owner", target_type: "workflow" });
    } finally {
      github.mockRestore();
    }
  });

  it("lets an app and a workflow have the same name", async () => {
    await publish();
    expect((await read("/api/v1/apps/purchases")).status).toBe(404);
    expect((await post("apps/purchases/delist", { reason: "x" })).status).toBe(404);
    expect((await read("/api/v1/workflows/purchases", { Cookie: `${COOKIE}=${admin}` })).status).toBe(200);
  });
});
