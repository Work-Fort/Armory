// SPDX-License-Identifier: Apache-2.0
// The rules that submissions of apps and of workflows share. The limits count each kind on its own.
import { textProblem } from "./manifest";
import { errorResponse, notFound, type ProblemErrorInit } from "./responses";
import { bootstrapAdmins, type User } from "./session";

const NOTE_MAX = 1000;
const PENDING_MAX = 5;
const DAILY_MAX = 10;
export const REVISIONS_MAX = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

/** What is submitted, and its tables. */
export interface Kind {
  noun: "app" | "workflow";
  submissions: string;
  /** Their revisions. */
  revisions: string;
  /** What the audit log calls a submission. */
  target: "submission" | "workflow_submission";
  /** The published ones. */
  entries: string;
  /** The column of the submissions with the ID of the entry. */
  key: string;
}

export const APPS: Kind = { noun: "app", submissions: "submissions", revisions: "submission_revisions", target: "submission", entries: "apps", key: "app_id" };
export const WORKFLOWS: Kind = {
  noun: "workflow", submissions: "workflow_submissions", revisions: "workflow_submission_revisions", target: "workflow_submission",
  entries: "workflows", key: "workflow_id",
};

/** The ID of the latest revision of a submission `s`, as SQL. */
export const latestRevision = ({ revisions }: Kind) =>
  `(SELECT lr.id FROM ${revisions} AS lr WHERE lr.submission_id = s.id AND lr.revision_number = s.latest_revision)`;

export const notPending = () => errorResponse(409, "not_pending", "the submission is no longer pending");
export const notOwner = ({ noun }: Kind) => errorResponse(403, "not_owner", `this ${noun} belongs to another publisher`);
export const staleRevision = (latest: number) =>
  errorResponse(409, "stale_revision", `the latest revision is ${String(latest)}`);
export const tooManyRevisions = () =>
  errorResponse(429, "too_many_revisions", `a submission can have at most ${String(REVISIONS_MAX)} revisions`);

/** The note and the expected revision of a submission's body. Use them only if there are no errors. */
export function readExtras(input: Record<string, unknown>, errors: ProblemErrorInit[]) {
  const { note, expected_revision: expected } = input;
  const noteProblem = note === undefined ? undefined : textProblem(note, { max: NOTE_MAX, multiline: true });
  if (noteProblem !== undefined) errors.push({ location: "body.note", message: noteProblem });
  if (expected !== undefined && !(Number.isSafeInteger(expected) && (expected as number) > 0)) {
    errors.push({ location: "body.expected_revision", message: "must be a positive integer" });
  }
  return {
    note: (note as string | undefined) ?? null,
    expectedRevision: (expected as number | undefined) ?? null,
  };
}

/**
 * One row with everything that can refuse a new submission. ?1 is the entry, ?2
 * the submitter, ?3 whether they are an admin, ?4 the configured admins as JSON
 * and ?5 the time a day ago.
 *
 * An entry that exists may have only one pending submission, or approving an older
 * one after a newer one would bring the old version back. One from somebody who
 * can no longer submit it doesn't count, because it can't be approved: such
 * as when they are blocked, or no longer an admin.
 */
export const checksOf = ({ submissions, entries, key }: Kind) => `
  SELECT
    NOT ?3 AND EXISTS (SELECT 1 FROM ${entries} WHERE id = ?1 AND owner_github_id <> ?2) AS not_owner,
    (SELECT id FROM ${submissions}
      WHERE ${key} = ?1 AND submitter_github_id = ?2 AND status = 'pending') AS own_pending,
    EXISTS (SELECT 1 FROM ${submissions} AS s JOIN ${entries} AS a ON a.id = s.${key}
      WHERE s.${key} = ?1 AND s.status = 'pending'
        AND s.submitter_github_id NOT IN (SELECT github_user_id FROM blocked_publishers)
        AND (s.submitter_github_id = a.owner_github_id
        OR s.submitter_github_id IN (SELECT github_user_id FROM admins)
        OR s.submitter_github_id IN (SELECT value FROM json_each(?4)))) AS other_pending,
    (SELECT count(*) FROM ${submissions}
      WHERE submitter_github_id = ?2 AND status = 'pending') AS pending,
    (SELECT count(*) FROM ${submissions}
      WHERE submitter_github_id = ?2 AND created_at >= ?5) AS recent`;

/** The values of `checksOf`, in their order. */
export const checkValues = (env: Cloudflare.Env, user: User, id: string, now: Date) => [
  id,
  user.id,
  user.isAdmin ? 1 : 0,
  JSON.stringify(bootstrapAdmins(env)),
  new Date(now.getTime() - DAY_MS).toISOString(),
];

/** A condition for the row of `checksOf`. */
export const ALLOWED = `NOT not_owner AND own_pending IS NULL AND NOT other_pending
  AND pending < ${String(PENDING_MAX)} AND recent < ${String(DAILY_MAX)}`;

export interface Checks {
  not_owner: number;
  own_pending: string | null;
  other_pending: number;
  pending: number;
  recent: number;
}

export function refusal(checks: Checks, kind: Kind): Response {
  if (checks.not_owner) return notOwner(kind);
  if (checks.own_pending !== null) {
    return errorResponse(
      409, "pending_exists", `submission ${checks.own_pending} for this ${kind.noun} is still pending: edit that one`,
    );
  }
  if (checks.other_pending) {
    return errorResponse(409, "pending_exists", `another submission for this ${kind.noun} is still pending`);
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

/** For the submissions `s` of any kind. */
export const BLOCKED = "s.submitter_github_id IN (SELECT github_user_id FROM blocked_publishers)";
/** Its parameter is the configured admins as JSON. */
export const notOwnerOf = ({ entries, key }: Kind) => `(EXISTS (
    SELECT 1 FROM ${entries} AS e WHERE e.id = s.${key} AND e.owner_github_id <> s.submitter_github_id)
  AND s.submitter_github_id NOT IN (SELECT github_user_id FROM admins)
  AND s.submitter_github_id NOT IN (SELECT value FROM json_each(?)))`;

/** The IDs of the pending submissions `p` that a condition finds, as SQL for a JSON list. */
export const pendingIdsOf = ({ submissions }: Kind, condition: string) =>
  `json((SELECT json_group_array(p.id) FROM ${submissions} AS p WHERE p.status = 'pending' AND ${condition}))`;

export interface Decided {
  status: string;
  revision: number;
  blocked: number;
  not_owner: number;
}

/** Why a decision about a revision was refused. */
export function decisionRefusal(row: Decided | undefined, revision: number, { noun }: Kind): Response {
  if (!row) return notFound();
  if (row.status !== "pending") return notPending();
  if (row.revision !== revision) return staleRevision(row.revision);
  if (row.blocked) return errorResponse(409, "blocked", "the submitter is blocked");
  return errorResponse(409, "not_owner", `this ${noun} belongs to another publisher`);
}
