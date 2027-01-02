// SPDX-License-Identifier: Apache-2.0
// Reviewing submissions of workflows and managing the published ones, as moderation.ts
// does for apps. The search index follows workflows through its triggers.
import type { MessageInitShape } from "@bufbuild/protobuf";
import { ListWorkflowReviewsResponseSchema, WorkflowReviewResponseSchema, type WorkflowReviewSchema } from "@workfort/proto";
import { AUDITED, audited } from "./audit";
import { namedUser } from "./auth";
import { Fields } from "./body";
import { bumpCatalog, REASON } from "./moderation";
import { errorResponse, notFound } from "./responses";
import { scanColumn } from "./security-records";
import { canReopen, currentScanWarnings, insertWaiver, needsWaiver, scanDetails, WAIVER, waivePublished, waiverRequired } from "./security-waivers";
import { bootstrapAdmins, type User } from "./session";
import { BLOCKED, decisionRefusal, latestRevision, notOwnerOf, pendingIdsOf, WORKFLOWS, type Decided } from "./submission-rules";
import { readPaging } from "./wire";
import { catalogWorkflow } from "./workflow-catalog";
import {
  BUNDLE_TEXT, messageResponse, selectWorkflowSubmissions, versionTaken, workflowSubmission, workflowSubmissionResponse,
  type WorkflowSubmissionRow,
} from "./workflow-submissions";

interface ReviewRow extends WorkflowSubmissionRow {
  published_manifest_json: string | null;
  published_icon_sha256: string | null;
  published_icon_ext: string | null;
  workflow_status: string | null;
  delist_reason: string | null;
  security_scan: string | null;
}

const reviewColumns = (env: Cloudflare.Env) => `, ${scanColumn(latestRevision(WORKFLOWS), env)} AS security_scan, w.manifest_json AS published_manifest_json, w.icon_sha256 AS published_icon_sha256,
  w.icon_ext AS published_icon_ext, w.status AS workflow_status, w.delist_reason`;
const PUBLISHED = "LEFT JOIN workflows AS w ON w.id = s.workflow_id";
const selectReviews = (env: Cloudflare.Env) => selectWorkflowSubmissions(reviewColumns(env), PUBLISHED);
const selectReview = (env: Cloudflare.Env) => selectWorkflowSubmissions(
  `${reviewColumns(env)}${BUNDLE_TEXT}, CASE WHEN w.status = 'published' THEN (
     SELECT bundle FROM workflow_bundles WHERE sha256 = w.bundle_sha256) END AS published_bundle`,
  PUBLISHED,
);

async function review(row: ReviewRow, origin: string) {
  const isPublished = row.published_manifest_json !== null && row.workflow_status === "published";
  const warnings = [...currentScanWarnings(row, row.status)];
  if (row.workflow_status === "delisted") {
    warnings.push({
      code: "previously_delisted", message: `This workflow was delisted: ${row.delist_reason ?? "no reason was recorded"}`,
    });
  }
  if (isPublished && row.published_icon_sha256 !== row.icon_sha256) {
    const change = row.published_icon_sha256 === null ? "added" : row.icon_sha256 === null ? "removed" : "replaced";
    warnings.push({ code: "icon_changed", message: `icon: ${change}` });
  }
  return {
    submission: await workflowSubmission(row, origin),
    ...(isPublished && {
      publishedWorkflow: await catalogWorkflow({
        manifest_json: row.published_manifest_json ?? "", icon_sha256: row.published_icon_sha256, icon_ext: row.published_icon_ext,
      }, origin),
    }),
    warnings,
  } satisfies MessageInitShape<typeof WorkflowReviewSchema>;
}

/** GET /api/v1/admin/workflow-submissions: the longest waiting first, or the last reviewed first. */
export async function listWorkflowReviews(request: Request, env: Cloudflare.Env): Promise<Response> {
  const { origin, searchParams } = new URL(request.url);
  const { page, limit, errors } = readPaging(searchParams);
  const status = searchParams.get("status") ?? "pending";
  if (!["pending", "approved", "rejected"].includes(status)) {
    errors.push({ location: "query.status", message: "must be pending, approved or rejected" });
  }
  if (errors.length > 0) {
    return errorResponse(400, "invalid_query", "the query parameters are not valid", { errors });
  }
  const order = status === "pending" ? "s.created_at, s.id" : "s.reviewed_at DESC, s.id";
  const [count, rows] = await env.DB.batch([
    env.DB.prepare("SELECT count(*) AS total FROM workflow_submissions WHERE status = ?").bind(status),
    env.DB.prepare(`${selectReviews(env)} WHERE s.status = ? ORDER BY ${order} LIMIT ? OFFSET ?`)
      .bind(status, limit, (page - 1) * limit),
  ]);
  return messageResponse(ListWorkflowReviewsResponseSchema, {
    items: await Promise.all(((rows?.results ?? []) as ReviewRow[]).map((row) => review(row, origin))),
    total: (count?.results[0] as { total: number } | undefined)?.total ?? 0,
    page,
    limit,
  });
}

