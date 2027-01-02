// SPDX-License-Identifier: Apache-2.0
// Publishers' own submissions. Nothing here changes a published app: only the
// approval of a revision does.
import {
  CatalogAppSchema,
  ListMySubmissionsResponseSchema,
  SubmissionResponseSchema,
  toWireJsonString,
} from "@workfort/proto";
import { accountColumn, githubOf, identityOf, readAccount } from "./accounts";
import { readJson } from "./body";
import { validateManifest } from "./manifest";
import { supersedeUnpublished } from "./release-artifacts";
import { errorResponse, manifestErrors, notFound, type ProblemErrorInit } from "./responses";
import { readScan, scanColumn, type ScanRow } from "./security-records";
import { requirePublisher, requireVerified, type User } from "./session";
import {
  ALLOWED, APPS, checksOf, checkValues, notOwner, notPending, readExtras, refusal, REVISIONS_MAX, staleRevision,
  tooManyRevisions, type Checks,
} from "./submission-rules";
import { readSummaries, summariesOf } from "./verification-records";
import { mayRead, RESULTS_OWNER } from "./verification-reads";
import { catalogApp, JSON_TYPE, messageJson, readPaging, type AppRow } from "./wire";

const CHECKS = checksOf(APPS);

export interface SubmissionRow extends AppRow, ScanRow {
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
  /** Who may read the results besides the admins. */
  results_owner: number;
  /** The latest results of the revision, for `readSummaries`. */
  summaries: string;
}

/** Selects submissions, as `s`, with their latest revision, as `r`. */
export const selectSubmissions = (env: Cloudflare.Env, columns = "", joins = "") => `
  SELECT s.id, s.status, s.latest_revision AS revision, s.review_note, s.created_at, s.updated_at,
    s.submitter_account, ${accountColumn("s.submitter_account")} AS submitter, r.manifest_json, r.icon_sha256, r.icon_ext, r.note,
    ${RESULTS_OWNER} AS results_owner, ${summariesOf("r.id")} AS summaries,
    ${scanColumn("r.id", env)} AS security_scan${columns}
  FROM submissions AS s
  JOIN submission_revisions AS r ON r.submission_id = s.id AND r.revision_number = s.latest_revision
  ${joins}`;


const selectOwn = (env: Cloudflare.Env, id: string, user: User) =>
  env.DB.prepare(`${selectSubmissions(env)} WHERE s.id = ? AND s.submitter_account = ?`).bind(id, user.id);

/** A submission as `reader` may see it: its verifications and its scan are left out for others than their owner and admins. */
export const submission = (row: SubmissionRow, origin: string, reader: User) => ({
  id: row.id,
  status: row.status,
  revision: row.revision,
  app: catalogApp(row, origin),
  note: row.note ?? undefined,
  reviewNote: row.review_note ?? undefined,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  submitterGithubId: githubOf(readAccount(row.submitter)).id,
  submitterGithubLogin: githubOf(readAccount(row.submitter)).login,
  submitterAccount: identityOf(readAccount(row.submitter)),
  iconSha256: row.icon_sha256 ?? undefined,
  verifications: mayRead(reader, row.results_owner) ? readSummaries(row.summaries) : [],
  securityScan: mayRead(reader, row.results_owner) ? readScan(row) : undefined,
});

export function submissionResponse(request: Request, row: unknown, reader: User, status = 200): Response {
  const body = messageJson(SubmissionResponseSchema, {
    submission: submission(row as SubmissionRow, new URL(request.url).origin, reader),
  });
  return new Response(body, { status, headers: { "Content-Type": JSON_TYPE } });
}

interface Draft extends AppRow {
  appId: string;
  note: string | null;
  expectedRevision: number | null;
}

/**
 * Checks the body of a new submission or, with the `edited` app's ID, of an
 * edit. Returns the response that refuses it if it is not valid.
 */
