// SPDX-License-Identifier: Apache-2.0
// Publishers' own submissions. Nothing here changes a published app: only the
// approval of a revision does.
import {
  CatalogAppSchema,
  ListMySubmissionsResponseSchema,
  SubmissionResponseSchema,
  toWireJsonString,
} from "@workfort/proto";
import { readJson } from "./body";
import { textProblem, validateManifest } from "./manifest";
import { supersedeUnpublished } from "./release-artifacts";
import { errorResponse, manifestErrors, notFound, type ProblemErrorInit } from "./responses";
import { bootstrapAdmins, requirePublisher, type User } from "./session";
import { readSummaries, summariesOf } from "./verification-records";
import { mayRead, RESULTS_OWNER } from "./verification-reads";
import { catalogApp, JSON_TYPE, messageJson, readPaging, type AppRow } from "./wire";

const NOTE_MAX = 1000;
const PENDING_MAX = 5;
const DAILY_MAX = 10;
const REVISIONS_MAX = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface SubmissionRow extends AppRow {
  id: string;
  status: string;
  revision: number;
  note: string | null;
  review_note: string | null;
  created_at: string;
  updated_at: string;
  submitter_github_id: number;
  submitter_github_login: string;
  /** Who may read the results besides the admins. */
  results_owner: number;
  /** The latest results of the revision, for `readSummaries`. */
  summaries: string;
}

/** Selects submissions, as `s`, with their latest revision, as `r`. */
export const selectSubmissions = (columns = "", joins = "") => `
  SELECT s.id, s.status, s.latest_revision AS revision, s.review_note, s.created_at, s.updated_at,
    s.submitter_github_id, s.submitter_github_login, r.manifest_json, r.icon_sha256, r.icon_ext, r.note,
    ${RESULTS_OWNER} AS results_owner, ${summariesOf("r.id")} AS summaries${columns}
  FROM submissions AS s
  JOIN submission_revisions AS r ON r.submission_id = s.id AND r.revision_number = s.latest_revision
  ${joins}`;

const SELECT_SUBMISSIONS = selectSubmissions();

const selectOwn = (env: Cloudflare.Env, id: string, user: User) =>
  env.DB.prepare(`${SELECT_SUBMISSIONS} WHERE s.id = ? AND s.submitter_github_id = ?`).bind(id, user.id);

/** A submission as `reader` may see it: its verifications are left out for others than their owner and admins. */
export const submission = (row: SubmissionRow, origin: string, reader: User) => ({
  id: row.id,
  status: row.status,
  revision: row.revision,
  app: catalogApp(row, origin),
  note: row.note ?? undefined,
  reviewNote: row.review_note ?? undefined,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  submitterGithubId: BigInt(row.submitter_github_id),
  submitterGithubLogin: row.submitter_github_login,
  iconSha256: row.icon_sha256 ?? undefined,
  verifications: mayRead(reader, row.results_owner) ? readSummaries(row.summaries) : [],
});

export function submissionResponse(request: Request, row: unknown, reader: User, status = 200): Response {
  const body = messageJson(SubmissionResponseSchema, {
    submission: submission(row as SubmissionRow, new URL(request.url).origin, reader),
  });
  return new Response(body, { status, headers: { "Content-Type": JSON_TYPE } });
}