/** GET /api/v1/admin/workflow-submissions/{id} */
export async function readWorkflowReview(request: Request, env: Cloudflare.Env, id: string): Promise<Response> {
  const row = await env.DB.prepare(`${selectReview(env)} WHERE s.id = ?`)
    .bind(id)
    .first<ReviewRow & { bundle: string | null; published_bundle: string | null }>();
  if (!row) return notFound();
  return messageResponse(WorkflowReviewResponseSchema, {
    review: await review(row, new URL(request.url).origin),
    ...(row.bundle !== null && { bundle: row.bundle }),
    ...(row.published_bundle !== null && { publishedBundle: row.published_bundle }),
  });
}

const NOT_OWNER = notOwnerOf(WORKFLOWS);
export const VERSION_TAKEN = `EXISTS (SELECT 1 FROM workflow_submission_revisions AS r
  WHERE r.submission_id = s.id AND r.revision_number = s.latest_revision
    AND ${versionTaken("s.workflow_id", "r.manifest_json ->> '$.version'", "r.bundle_sha256")})`;
const SELECT_DECIDED = selectWorkflowSubmissions(
  `, ${BLOCKED} AS blocked, ${NOT_OWNER} AS not_owner, ${VERSION_TAKEN} AS version_taken`,
);
const pendingIds = (condition: string) => pendingIdsOf(WORKFLOWS, condition);

/** More of an audit entry about the submission `s`. */
const SUBMITTED = `'workflow_id', s.workflow_id, 'submitter_github_id', CAST(s.submitter_github_id AS TEXT),
  'submitter_github_login', s.submitter_github_login, 'bundle_sha256', (
    SELECT bundle_sha256 FROM workflow_submission_revisions
    WHERE submission_id = s.id AND revision_number = s.latest_revision)`;

function refused(row: unknown, revision: number): Response {
  const decided = row as (Decided & { version_taken: number }) | undefined;
  const isVersion = decided?.status === "pending" && decided.revision === revision && !decided.blocked
    && !decided.not_owner && decided.version_taken;
  return isVersion
    ? errorResponse(409, "version_taken", "this version was already published with another bundle")
    : decisionRefusal(decided, revision, WORKFLOWS);
}

/** The changes that publish a revision, as publishApp. */
export const publishWorkflow = (
  env: Cloudflare.Env,
  now: string,
  { id, revision, reviewer, note }: { id: string; revision: number; reviewer: number | null; note: string | null },
  auditId: string,
): D1PreparedStatement[] => [
  env.DB.prepare(
    `UPDATE workflow_submissions SET status = 'approved', reviewed_by_github_id = ?, reviewed_at = ?,
       review_note = ?, updated_at = ? WHERE id = ? AND ${AUDITED}`,
  ).bind(reviewer, now, note, now, id, auditId),
  // An older one, such as an admin's, could bring an old version back.
  env.DB.prepare(
    `UPDATE workflow_submissions SET status = 'rejected', reviewed_by_github_id = ?, reviewed_at = ?,
       review_note = 'Another submission for this workflow was approved.', updated_at = ?
     WHERE workflow_id = (SELECT workflow_id FROM workflow_submissions WHERE id = ?) AND status = 'pending'
       AND ${AUDITED}`,
  ).bind(reviewer, now, now, id, auditId),
  // An update keeps the owner, whoever submitted it.
  env.DB.prepare(
    `INSERT INTO workflows (id, owner_github_id, owner_github_login, manifest_json, category, label, tagline,
       description, icon_sha256, icon_ext, bundle_sha256, status, published_revision_id, created_at, updated_at)
     SELECT s.workflow_id, s.submitter_github_id, s.submitter_github_login, r.manifest_json,
       r.manifest_json ->> '$.category', r.manifest_json ->> '$.label', r.manifest_json ->> '$.tagline',
       r.manifest_json ->> '$.description', r.icon_sha256, r.icon_ext, r.bundle_sha256, 'published', r.id, ?, ?
     FROM workflow_submissions AS s JOIN workflow_submission_revisions AS r ON r.submission_id = s.id
     WHERE s.id = ? AND r.revision_number = ? AND ${AUDITED}
     ON CONFLICT (id) DO UPDATE SET manifest_json = excluded.manifest_json, category = excluded.category,
       label = excluded.label, tagline = excluded.tagline, description = excluded.description,
       icon_sha256 = excluded.icon_sha256, icon_ext = excluded.icon_ext, bundle_sha256 = excluded.bundle_sha256,
       status = excluded.status, published_revision_id = excluded.published_revision_id,
       updated_at = excluded.updated_at, delist_reason = NULL`,
  ).bind(now, now, id, revision, auditId),
  bumpCatalog(env, now, auditId),
];

