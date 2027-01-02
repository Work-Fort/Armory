// SPDX-License-Identifier: Apache-2.0
// Reviewing submissions and managing published apps. The search index follows
// apps through its triggers.
import { GetAdminSubmissionResponseSchema, ListAdminSubmissionsResponseSchema } from "@workfort/proto";
import { AUDITED, audited } from "./audit";
import { namedUser } from "./auth";
import { Fields } from "./body";
import { deleteDelistedManifests, supersedeUnpublished } from "./release-artifacts";
import { errorResponse, notFound } from "./responses";
import { reviewWarnings } from "./review";
import { scanColumn } from "./security-records";
import { canReopen, currentScanWarnings, insertWaiver, needsWaiver, scanDetails, WAIVER, waivePublished, waiverRequired } from "./security-waivers";
import { bootstrapAdmins, type User } from "./session";
import { selectSubmissions, submission, submissionResponse, type SubmissionRow } from "./submissions";
import { APPS, BLOCKED, decisionRefusal, latestRevision, notOwnerOf, pendingIdsOf, type Decided } from "./submission-rules";
import { baselinesOf, readComparisons, readSummaries } from "./verification-records";
import { catalogApp, JSON_TYPE, messageJson, readPaging } from "./wire";

/** For reasons and notes. */
export const REASON = { max: 1000, multiline: true } as const;

interface ReviewRow extends SubmissionRow {
  app_manifest_json: string | null;
  app_icon_sha256: string | null;
  app_icon_ext: string | null;
  app_status: string | null;
  delist_reason: string | null;
  /** For `readComparisons`. */
  baselines: string;
  security_scan: string | null;
}

const selectReviews = (env: Cloudflare.Env) => selectSubmissions(
  `, ${scanColumn(latestRevision(APPS), env)} AS security_scan, a.manifest_json AS app_manifest_json, a.icon_sha256 AS app_icon_sha256, a.icon_ext AS app_icon_ext,
     a.status AS app_status, a.delist_reason, ${baselinesOf("r.id")} AS baselines`,
  "LEFT JOIN apps AS a ON a.id = s.app_id",
);

function review(row: ReviewRow, origin: string, admin: User) {
  const verifications = readSummaries(row.summaries);
  const comparisons = readComparisons(verifications, row.baselines);
  const published =
    row.app_manifest_json !== null && row.app_status === "published"
      ? catalogApp(
          { manifest_json: row.app_manifest_json, icon_sha256: row.app_icon_sha256, icon_ext: row.app_icon_ext },
          origin,
        )
      : undefined;
  return {
    submission: submission(row, origin, admin),
    publishedApp: published,
    warnings: [...reviewWarnings({
      app: catalogApp(row, origin),
      iconSha256: row.icon_sha256,
      submitterLogin: row.submitter_github_login,
      published: published && { app: published, iconSha256: row.app_icon_sha256 },
      delisted: row.app_status === "delisted" ? { reason: row.delist_reason } : undefined,
      verifications,
      comparisons,
    }), ...currentScanWarnings(row, row.status)],
    verificationComparisons: comparisons,
  };
}

/** GET /api/v1/admin/submissions: the longest waiting first, or the last reviewed first. */
export async function listSubmissions(request: Request, env: Cloudflare.Env, admin: User): Promise<Response> {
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
    env.DB.prepare("SELECT count(*) AS total FROM submissions WHERE status = ?").bind(status),
    env.DB.prepare(
      // The page is chosen first, so that only its rows have their results read.
      `${selectReviews(env)} WHERE s.id IN (
         SELECT s.id FROM submissions AS s WHERE s.status = ? ORDER BY ${order} LIMIT ? OFFSET ?)
       ORDER BY ${order}`,
    ).bind(status, limit, (page - 1) * limit),
  ]);
  const body = messageJson(ListAdminSubmissionsResponseSchema, {
    items: ((rows?.results ?? []) as ReviewRow[]).map((row) => review(row, origin, admin)),
    total: (count?.results[0] as { total: number } | undefined)?.total ?? 0,
    page,
    limit,
  });
  return new Response(body, { headers: { "Content-Type": JSON_TYPE } });
}

