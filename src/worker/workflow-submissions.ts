// SPDX-License-Identifier: Apache-2.0
// Publishers' own submissions of workflows, with the rules of submissions.ts. Nothing here
// changes a published workflow: only the approval of a revision does.
import { create, type DescMessage, type MessageInitShape } from "@bufbuild/protobuf";
import {
  CatalogWorkflowSchema, fromWireJson, ListMyWorkflowSubmissionsResponseSchema, toWireJsonString, WorkflowPreviewSummarySchema,
  WorkflowSubmissionResponseSchema, type WorkflowSubmissionSchema,
} from "@workfort/proto";
import { accountColumn, githubOf, identityOf, readAccount } from "./accounts";
import { readJson } from "./body";
import type { ManifestError } from "./manifest";
import { errorResponse, notFound, type ProblemErrorInit } from "./responses";
import { readScan, scanColumn, type ScanRow } from "./security-records";
import { requirePublisher, requireVerified, type User } from "./session";
import {
  ALLOWED, checksOf, checkValues, notOwner, notPending, readExtras, refusal, REVISIONS_MAX, staleRevision,
  tooManyRevisions, WORKFLOWS, type Checks,
} from "./submission-rules";
import { mayRead, resultsOwnerOf } from "./verification-reads";
import { JSON_TYPE, messageJson, readPaging, sha256Hex } from "./wire";
import { readBundle } from "./workflow-bundle";
import { catalogWorkflow, type WorkflowRow } from "./workflow-catalog";
import { deleteSentDraft } from "./workflow-handoffs";
import { validateWorkflow } from "./workflow-manifest";
import { previewSummary } from "./workflow-summary";

/** A bundle of 512 KiB inside a JSON string, where each quote takes two bytes, and its entry. */
const BODY_MAX = 1536 * 1024;
const SHA256 = /^[0-9a-f]{64}$/;
const CHECKS = checksOf(WORKFLOWS);

export interface WorkflowSubmissionRow extends WorkflowRow, ScanRow {
  id: string;
  status: string;
  revision: number;
  note: string | null;
  review_note: string | null;
  created_at: string;
  updated_at: string;
  submitter_account: number;
  /** For `readAccount`. */
  submitter: string | null;
  bundle_sha256: string;
  /** Who may read the scan besides the admins. */
  results_owner: number;
}

/** Selects submissions, as `s`, with their latest revision, as `r`. */
export const selectWorkflowSubmissions = (env: Cloudflare.Env, columns = "", joins = "") => `
  SELECT s.id, s.status, s.latest_revision AS revision, s.review_note, s.created_at, s.updated_at,
    s.submitter_account, ${accountColumn("s.submitter_account")} AS submitter, r.manifest_json, r.bundle_sha256, r.icon_sha256, r.icon_ext,
    r.note, ${resultsOwnerOf(WORKFLOWS)} AS results_owner, ${scanColumn("r.id", env)} AS security_scan${columns}
  FROM workflow_submissions AS s
  JOIN workflow_submission_revisions AS r ON r.submission_id = s.id AND r.revision_number = s.latest_revision
  ${joins}`;

/** The exact text of the bundle of a row, for selects of one submission only: it can have 512 KiB. */
export const BUNDLE_TEXT = ", (SELECT bundle FROM workflow_bundles WHERE sha256 = r.bundle_sha256) AS bundle";


const selectOwn = (env: Cloudflare.Env, id: string, user: User) =>
  env.DB.prepare(`${selectWorkflowSubmissions(env)} WHERE s.id = ? AND s.submitter_account = ?`).bind(id, user.id);

export const messageResponse = <Desc extends DescMessage>(schema: Desc, message: MessageInitShape<Desc>, status = 200) =>
  new Response(messageJson(schema, message), { status, headers: { "Content-Type": JSON_TYPE } });