export const notPending = () => errorResponse(409, "not_pending", "the submission is no longer pending");
const notOwner = () => errorResponse(403, "not_owner", "this app belongs to another publisher");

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

  const note = input.note;
  const noteProblem = note === undefined ? undefined : textProblem(note, { max: NOTE_MAX, multiline: true });
  if (noteProblem !== undefined) errors.push({ location: "body.note", message: noteProblem });

  const expected = input.expected_revision;
  if (expected !== undefined && !(Number.isSafeInteger(expected) && (expected as number) > 0)) {
    errors.push({ location: "body.expected_revision", message: "must be a positive integer" });
  }

  const sha256 = input.icon_sha256;
  let iconExt: string | null = null;
  if (sha256 !== undefined) {
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
      errors.push({ location: "body.icon_sha256", message: "must be 64 lowercase hex characters" });
    } else if (manifest.ok) {
      iconExt = await env.DB.prepare(
        `SELECT ext FROM icons WHERE sha256 = ?1 AND (EXISTS (
           SELECT 1 FROM icon_uploads WHERE sha256 = ?1 AND github_user_id = ?2) OR EXISTS (
           SELECT 1 FROM apps WHERE id = ?3 AND icon_sha256 = ?1 AND (owner_github_id = ?2 OR ?4)))`,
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
    note: (note as string | undefined) ?? null,
    expectedRevision: (expected as number | undefined) ?? null,
  };
}

/**
 * One row with everything that can refuse a new submission. ?1 is the app, ?2
 * the submitter, ?3 whether they are an admin, ?4 the configured admins as JSON
 * and ?5 the time a day ago.
 *
 * An app that exists may have only one pending submission, or approving an older
 * one after a newer one would bring the old version back. One from somebody who
 * can no longer submit the app doesn't count, because it can't be approved: such
 * as when they are blocked, or no longer an admin.
 */
const CHECKS = `
  SELECT
    NOT ?3 AND EXISTS (SELECT 1 FROM apps WHERE id = ?1 AND owner_github_id <> ?2) AS not_owner,
    (SELECT id FROM submissions
      WHERE app_id = ?1 AND submitter_github_id = ?2 AND status = 'pending') AS own_pending,
    EXISTS (SELECT 1 FROM submissions AS s JOIN apps AS a ON a.id = s.app_id
      WHERE s.app_id = ?1 AND s.status = 'pending'
        AND s.submitter_github_id NOT IN (SELECT github_user_id FROM blocked_publishers)
        AND (s.submitter_github_id = a.owner_github_id
        OR s.submitter_github_id IN (SELECT github_user_id FROM admins)
        OR s.submitter_github_id IN (SELECT value FROM json_each(?4)))) AS app_pending,
    (SELECT count(*) FROM submissions
      WHERE submitter_github_id = ?2 AND status = 'pending') AS pending,
    (SELECT count(*) FROM submissions
      WHERE submitter_github_id = ?2 AND created_at >= ?5) AS recent`;

interface Checks {
  not_owner: number;
  own_pending: string | null;
  app_pending: number;
  pending: number;
  recent: number;
}

function refusal(checks: Checks): Response {
  if (checks.not_owner) return notOwner();
  if (checks.own_pending !== null) {
    return errorResponse(
      409, "pending_exists", `submission ${checks.own_pending} for this app is still pending: edit that one`,
    );
  }
  if (checks.app_pending) {
    return errorResponse(409, "pending_exists", "another submission for this app is still pending");
  }
  if (checks.pending >= PENDING_MAX) {
    return errorResponse(
      429, "too_many_pending", `you can have at most ${String(PENDING_MAX)} pending submissions`,
    );
  }
  return errorResponse(
    429, "daily_limit", `you can create at most ${String(DAILY_MAX)} submissions in 24 hours`,
  );
}