/** GET /api/v1/admin/submissions/{id} */
export async function readSubmission(
  request: Request,
  env: Cloudflare.Env,
  admin: User,
  id: string,
): Promise<Response> {
  const row = await env.DB.prepare(`${selectReviews(env)} WHERE s.id = ?`).bind(id).first<ReviewRow>();
  if (!row) return notFound();
  const body = messageJson(GetAdminSubmissionResponseSchema, {
    review: review(row, new URL(request.url).origin, admin),
  });
  return new Response(body, { headers: { "Content-Type": JSON_TYPE } });
}

const NOT_OWNER = notOwnerOf(APPS);
const SELECT_DECIDED = selectSubmissions(`, ${BLOCKED} AS blocked, ${NOT_OWNER} AS not_owner`);
const pendingIds = (condition: string) => pendingIdsOf(APPS, condition);

/** Raises the catalog's version, which its ETag comes from. */
export const bumpCatalog = (env: Cloudflare.Env, now: string, auditId: string) =>
  env.DB.prepare(
    `UPDATE catalog_meta SET version = version + 1, updated_at = ? WHERE id = 1 AND ${AUDITED}`,
  ).bind(now, auditId);

/** The changes that publish a revision. `reviewer` is null if no person decided. */
export const publishApp = (
  env: Cloudflare.Env,
  now: string,
  { id, revision, reviewer, note }: { id: string; revision: number; reviewer: number | null; note: string | null },
  auditId: string,
): D1PreparedStatement[] => [
  env.DB.prepare(
    `UPDATE submissions SET status = 'approved', reviewed_by_github_id = ?, reviewed_at = ?,
       review_note = ?, updated_at = ? WHERE id = ? AND ${AUDITED}`,
  ).bind(reviewer, now, note, now, id, auditId),
  // An older one, such as an admin's, could bring an old version back.
  env.DB.prepare(
    `UPDATE submissions SET status = 'rejected', reviewed_by_github_id = ?, reviewed_at = ?,
       review_note = 'Another submission for this app was approved.', updated_at = ?
     WHERE app_id = (SELECT app_id FROM submissions WHERE id = ?) AND status = 'pending' AND ${AUDITED}`,
  ).bind(reviewer, now, now, id, auditId),
  supersedeUnpublished(
    env, now, `s.app_id = (SELECT app_id FROM submissions WHERE id = ?) AND ${AUDITED}`, [id, auditId],
  ),
  // Before the change of the app, because it reads the old revision.
  env.DB.prepare(
    `UPDATE release_artifacts SET status = 'superseded', superseded_at = ?
     WHERE status = 'active' AND submission_revision_id = (
       SELECT a.published_revision_id FROM apps AS a JOIN submissions AS s ON s.app_id = a.id WHERE s.id = ?)
       AND ${AUDITED}`,
  ).bind(now, id, auditId),
  // An update keeps the owner, whoever submitted it.
  env.DB.prepare(
    `INSERT INTO apps (id, owner_github_id, owner_github_login, manifest_json, category, label, tagline,
       description, icon_sha256, icon_ext, status, published_revision_id, created_at, updated_at)
     SELECT s.app_id, s.submitter_github_id, s.submitter_github_login, r.manifest_json,
       r.manifest_json ->> '$.category', r.manifest_json ->> '$.label', r.manifest_json ->> '$.tagline',
       r.manifest_json ->> '$.description', r.icon_sha256, r.icon_ext, 'published', r.id, ?, ?
     FROM submissions AS s JOIN submission_revisions AS r ON r.submission_id = s.id
     WHERE s.id = ? AND r.revision_number = ? AND ${AUDITED}
     ON CONFLICT (id) DO UPDATE SET manifest_json = excluded.manifest_json, category = excluded.category,
       label = excluded.label, tagline = excluded.tagline, description = excluded.description,
       icon_sha256 = excluded.icon_sha256, icon_ext = excluded.icon_ext, status = excluded.status,
       published_revision_id = excluded.published_revision_id, updated_at = excluded.updated_at,
       delist_reason = NULL`,
  ).bind(now, now, id, revision, auditId),
  bumpCatalog(env, now, auditId),
];

