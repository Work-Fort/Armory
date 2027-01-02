// SPDX-License-Identifier: Apache-2.0
// Published workflows, for public-api.ts.
import type { JsonValue } from "@bufbuild/protobuf";
import {
  CatalogWorkflowSchema, fromWireJson, GetCatalogWorkflowResponseSchema, ListCatalogWorkflowsResponseSchema,
  type CatalogWorkflow,
} from "@workfort/proto";
import { accountColumn, ownerNames, readAccount } from "./accounts";
import { CACHE_CONTROL, json, listPublished } from "./listing";
import { noStore, notFound } from "./responses";
import { readPublicScan, scanColumn, type ScanRow } from "./security-records";
import { JSON_TYPE } from "./wire";
import { workflowDigest } from "./workflow-manifest";

export interface WorkflowRow {
  manifest_json: string;
  icon_sha256: string | null;
  icon_ext: string | null;
}

/** With the scan of exactly the published revision. */
export type PublishedWorkflowRow = WorkflowRow & ScanRow;

interface ListedRow extends PublishedWorkflowRow {
  /** For `readAccount`. */
  owner: string | null;
  created_at: string;
  updated_at: string;
}

const publishedColumns = (env: Cloudflare.Env) =>
  `workflows.manifest_json, workflows.icon_sha256, workflows.icon_ext,
   ${scanColumn("workflows.published_revision_id", env)} AS security_scan`;
const listedColumns = (env: Cloudflare.Env) =>
  `${publishedColumns(env)}, ${accountColumn("workflows.owner_account")} AS owner, workflows.created_at, workflows.updated_at`;

const hexOf = (digest: string) => digest.replace("sha256:", "");

/** A stored workflow, with the addresses and the digest that Armory gives it. */
export async function catalogWorkflow(row: WorkflowRow, origin: string): Promise<CatalogWorkflow> {
  const workflow = fromWireJson(CatalogWorkflowSchema, JSON.parse(row.manifest_json) as JsonValue);
  workflow.iconUrl =
    row.icon_sha256 !== null && row.icon_ext !== null ? `${origin}/icons/${row.icon_sha256}.${row.icon_ext}` : undefined;
  workflow.bundleUrl = `${origin}/workflows/sha256/${hexOf(workflow.bundleDigest)}.json`;
  for (const picture of workflow.previewAssets) {
    picture.url = `${origin}/icons/${hexOf(picture.digest)}.${picture.mediaType.replace("image/", "")}`;
  }
  workflow.entryDigest = await workflowDigest(workflow);
  return workflow;
}

export const selectPublishedWorkflows = (env: Cloudflare.Env) =>
  `SELECT ${publishedColumns(env)} FROM workflows WHERE status = 'published' ORDER BY id`;

/** A published workflow as the public sees it. */
export async function publishedWorkflow(row: PublishedWorkflowRow, origin: string): Promise<CatalogWorkflow> {
  const workflow = await catalogWorkflow(row, origin);
  const scan = readPublicScan(row);
  if (scan) workflow.securityScan = scan;
  return workflow;
}

const listed = async (row: ListedRow, origin: string) => ({
  workflow: await publishedWorkflow(row, origin),
  ...ownerNames(readAccount(row.owner)),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/** GET /api/v1/workflows */
export const listWorkflows = (url: URL, request: Request, env: Cloudflare.Env, ctx: ExecutionContext) =>
  listPublished<ListedRow>("workflows", listedColumns(env), url, request, env, ctx, async ({ rows, ...page }) =>
    json(ListCatalogWorkflowsResponseSchema, {
      ...page,
      items: await Promise.all(rows.map((row) => listed(row, url.origin))),
    }));

/** GET /api/v1/workflows/{id} */
export async function workflowDetail(env: Cloudflare.Env, origin: string, id: string): Promise<Response> {
  const row = await env.DB.prepare(`SELECT ${listedColumns(env)} FROM workflows WHERE id = ? AND status = 'published'`)
    .bind(id)
    .first<ListedRow>();
  return row ? noStore(await json(GetCatalogWorkflowResponseSchema, { workflow: await listed(row, origin) })) : notFound();
}

/** GET /workflows/sha256/{hex}.json: the exact bytes, only while a published workflow has them. */
export async function publicBundle(env: Cloudflare.Env, sha256: string): Promise<Response> {
  const bundle = await env.DB.prepare(
    `SELECT bundle FROM workflow_bundles WHERE sha256 = ?1 AND EXISTS (
       SELECT 1 FROM workflows WHERE bundle_sha256 = ?1 AND status = 'published')`,
  )
    .bind(sha256)
    .first<string>("bundle");
  return bundle === null
    ? notFound()
    : new Response(bundle, {
        headers: { "Content-Type": JSON_TYPE, "Cache-Control": CACHE_CONTROL, ETag: `"${sha256}"` },
      });
}