/** A submission as `reader` may see it, as in submissions.ts. */
export async function workflowSubmission({ security_scan, ...row }: WorkflowSubmissionRow, origin: string, reader: User) {
  const securityScan = mayRead(reader, row.results_owner) ? readScan({ security_scan }) : undefined;
  return {
    id: row.id,
    status: row.status,
    revision: row.revision,
    workflow: await catalogWorkflow(row, origin),
    ...(row.note !== null && { note: row.note }),
    ...(row.review_note !== null && { reviewNote: row.review_note }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    submitterGithubId: githubOf(readAccount(row.submitter)).id,
    submitterGithubLogin: githubOf(readAccount(row.submitter)).login,
  submitterAccount: identityOf(readAccount(row.submitter)),
    ...(row.icon_sha256 !== null && { iconSha256: row.icon_sha256 }),
    ...(securityScan && { securityScan }),
  } satisfies MessageInitShape<typeof WorkflowSubmissionSchema>;
}

export async function workflowSubmissionResponse(request: Request, row: unknown, reader: User, status = 200): Promise<Response> {
  const { bundle, ...stored } = row as WorkflowSubmissionRow & { bundle?: string | null };
  return messageResponse(WorkflowSubmissionResponseSchema, {
    submission: await workflowSubmission(stored, new URL(request.url).origin, reader),
    ...(typeof bundle === "string" && { bundle }),
  }, status);
}

interface Draft extends WorkflowRow {
  id: string;
  bundle: string;
  bundle_sha256: string;
  pictures: string[];
  note: string | null;
  expectedRevision: number | null;
}

/**
 * Whether an approved revision of a workflow has the same version and other bytes. Its
 * parameters are SQL for the ID, the version and the SHA-256 of the bundle.
 */
export const versionTaken = (id: string, version: string, sha256: string) => `EXISTS (
  SELECT 1 FROM workflow_submissions AS vs JOIN workflow_submission_revisions AS vr
    ON vr.submission_id = vs.id AND vr.revision_number = vs.latest_revision
  WHERE vs.workflow_id = ${id} AND vs.status = 'approved'
    AND vr.manifest_json ->> '$.version' = ${version} AND vr.bundle_sha256 <> ${sha256})`;

/** Where the request had what is wrong. A problem without a path is one of the whole part. */
const located = (errors: readonly ManifestError[], part: string): ProblemErrorInit[] =>
  errors.map(({ path, message }) => ({ location: path ? `${part}.${path}` : part, message }));

/** The images among `wanted` that the user uploaded or that the published workflow has, with their types. */
async function usableImages(env: Cloudflare.Env, user: User, id: string, wanted: readonly string[]) {
  const { results } = await env.DB.prepare(
    `SELECT sha256, ext FROM icons AS i WHERE sha256 IN (SELECT value FROM json_each(?1)) AND (
       EXISTS (SELECT 1 FROM icon_uploads AS u WHERE u.sha256 = i.sha256 AND u.account_id = ?2)
       OR EXISTS (SELECT 1 FROM workflows AS w WHERE w.id = ?3 AND (w.owner_account = ?2 OR ?4) AND (
         w.icon_sha256 = i.sha256 OR EXISTS (
           SELECT 1 FROM workflow_pictures AS p WHERE p.revision_id = w.published_revision_id AND p.sha256 = i.sha256))))`,
  )
    .bind(JSON.stringify(wanted), user.id, id, user.isAdmin ? 1 : 0)
    .all<{ sha256: string; ext: string }>();
  return new Map(results.map(({ sha256, ext }) => [sha256, ext]));
}

/**
 * Checks the body of a new submission or, with the `edited` workflow's ID, of an
 * edit: a SubmitWorkflowRequest. Decoding it would drop the keys that it must not have,
 * so the JSON is checked instead. Returns the response that refuses it if it is not valid.
 */
async function readDraft(request: Request, env: Cloudflare.Env, user: User, edited?: string): Promise<Draft | Response> {
  const body = await readJson(request, BODY_MAX);
  if (body instanceof Response) return body;
  if (typeof body.json !== "object" || body.json === null || Array.isArray(body.json)) {
    return errorResponse(422, "invalid_submission", "the body must be a JSON object");
  }
  const input = body.json as Record<string, unknown>;
  const errors: ProblemErrorInit[] = [];
  const known = ["workflow", "bundle", "icon_sha256", "note", ...(edited === undefined ? [] : ["expected_revision"])];
  if (Object.keys(input).some((key) => !known.includes(key))) {
    errors.push({ location: "body", message: `must have no keys other than ${known.join(", ")}` });
  }

  const entry = validateWorkflow(input.workflow, { allowReserved: user.isAdmin });
  if (!entry.ok) errors.push(...located(entry.errors, "body.workflow"));
  else if (edited !== undefined && entry.workflow.id !== edited) {
    errors.push({ location: "body.workflow.name", message: "must stay the same: submit another workflow on its own" });
  }

  const text = typeof input.bundle === "string" ? input.bundle : undefined;
  const bundle = text === undefined ? undefined : readBundle(text);
  if (!bundle) errors.push({ location: "body.bundle", message: "must be a string: the exact text of the file" });
  else if (!bundle.ok) errors.push(...located(bundle.errors, "body.bundle"));

  const extras = readExtras(input, errors);

  const icon = input.icon_sha256;
  if (icon !== undefined && !(typeof icon === "string" && SHA256.test(icon))) {
    errors.push({ location: "body.icon_sha256", message: "must be 64 lowercase hex characters" });
  }
  if (!entry.ok || !bundle?.ok || text === undefined) {
    const isEntry = !entry.ok;
    return errorResponse(
      422, isEntry ? "invalid_manifest" : "invalid_bundle", `the ${isEntry ? "workflow's entry" : "bundle"} is not valid`, { errors },
    );
  }

  const { workflow } = entry;
  const iconSha256 = errors.length === 0 ? (icon as string | undefined) : undefined;
  const pictures = (workflow.preview_assets ?? []).map(({ digest }) => digest.replace("sha256:", ""));
  const images = await usableImages(env, user, workflow.id, [...pictures, ...(iconSha256 === undefined ? [] : [iconSha256])]);
  if (iconSha256 !== undefined && !images.has(iconSha256)) {
    errors.push({ location: "body.icon_sha256", message: "is not an icon you uploaded or the workflow has" });
  }
  pictures.forEach((sha256, i) => {
    if (images.has(sha256)) return;
    errors.push({
      location: `body.workflow.preview_assets[${String(i)}].digest`, message: "is not a picture you uploaded or the workflow has",
    });
  });

  const sha256 = await sha256Hex(text);
  const taken = await env.DB.prepare(`SELECT ${versionTaken("?1", "?2", "?3")} AS taken`)
    .bind(workflow.id, workflow.version, sha256)
    .first<number>("taken");
  if (taken) {
    errors.push({ location: "body.workflow.version", message: "was already published with another bundle: raise it" });
  }
  if (errors.length > 0) return errorResponse(422, "invalid_submission", "the submission is not valid", { errors });

  const stored = fromWireJson(CatalogWorkflowSchema, workflow);
  stored.bundleDigest = `sha256:${sha256}`;
  stored.bundleSizeBytes = bundle.size;
  stored.previewAssets.forEach((picture, i) => { picture.mediaType = `image/${images.get(pictures[i] ?? "") ?? ""}`; });
  stored.previewSummary = create(WorkflowPreviewSummarySchema, previewSummary(bundle.bundle));
  return {
    id: workflow.id,
    manifest_json: toWireJsonString(CatalogWorkflowSchema, stored),
    bundle: text,
    bundle_sha256: sha256,
    pictures,
    icon_sha256: iconSha256 ?? null,
    icon_ext: iconSha256 === undefined ? null : (images.get(iconSha256) ?? null),
    ...extras,
  };
}

/** Adds a revision to the submission that the condition finds, if any, with its bundle and its pictures. */
function insertRevision(
  env: Cloudflare.Env,
  draft: Draft,
  now: string,
  condition: string,
  values: unknown[],
  revision: string,
): D1PreparedStatement[] {
  const id = `wrev_${crypto.randomUUID()}`;
  return [
    env.DB.prepare(
      `INSERT INTO workflow_submission_revisions (id, submission_id, revision_number, manifest_json, bundle_sha256,
         icon_sha256, icon_ext, note, created_at)
       SELECT ?, s.id, ${revision}, ?, ?, ?, ?, ?, ? FROM workflow_submissions AS s WHERE ${condition}`,
    ).bind(
      id, draft.manifest_json, draft.bundle_sha256, draft.icon_sha256, draft.icon_ext, draft.note, now, ...values,
    ),
    env.DB.prepare(
      `INSERT OR IGNORE INTO workflow_bundles (sha256, bundle, created_at)
       SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM workflow_submission_revisions WHERE id = ?)`,
    ).bind(draft.bundle_sha256, draft.bundle, now, id),
    env.DB.prepare(
      `INSERT INTO workflow_pictures (revision_id, sha256)
       SELECT r.id, j.value FROM workflow_submission_revisions AS r, json_each(?) AS j WHERE r.id = ?`,
    ).bind(JSON.stringify(draft.pictures), id),
  ];
}

/** POST /api/v1/workflow-submissions. ?draft= is the caller's draft that it was made from, which is then deleted. */
export async function createWorkflowSubmission(request: Request, env: Cloudflare.Env): Promise<Response> {
  const user = await requireVerified(request, env);
  if (user instanceof Response) return user;
  const draft = await readDraft(request, env, user);
  if (draft instanceof Response) return draft;

  const id = `wsub_${crypto.randomUUID()}`;
  const now = new Date();
  const checked = checkValues(env, user, draft.id, now);
  // One batch is one transaction. The insert applies the checks itself, and the
  // first statement reads the same ones to tell why it refused.
  const results = await env.DB.batch([
    env.DB.prepare(CHECKS).bind(...checked),
    env.DB.prepare(
      `INSERT INTO workflow_submissions (id, workflow_id, submitter_account, status,
         latest_revision, created_at, updated_at)
       SELECT ?6, ?1, ?2, 'pending', 1, ?7, ?7 FROM (${CHECKS}) WHERE ${ALLOWED}`,
    ).bind(...checked, id, now.toISOString()),
    ...insertRevision(env, draft, now.toISOString(), "s.id = ?", [id], "1"),
    deleteSentDraft(env, new URL(request.url).searchParams.get("draft"), user.id, id),
    selectOwn(env, id, user),
  ]);
  if (results[1]?.meta.changes !== 1) return refusal(results[0]?.results[0] as Checks, WORKFLOWS);
  return workflowSubmissionResponse(request, results.at(-1)?.results[0], user, 201);
}

/** PUT /api/v1/workflow-submissions/{id}: adds a revision. Earlier ones are never changed. */
export async function updateWorkflowSubmission(request: Request, env: Cloudflare.Env, id: string): Promise<Response> {
  const user = await requireVerified(request, env);
  if (user instanceof Response) return user;
  const edited = await env.DB.prepare(
    "SELECT workflow_id FROM workflow_submissions WHERE id = ? AND submitter_account = ?",
  )
    .bind(id, user.id)
    .first<string>("workflow_id");
  if (edited === null) return notFound();
  const draft = await readDraft(request, env, user, edited);
  if (draft instanceof Response) return draft;

  const now = new Date().toISOString();
  const editable = `s.id = ? AND s.submitter_account = ? AND s.status = 'pending'
    AND s.latest_revision < ${String(REVISIONS_MAX)}
    AND s.latest_revision = coalesce(?, s.latest_revision)
    AND (? OR NOT EXISTS (
      SELECT 1 FROM workflows AS w WHERE w.id = s.workflow_id AND w.owner_account <> s.submitter_account))`;
  const values = [id, user.id, draft.expectedRevision, user.isAdmin ? 1 : 0];
  const results = await env.DB.batch([
    ...insertRevision(env, draft, now, editable, values, "s.latest_revision + 1"),
    env.DB.prepare(
      `UPDATE workflow_submissions AS s SET latest_revision = latest_revision + 1, updated_at = ? WHERE ${editable}`,
    ).bind(now, ...values),
    selectOwn(env, id, user),
  ]);
  const row = results.at(-1)?.results[0] as WorkflowSubmissionRow | undefined;
  if (!row) return notFound();
  if (results.at(-2)?.meta.changes === 1) return workflowSubmissionResponse(request, row, user);
  if (row.status !== "pending") return notPending();
  if (draft.expectedRevision !== null && draft.expectedRevision !== row.revision) return staleRevision(row.revision);
  return row.revision >= REVISIONS_MAX ? tooManyRevisions() : notOwner(WORKFLOWS);
}

/** POST /api/v1/workflow-submissions/{id}/withdraw: until it is published, so also after it was rejected. */
export async function withdrawWorkflowSubmission(request: Request, env: Cloudflare.Env, id: string): Promise<Response> {
  const user = await requirePublisher(request, env);
  if (user instanceof Response) return user;
  const [updated, current] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE workflow_submissions SET status = 'withdrawn', updated_at = ?
       WHERE id = ? AND submitter_account = ? AND status IN ('pending', 'rejected')`,
    ).bind(new Date().toISOString(), id, user.id),
    selectOwn(env, id, user),
  ]);
  const row = current?.results[0];
  if (!row) return notFound();
  return updated?.meta.changes === 1 ? workflowSubmissionResponse(request, row, user) : notPending();
}

/** GET /api/v1/workflow-submissions/{id}: for the submitter only. Admins have their own route. */
export async function getWorkflowSubmission(request: Request, env: Cloudflare.Env, id: string): Promise<Response> {
  const user = await requirePublisher(request, env);
  if (user instanceof Response) return user;
  const row = await env.DB.prepare(`${selectWorkflowSubmissions(env, BUNDLE_TEXT)} WHERE s.id = ? AND s.submitter_account = ?`)
    .bind(id, user.id).first<WorkflowSubmissionRow>();
  return row ? workflowSubmissionResponse(request, row, user) : notFound();
}

/** GET /api/v1/workflow-submissions/mine: the caller's submissions, newest first. */
export async function listMyWorkflowSubmissions(request: Request, env: Cloudflare.Env): Promise<Response> {
  const user = await requirePublisher(request, env);
  if (user instanceof Response) return user;
  const { origin, searchParams } = new URL(request.url);
  const { page, limit, errors } = readPaging(searchParams);
  if (errors.length > 0) {
    return errorResponse(400, "invalid_query", "the query parameters are not valid", { errors });
  }
  const [count, rows] = await env.DB.batch([
    env.DB.prepare("SELECT count(*) AS total FROM workflow_submissions WHERE submitter_account = ?").bind(user.id),
    env.DB.prepare(
      `${selectWorkflowSubmissions(env)} WHERE s.submitter_account = ? ORDER BY s.created_at DESC, s.id LIMIT ? OFFSET ?`,
    ).bind(user.id, limit, (page - 1) * limit),
  ]);
  return messageResponse(ListMyWorkflowSubmissionsResponseSchema, {
    items: await Promise.all(((rows?.results ?? []) as WorkflowSubmissionRow[]).map((row) => workflowSubmission(row, origin, user))),
    total: (count?.results[0] as { total: number } | undefined)?.total ?? 0,
    page,
    limit,
  });
}

/**
 * Deletes the bundles that no published workflow and no latest revision has. Every edit
 * can store 512 KiB, and nobody can open an older revision. Their digests stay.
 */
export async function deleteUnusedBundles(env: Cloudflare.Env): Promise<void> {
  await env.DB.prepare(
    `DELETE FROM workflow_bundles WHERE sha256 NOT IN (SELECT bundle_sha256 FROM workflows)
       AND NOT EXISTS (
         SELECT 1 FROM workflow_submission_revisions AS r JOIN workflow_submissions AS s
           ON s.id = r.submission_id AND s.latest_revision = r.revision_number
         WHERE r.bundle_sha256 = workflow_bundles.sha256)`,
  ).run();
}