/** The changes that reject a submission. */
export const closeWorkflow = (
  env: Cloudflare.Env,
  now: string,
  { id, reviewer, reason }: { id: string; reviewer: number | null; reason: string },
  auditId: string,
): D1PreparedStatement[] => [
  env.DB.prepare(
    `UPDATE workflow_submissions SET status = 'rejected', reviewed_by_github_id = ?, reviewed_at = ?,
       review_note = ?, updated_at = ? WHERE id = ? AND ${AUDITED}`,
  ).bind(reviewer, now, reason, now, id, auditId),
];

/** More of an audit entry about the submission `s` that is published. */
export const PUBLISHED_WORKFLOW =
  `${SUBMITTED}, 'rejected_submissions', ${pendingIds("p.workflow_id = s.workflow_id AND p.id <> s.id")}`;

/** POST /api/v1/admin/workflow-submissions/{id}/approve: as approveSubmission. */
export async function approveWorkflow(request: Request, env: Cloudflare.Env, admin: User, id: string): Promise<Response> {
  const fields = await Fields.read(request, ["revision", "note", "security_waiver_reason"]);
  if (fields instanceof Response) return fields;
  const revision = fields.positiveInteger("revision");
  const note = fields.optionalText("note", REASON);
  const waiver = fields.optionalText("security_waiver_reason", WAIVER);
  const invalid = fields.refusal();
  if (invalid) return invalid;

  const now = new Date().toISOString();
  const configured = JSON.stringify(bootstrapAdmins(env));
  const select = env.DB.prepare(
    `${selectWorkflowSubmissions(`, ${BLOCKED} AS blocked, ${NOT_OWNER} AS not_owner, ${VERSION_TAKEN} AS version_taken,
      ${needsWaiver(WORKFLOWS, env)} AS needs_waiver`)} WHERE s.id = ?`,
  ).bind(configured, id);
  const { done, row } = await audited(
    env, admin, now,
    {
      action: "approve",
      targetType: "workflow_submission",
      targetId: id,
      details: { revision, note, security_waiver_reason: waiver },
      storedDetails: `json_object(${PUBLISHED_WORKFLOW}, ${scanDetails(WORKFLOWS, env)})`,
      when: `FROM workflow_submissions AS s WHERE s.id = ? AND (s.status = 'pending' OR (? AND ${canReopen(WORKFLOWS, env)})) AND s.latest_revision = ?
        AND NOT ${BLOCKED} AND NOT ${NOT_OWNER} AND NOT ${VERSION_TAKEN} AND (? OR NOT ${needsWaiver(WORKFLOWS, env)})`,
      values: [id, waiver === undefined ? 0 : 1, revision, configured, waiver === undefined ? 0 : 1],
    },
    (auditId) => [
      ...(waiver === undefined ? [] : [insertWaiver(env, WORKFLOWS, now, id, waiver, auditId)]),
      ...publishWorkflow(env, now, { id, revision, reviewer: admin.id, note: note ?? null }, auditId),
    ],
    select,
  );
  const waived = !done && waiver !== undefined && (await waivePublished(env, WORKFLOWS, admin, now, { id, revision, reason: waiver }));
  return (done || waived) && row
    ? workflowSubmissionResponse(request, row)
    : (waiverRequired(row, revision) ?? refused(row, revision));
}

/** POST /api/v1/admin/workflow-submissions/{id}/reject */
export async function rejectWorkflow(request: Request, env: Cloudflare.Env, admin: User, id: string): Promise<Response> {
  const fields = await Fields.read(request, ["revision", "reason"]);
  if (fields instanceof Response) return fields;
  const revision = fields.positiveInteger("revision");
  const reason = fields.text("reason", REASON);
  const invalid = fields.refusal();
  if (invalid) return invalid;

  const now = new Date().toISOString();
  const { done, row } = await audited(
    env, admin, now,
    {
      action: "reject",
      targetType: "workflow_submission",
      targetId: id,
      details: { revision, reason },
      storedDetails: `json_object(${SUBMITTED})`,
      when: "FROM workflow_submissions AS s WHERE s.id = ? AND s.status = 'pending' AND s.latest_revision = ?",
      values: [id, revision],
    },
    (auditId) => closeWorkflow(env, now, { id, reviewer: admin.id, reason }, auditId),
    env.DB.prepare(`${SELECT_DECIDED} WHERE s.id = ?`).bind("[]", id),
  );
  return done && row ? workflowSubmissionResponse(request, row) : decisionRefusal(row as Decided | undefined, revision, WORKFLOWS);
}