async function readDraft(
  request: Request,
  env: Cloudflare.Env,
  user: User,
  edited?: string,
): Promise<Draft | Response> {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  if (typeof body.json !== "object" || body.json === null || Array.isArray(body.json)) {
    return errorResponse(422, "invalid_submission", "the body must be a JSON object");
  }
  const input = body.json as Record<string, unknown>;
  const errors: ProblemErrorInit[] = [];

  const known = ["app", "icon_sha256", "note", ...(edited === undefined ? [] : ["expected_revision"])];
  if (Object.keys(input).some((key) => !known.includes(key))) {
    errors.push({ location: "body", message: `must have no keys other than ${known.join(", ")}` });
  }

  const manifest = validateManifest(input.app, { allowReserved: user.isAdmin });
  if (!manifest.ok) errors.push(...manifestErrors(manifest.errors));
  else if (edited !== undefined && manifest.app.id !== edited) {
    errors.push({ location: "body.app.name", message: "must stay the same: submit another app on its own" });
  }

  const extras = readExtras(input, errors);
  const sha256 = input.icon_sha256;
  let iconExt: string | null = null;
  if (sha256 !== undefined) {
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
      errors.push({ location: "body.icon_sha256", message: "must be 64 lowercase hex characters" });
    } else if (manifest.ok) {
      iconExt = await env.DB.prepare(
        `SELECT ext FROM icons WHERE sha256 = ?1 AND (EXISTS (
           SELECT 1 FROM icon_uploads WHERE sha256 = ?1 AND account_id = ?2) OR EXISTS (
           SELECT 1 FROM apps WHERE id = ?3 AND icon_sha256 = ?1 AND (owner_account = ?2 OR ?4)))`,
      )
        .bind(sha256, user.id, manifest.app.id, user.isAdmin ? 1 : 0)
        .first<string>("ext");
      if (iconExt === null) {
        errors.push({ location: "body.icon_sha256", message: "is not an icon you uploaded or the app has" });
      }
    }
  }

  if (!manifest.ok || errors.length > 0) {
    return manifest.ok
      ? errorResponse(422, "invalid_submission", "the submission is not valid", { errors })
      : errorResponse(422, "invalid_manifest", "the app manifest is not valid", { errors });
  }
  return {
    appId: manifest.app.id,
    manifest_json: toWireJsonString(CatalogAppSchema, manifest.app),
    icon_sha256: (sha256 as string | undefined) ?? null,
    icon_ext: iconExt,
    ...extras,
  };
}

/** POST /api/v1/submissions */
export async function createSubmission(request: Request, env: Cloudflare.Env): Promise<Response> {
  const user = await requireVerified(request, env);
  if (user instanceof Response) return user;
  const draft = await readDraft(request, env, user);
  if (draft instanceof Response) return draft;

  const id = `sub_${crypto.randomUUID()}`;
  const now = new Date();
  const checked = checkValues(env, user, draft.appId, now);
  // One batch is one transaction. The insert applies the checks itself, and the
  // first statement reads the same ones to tell why it refused.
  const [checks, inserted, , created] = await env.DB.batch([
    env.DB.prepare(CHECKS).bind(...checked),
    env.DB.prepare(
      `INSERT INTO submissions (id, app_id, submitter_account, status,
         latest_revision, created_at, updated_at)
       SELECT ?6, ?1, ?2, 'pending', 1, ?7, ?7 FROM (${CHECKS}) WHERE ${ALLOWED}`,
    ).bind(...checked, id, now.toISOString()),
    insertRevision(env, draft, now, "s.id = ?", [id], "1"),
    selectOwn(env, id, user),
  ]);
  if (inserted?.meta.changes !== 1) return refusal(checks?.results[0] as Checks, APPS);
  return submissionResponse(request, created?.results[0], user, 201);
}

/** Adds a revision to the submission that the condition finds, if any. */
const insertRevision = (
  env: Cloudflare.Env,
  draft: Draft,
  now: Date,
  condition: string,
  values: unknown[],
  revision: string,
) =>
  env.DB.prepare(
    `INSERT INTO submission_revisions (id, submission_id, revision_number, manifest_json, icon_sha256,
       icon_ext, note, created_at)
     SELECT ?, s.id, ${revision}, ?, ?, ?, ?, ? FROM submissions AS s WHERE ${condition}`,
  ).bind(
    `rev_${crypto.randomUUID()}`, draft.manifest_json, draft.icon_sha256, draft.icon_ext, draft.note,
    now.toISOString(), ...values,
  );