/** The changes that reject a submission. */
export const closeApp = (
  env: Cloudflare.Env,
  now: string,
  { id, reviewer, reason }: { id: string; reviewer: number | null; reason: string },
  auditId: string,
): D1PreparedStatement[] => [
  env.DB.prepare(
    `UPDATE submissions SET status = 'rejected', reviewed_by_github_id = ?, reviewed_at = ?,
       review_note = ?, updated_at = ? WHERE id = ? AND ${AUDITED}`,
  ).bind(reviewer, now, reason, now, id, auditId),
  supersedeUnpublished(env, now, `s.id = ? AND ${AUDITED}`, [id, auditId]),
];

/** More of an audit entry about the submission `s` that is published. */
export const PUBLISHED_APP = `'app_id', s.app_id, 'submitter_github_id', CAST(s.submitter_github_id AS TEXT),
  'submitter_github_login', s.submitter_github_login,
  'rejected_submissions', ${pendingIds("p.app_id = s.app_id AND p.id <> s.id")}`;

/**
 * POST /api/v1/admin/submissions/{id}/approve: publishes the exact revision the admin saw. If
 * its current security scan failed, that needs a reason for the exception. With one, it also
 * makes the exception for a revision that is already published, and publishes one that the
 * automated review rejected.
 */
export async function approveSubmission(
  request: Request,
  env: Cloudflare.Env,
  admin: User,
  id: string,
): Promise<Response> {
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
    `${selectSubmissions(`, ${BLOCKED} AS blocked, ${NOT_OWNER} AS not_owner, ${needsWaiver(APPS, env)} AS needs_waiver`)} WHERE s.id = ?`,
  ).bind(configured, id);
  const { done, row } = await audited(
    env, admin, now,
    {
      action: "approve",
      targetType: "submission",
      targetId: id,
      details: { revision, note, security_waiver_reason: waiver },
      storedDetails: `json_object(${PUBLISHED_APP}, ${scanDetails(APPS, env)})`,
      when: `FROM submissions AS s WHERE s.id = ? AND (s.status = 'pending' OR (? AND ${canReopen(APPS, env)})) AND s.latest_revision = ?
        AND NOT ${BLOCKED} AND NOT ${NOT_OWNER} AND (? OR NOT ${needsWaiver(APPS, env)})`,
      values: [id, waiver === undefined ? 0 : 1, revision, configured, waiver === undefined ? 0 : 1],
    },
    (auditId) => [
      ...(waiver === undefined ? [] : [insertWaiver(env, APPS, now, id, waiver, auditId)]),
      ...publishApp(env, now, { id, revision, reviewer: admin.id, note: note ?? null }, auditId),
    ],
    select,
  );
  const waived = !done && waiver !== undefined && (await waivePublished(env, APPS, admin, now, { id, revision, reason: waiver }));
  return (done || waived) && row
    ? submissionResponse(request, row, admin)
    : (waiverRequired(row, revision) ?? decisionRefusal(row as Decided | undefined, revision, APPS));
}

/** POST /api/v1/admin/submissions/{id}/reject */
export async function rejectSubmission(
  request: Request,
  env: Cloudflare.Env,
  admin: User,
  id: string,
): Promise<Response> {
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
      targetType: "submission",
      targetId: id,
      details: { revision, reason },
      storedDetails: `json_object('app_id', s.app_id, 'submitter_github_id', CAST(s.submitter_github_id AS TEXT),
        'submitter_github_login', s.submitter_github_login)`,
      when: "FROM submissions AS s WHERE s.id = ? AND s.status = 'pending' AND s.latest_revision = ?",
      values: [id, revision],
    },
    (auditId) => closeApp(env, now, { id, reviewer: admin.id, reason }, auditId),
    env.DB.prepare(`${SELECT_DECIDED} WHERE s.id = ?`).bind("[]", id),
  );
  return done && row ? submissionResponse(request, row, admin) : decisionRefusal(row as Decided | undefined, revision, APPS);
}

/**
 * POST /api/v1/admin/apps/{id}/delist: the name stays with the owner. A pending
 * submission is rejected, because an admin who opened it before the delisting
 * could approve it without seeing the warning. The manifests of all its releases are
 * deleted from the artifact storage, except those that another published app has.
 */