/** POST /api/v1/submissions */
export async function createSubmission(request: Request, env: Cloudflare.Env): Promise<Response> {
  const user = await requirePublisher(request, env);
  if (user instanceof Response) return user;
  const draft = await readDraft(request, env, user);
  if (draft instanceof Response) return draft;

  const id = `sub_${crypto.randomUUID()}`;
  const now = new Date();
  const checked = [
    draft.appId,
    user.id,
    user.isAdmin ? 1 : 0,
    JSON.stringify(bootstrapAdmins(env)),
    new Date(now.getTime() - DAY_MS).toISOString(),
  ];
  // One batch is one transaction. The insert applies the checks itself, and the
  // first statement reads the same ones to tell why it refused.
  const [checks, inserted, , created] = await env.DB.batch([
    env.DB.prepare(CHECKS).bind(...checked),
    env.DB.prepare(
      `INSERT INTO submissions (id, app_id, submitter_github_id, submitter_github_login, status,
         latest_revision, created_at, updated_at)
       SELECT ?6, ?1, ?2, ?7, 'pending', 1, ?8, ?8 FROM (${CHECKS})
       WHERE NOT not_owner AND own_pending IS NULL AND NOT app_pending
         AND pending < ${String(PENDING_MAX)} AND recent < ${String(DAILY_MAX)}`,
    ).bind(...checked, id, user.login, now.toISOString()),
    insertRevision(env, draft, now, "s.id = ?", [id], "1"),
    selectOwn(env, id, user),
  ]);
  if (inserted?.meta.changes !== 1) return refusal(checks?.results[0] as Checks);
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
  const user = await requirePublisher(request, env);
  if (user instanceof Response) return user;
  const appId = await env.DB.prepare(
    "SELECT app_id FROM submissions WHERE id = ? AND submitter_github_id = ?",
  )
    .bind(id, user.id)
    .first<string>("app_id");
  if (appId === null) return notFound();
  const draft = await readDraft(request, env, user, appId);
  if (draft instanceof Response) return draft;

  const now = new Date();
  const editable = `s.id = ? AND s.submitter_github_id = ? AND s.status = 'pending'
    AND s.latest_revision < ${String(REVISIONS_MAX)}
    AND s.latest_revision = coalesce(?, s.latest_revision)
    AND (? OR NOT EXISTS (
      SELECT 1 FROM apps WHERE apps.id = s.app_id AND apps.owner_github_id <> s.submitter_github_id))`;
  const values = [id, user.id, draft.expectedRevision, user.isAdmin ? 1 : 0];
  const [, updated, , current] = await env.DB.batch([
    insertRevision(env, draft, now, editable, values, "s.latest_revision + 1"),
    env.DB.prepare(
      `UPDATE submissions AS s SET latest_revision = latest_revision + 1, updated_at = ? WHERE ${editable}`,
    ).bind(now.toISOString(), ...values),
    supersedeUnpublished(env, now.toISOString(), "s.id = ? AND s.submitter_github_id = ?", [id, user.id]),
    selectOwn(env, id, user),
  ]);
  const row = current?.results[0] as SubmissionRow | undefined;
  if (!row) return notFound();
  if (updated?.meta.changes === 1) return submissionResponse(request, row, user);
  if (row.status !== "pending") return notPending();
  if (draft.expectedRevision !== null && draft.expectedRevision !== row.revision) {
    return errorResponse(409, "stale_revision", `the latest revision is ${String(row.revision)}`);
  }
  if (row.revision >= REVISIONS_MAX) {
    return errorResponse(
      429, "too_many_revisions", `a submission can have at most ${String(REVISIONS_MAX)} revisions`,
    );
  }
  return notOwner();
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
       WHERE id = ? AND submitter_github_id = ? AND status = 'pending'`,
    ).bind(now, id, user.id),
    supersedeUnpublished(env, now, "s.id = ? AND s.submitter_github_id = ?", [id, user.id]),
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
  const row = await env.DB.prepare(`${SELECT_SUBMISSIONS} WHERE s.id = ?`).bind(id).first<SubmissionRow>();
  return row && (row.submitter_github_id === user.id || mayRead(user, row.results_owner))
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
    env.DB.prepare("SELECT count(*) AS total FROM submissions WHERE submitter_github_id = ?").bind(user.id),
    env.DB.prepare(
      // The page is chosen first, so that only its rows have their results read.
      `${SELECT_SUBMISSIONS} WHERE s.id IN (
         SELECT id FROM submissions WHERE submitter_github_id = ? ORDER BY created_at DESC, id LIMIT ? OFFSET ?)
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