/** PUT /api/v1/submissions/{id}: adds a revision. Earlier ones are never changed. */
export async function updateSubmission(
  request: Request,
  env: Cloudflare.Env,
  id: string,
): Promise<Response> {
  const user = await requireVerified(request, env);
  if (user instanceof Response) return user;
  const appId = await env.DB.prepare(
    "SELECT app_id FROM submissions WHERE id = ? AND submitter_account = ?",
  )
    .bind(id, user.id)
    .first<string>("app_id");
  if (appId === null) return notFound();
  const draft = await readDraft(request, env, user, appId);
  if (draft instanceof Response) return draft;

  const now = new Date();
  const editable = `s.id = ? AND s.submitter_account = ? AND s.status = 'pending'
    AND s.latest_revision < ${String(REVISIONS_MAX)}
    AND s.latest_revision = coalesce(?, s.latest_revision)
    AND (? OR NOT EXISTS (
      SELECT 1 FROM apps WHERE apps.id = s.app_id AND apps.owner_account <> s.submitter_account))`;
  const values = [id, user.id, draft.expectedRevision, user.isAdmin ? 1 : 0];
  const [, updated, , current] = await env.DB.batch([
    insertRevision(env, draft, now, editable, values, "s.latest_revision + 1"),
    env.DB.prepare(
      `UPDATE submissions AS s SET latest_revision = latest_revision + 1, updated_at = ? WHERE ${editable}`,
    ).bind(now.toISOString(), ...values),
    supersedeUnpublished(env, now.toISOString(), "s.id = ? AND s.submitter_account = ?", [id, user.id]),
    selectOwn(env, id, user),
  ]);
  const row = current?.results[0] as SubmissionRow | undefined;
  if (!row) return notFound();
  if (updated?.meta.changes === 1) return submissionResponse(request, row, user);
  if (row.status !== "pending") return notPending();
  if (draft.expectedRevision !== null && draft.expectedRevision !== row.revision) return staleRevision(row.revision);
  return row.revision >= REVISIONS_MAX ? tooManyRevisions() : notOwner(APPS);
}

/** POST /api/v1/submissions/{id}/withdraw */
export async function withdrawSubmission(
  request: Request,
  env: Cloudflare.Env,
  id: string,
): Promise<Response> {
  const user = await requirePublisher(request, env);
  if (user instanceof Response) return user;
  const now = new Date().toISOString();
  const [updated, , current] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE submissions SET status = 'withdrawn', updated_at = ?
       WHERE id = ? AND submitter_account = ? AND status = 'pending'`,
    ).bind(now, id, user.id),
    supersedeUnpublished(env, now, "s.id = ? AND s.submitter_account = ?", [id, user.id]),
    selectOwn(env, id, user),
  ]);
  const row = current?.results[0];
  if (!row) return notFound();
  return updated?.meta.changes === 1 ? submissionResponse(request, row, user) : notPending();
}

/** GET /api/v1/submissions/{id}: for the submitter, the owner of its results and admins. */
export async function getSubmission(request: Request, env: Cloudflare.Env, id: string): Promise<Response> {
  const user = await requirePublisher(request, env);
  if (user instanceof Response) return user;
  const row = await env.DB.prepare(`${selectSubmissions(env)} WHERE s.id = ?`).bind(id).first<SubmissionRow>();
  return row && (row.submitter_account === user.id || mayRead(user, row.results_owner))
    ? submissionResponse(request, row, user)
    : notFound();
}

/** GET /api/v1/submissions/mine: the caller's submissions, newest first. */
export async function listMySubmissions(request: Request, env: Cloudflare.Env): Promise<Response> {
  const user = await requirePublisher(request, env);
  if (user instanceof Response) return user;
  const { origin, searchParams } = new URL(request.url);
  const { page, limit, errors } = readPaging(searchParams);
  if (errors.length > 0) {
    return errorResponse(400, "invalid_query", "the query parameters are not valid", { errors });
  }
  const [count, rows] = await env.DB.batch([
    env.DB.prepare("SELECT count(*) AS total FROM submissions WHERE submitter_account = ?").bind(user.id),
    env.DB.prepare(
      // The page is chosen first, so that only its rows have their results read.
      `${selectSubmissions(env)} WHERE s.id IN (
         SELECT id FROM submissions WHERE submitter_account = ? ORDER BY created_at DESC, id LIMIT ? OFFSET ?)
       ORDER BY s.created_at DESC, s.id`,
    ).bind(user.id, limit, (page - 1) * limit),
  ]);
  const body = messageJson(ListMySubmissionsResponseSchema, {
    items: ((rows?.results ?? []) as SubmissionRow[]).map((row) => submission(row, origin, user)),
    total: (count?.results[0] as { total: number } | undefined)?.total ?? 0,
    page,
    limit,
  });
  return new Response(body, { headers: { "Content-Type": JSON_TYPE } });
}