export async function delistApp(
  request: Request,
  env: Cloudflare.Env,
  admin: User,
  id: string,
): Promise<Response> {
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
      targetType: "app",
      targetId: id,
      details: { reason },
      storedDetails: `json_object('rejected_submissions', ${pendingIds("p.app_id = apps.id")})`,
      when: "FROM apps WHERE id = ? AND status = 'published'",
      values: [id],
    },
    (auditId) => [
      env.DB.prepare(
        `UPDATE apps SET status = 'delisted', delist_reason = ?, updated_at = ? WHERE id = ? AND ${AUDITED}`,
      ).bind(reason, now, id, auditId),
      env.DB.prepare(
        `UPDATE submissions SET status = 'rejected', reviewed_by_github_id = ?, reviewed_at = ?,
           review_note = 'The app was delisted.', updated_at = ?
         WHERE app_id = ? AND status = 'pending' AND ${AUDITED}`,
      ).bind(admin.id, now, now, id, auditId),
      env.DB.prepare(
        `UPDATE release_artifacts SET status = 'delisted', delisted_at = ?
         WHERE status <> 'delisted' AND submission_revision_id IN (
           SELECT r.id FROM submission_revisions AS r JOIN submissions AS s ON s.id = r.submission_id
           WHERE s.app_id = ?) AND ${AUDITED}`,
      ).bind(now, id, auditId),
      bumpCatalog(env, now, auditId),
    ],
    env.DB.prepare("SELECT id FROM apps WHERE id = ?").bind(id),
  );
  if (done) {
    try {
      await deleteDelistedManifests(env, id);
    } catch (error) {
      // The app is delisted all the same. The cron trigger tries again.
      console.error("the manifests of a delisted app could not be deleted", error);
    }
    return new Response(null, { status: 204 });
  }
  return row ? errorResponse(409, "not_published", "the app is already delisted") : notFound();
}

/** POST /api/v1/admin/apps/{id}/transfer-owner. Not in catalog.json, so its version stays. */
export async function transferApp(
  request: Request,
  env: Cloudflare.Env,
  admin: User,
  id: string,
): Promise<Response> {
  const fields = await Fields.read(request, ["github_user_id", "github_login"]);
  if (fields instanceof Response) return fields;
  const owner = await namedUser(env, fields);
  if (owner instanceof Response) return owner;

  const now = new Date().toISOString();
  const { done, row } = await audited(
    env, admin, now,
    {
      action: "transfer_owner",
      targetType: "app",
      targetId: id,
      details: { to_github_id: String(owner.id), to_github_login: owner.login },
      storedDetails: `json_object('from_github_id', CAST(a.owner_github_id AS TEXT),
        'from_github_login', a.owner_github_login,
        'rejected_submissions', ${pendingIds("p.app_id = a.id AND p.submitter_github_id = a.owner_github_id")})`,
      when: `FROM apps AS a WHERE a.id = ? AND a.owner_github_id <> ?
        AND NOT EXISTS (SELECT 1 FROM blocked_publishers WHERE github_user_id = ?)`,
      values: [id, owner.id, owner.id],
    },
    (auditId) => [
      // Before the change of the owner, because it reads the old one.
      env.DB.prepare(
        `UPDATE submissions SET status = 'rejected', reviewed_by_github_id = ?, reviewed_at = ?,
           review_note = 'The app was transferred to another owner.', updated_at = ?
         WHERE app_id = ? AND status = 'pending'
           AND submitter_github_id = (SELECT owner_github_id FROM apps WHERE id = ?) AND ${AUDITED}`,
      ).bind(admin.id, now, now, id, id, auditId),
      supersedeUnpublished(env, now, `s.app_id = ? AND ${AUDITED}`, [id, auditId]),
      env.DB.prepare(
        `UPDATE apps SET owner_github_id = ?, owner_github_login = ? WHERE id = ? AND ${AUDITED}`,
      ).bind(owner.id, owner.login, id, auditId),
    ],
    env.DB.prepare("SELECT owner_github_id FROM apps WHERE id = ?").bind(id),
  );
  if (done) return new Response(null, { status: 204 });
  if (!row) return notFound();
  return (row as { owner_github_id: number }).owner_github_id === owner.id
    ? errorResponse(409, "already_owner", "the app already belongs to this user")
    : errorResponse(409, "blocked", "this user is blocked");
}