/**
 * POST /api/v1/admin/workflows/{id}/delist: as delistApp. The bundle stays in D1, but is not
 * served any more.
 */
export async function delistWorkflow(request: Request, env: Cloudflare.Env, admin: User, id: string): Promise<Response> {
  const fields = await Fields.read(request, ["reason"]);
  if (fields instanceof Response) return fields;
  const reason = fields.text("reason", REASON);
  const invalid = fields.refusal();
  if (invalid) return invalid;

  const now = new Date().toISOString();
  const { done, row } = await audited(
    env, admin, now,
    {
      action: "delist",
      targetType: "workflow",
      targetId: id,
      details: { reason },
      storedDetails: `json_object('rejected_submissions', ${pendingIds("p.workflow_id = workflows.id")})`,
      when: "FROM workflows WHERE id = ? AND status = 'published'",
      values: [id],
    },
    (auditId) => [
      env.DB.prepare(
        `UPDATE workflows SET status = 'delisted', delist_reason = ?, updated_at = ? WHERE id = ? AND ${AUDITED}`,
      ).bind(reason, now, id, auditId),
      env.DB.prepare(
        `UPDATE workflow_submissions SET status = 'rejected', reviewed_by_github_id = ?, reviewed_at = ?,
           review_note = 'The workflow was delisted.', updated_at = ?
         WHERE workflow_id = ? AND status = 'pending' AND ${AUDITED}`,
      ).bind(admin.id, now, now, id, auditId),
      bumpCatalog(env, now, auditId),
    ],
    env.DB.prepare("SELECT id FROM workflows WHERE id = ?").bind(id),
  );
  if (done) return new Response(null, { status: 204 });
  return row ? errorResponse(409, "not_published", "the workflow is already delisted") : notFound();
}

/** POST /api/v1/admin/workflows/{id}/transfer-owner. Not in catalog.json, so its version stays. */
export async function transferWorkflow(request: Request, env: Cloudflare.Env, admin: User, id: string): Promise<Response> {
  const fields = await Fields.read(request, ["github_user_id", "github_login"]);
  if (fields instanceof Response) return fields;
  const owner = await namedUser(env, fields);
  if (owner instanceof Response) return owner;

  const now = new Date().toISOString();
  const { done, row } = await audited(
    env, admin, now,
    {
      action: "transfer_owner",
      targetType: "workflow",
      targetId: id,
      details: { to_github_id: String(owner.id), to_github_login: owner.login },
      storedDetails: `json_object('from_github_id', CAST(w.owner_github_id AS TEXT),
        'from_github_login', w.owner_github_login,
        'rejected_submissions', ${pendingIds("p.workflow_id = w.id AND p.submitter_github_id = w.owner_github_id")})`,
      when: `FROM workflows AS w WHERE w.id = ? AND w.owner_github_id <> ?
        AND NOT EXISTS (SELECT 1 FROM blocked_publishers WHERE github_user_id = ?)`,
      values: [id, owner.id, owner.id],
    },
    (auditId) => [
      // Before the change of the owner, because it reads the old one.
      env.DB.prepare(
        `UPDATE workflow_submissions SET status = 'rejected', reviewed_by_github_id = ?, reviewed_at = ?,
           review_note = 'The workflow was transferred to another owner.', updated_at = ?
         WHERE workflow_id = ? AND status = 'pending'
           AND submitter_github_id = (SELECT owner_github_id FROM workflows WHERE id = ?) AND ${AUDITED}`,
      ).bind(admin.id, now, now, id, id, auditId),
      env.DB.prepare(
        `UPDATE workflows SET owner_github_id = ?, owner_github_login = ? WHERE id = ? AND ${AUDITED}`,
      ).bind(owner.id, owner.login, id, auditId),
    ],
    env.DB.prepare("SELECT owner_github_id FROM workflows WHERE id = ?").bind(id),
  );
  if (done) return new Response(null, { status: 204 });
  if (!row) return notFound();
  return (row as { owner_github_id: number }).owner_github_id === owner.id
    ? errorResponse(409, "already_owner", "the workflow already belongs to this user")
    : errorResponse(409, "blocked", "this user is blocked");
}
