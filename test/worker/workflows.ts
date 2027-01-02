// SPDX-License-Identifier: Apache-2.0
// Submitting, publishing and reading workflows, for the tests of them.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { fromJson, type DescMessage, type JsonObject, type JsonValue } from "@bufbuild/protobuf";
import { WorkflowSubmissionResponseSchema, type WorkflowSubmission } from "@workfort/proto";
import { beforeEach, expect } from "vitest";
import worker from "../../src/worker/index";
import { sha256Hex } from "../../src/worker/wire";
import { bundleWith, exampleWorkflow, fullBundle } from "../fixtures/workflow-vectors";
import { addAdmin, ORIGIN, send, signIn } from "./client";
import { addScan } from "./scans";

export const PATH = "/api/v1/workflow-submissions";
export const QUEUE = "/api/v1/admin/workflow-submissions";
export const ADMIN = 100;
export let publisher: string;
export let admin: string;

beforeEach(async () => {
  await addAdmin(ADMIN);
  [publisher, admin] = [await signIn(1, "alice"), await signIn(ADMIN, "root")];
});

export const FULL = fullBundle.canonical;
export const bundleNamed = (name: string) => bundleWith(["name"], name);

export interface Problem { code: string; detail?: string; errors?: { location?: string; message: string }[] }

export const submit = (workflow: JsonObject = exampleWorkflow(), more: object = {}, token = publisher) =>
  send(PATH, { method: "POST", token, json: { workflow, bundle: FULL, ...more } });
export const edit = (id: string, workflow: JsonObject, more: object = {}, token = publisher) =>
  send(`${PATH}/${id}`, { method: "PUT", token, json: { workflow, bundle: FULL, ...more } });
export const post = (path: string, json: unknown, token = admin) => send(`/api/v1/admin/${path}`, { method: "POST", token, json });
/** Approves what has a clean scan. */
export const approve = async (id: string, revision = 1, token = admin) => {
  await addScan(id);
  return post(`workflow-submissions/${id}/approve`, { revision }, token);
};

/** The message of an answer. It fails for a field that Proto doesn't have. */
export const messageOf = async <Desc extends DescMessage>(schema: Desc, response: Promise<Response>) =>
  fromJson(schema, await (await response).json<JsonValue>());

export async function submissionOf(response: Promise<Response>, status = 200): Promise<WorkflowSubmission> {
  const answer = await response;
  const text = await answer.text();
  expect(answer.status, text).toBe(status);
  const { submission } = fromJson(WorkflowSubmissionResponseSchema, JSON.parse(text) as JsonValue);
  if (!submission) throw new Error(text);
  return submission;
}

export async function refused(response: Promise<Response>, status: number, code: string): Promise<Problem> {
  const answer = await response;
  const problem = await answer.json<Problem>();
  expect([answer.status, problem.code], JSON.stringify(problem)).toEqual([status, code]);
  return problem;
}

export async function publish(workflow = exampleWorkflow(), more: object = {}, token = publisher) {
  const { id } = await submissionOf(submit(workflow, more, token), 201);
  return submissionOf(approve(id));
}

/** Reads a public address, never from the edge cache. */
export async function read(path: string, headers: Record<string, string> = {}, key = path) {
  await caches.default.delete(ORIGIN + key);
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request<unknown, IncomingRequestCfProperties>(ORIGIN + path, { headers }), env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

export const listKey = (q = "", category = "", page = "1", limit = "24") =>
  `/api/v1/workflows?${new URLSearchParams({ q, category, page, limit }).toString()}`;
export async function found(q: string, category = "") {
  const response = await read(`/api/v1/workflows?q=${q}&category=${category}`, {}, listKey(q.replace("-", " "), category));
  expect(response.status).toBe(200);
  return (await response.json<{ items: { workflow: { id: string } }[] }>()).items.map(({ workflow }) => workflow.id);
}
export const catalog = async () => (await read("/catalog.json")).json<{ apps: unknown[]; workflows: JsonObject[] }>();
export const bundlePath = (text: string) => sha256Hex(text).then((sha256) => `/workflows/sha256/${sha256}.json`);

export const count = (table: string) => env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>("n");

export async function upload(token = publisher, seed = 1) {
  const body = new Uint8Array(64).fill(seed);
  body.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const response = await send("/api/v1/icons", { method: "POST", token, body });
  expect(response.status).toBe(201);
  return response.json<{ sha256: string; url: string }>();
}

