// SPDX-License-Identifier: Apache-2.0
// Security scans in the moderation: what they say about a submission, and the exceptions that
// admins make for a scan that failed.
import { CatalogSecurityScanSchema } from "@workfort/proto";
import { AUDITED, audited } from "./audit";
import { errorResponse, notFound } from "./responses";
import type { Warning } from "./review";
import { secretProblem } from "./secrets";
import { currentScan, readScan, scanColumn, trustedVersions, waiverOf, type ScanRow } from "./security-records";
import type { User } from "./session";
import { latestRevision, type Decided, type Kind } from "./submission-rules";
import { JSON_TYPE, messageJson } from "./wire";

/** For the reason of an exception, which the public sees. */
export const WAIVER = { max: 500, multiline: true, check: secretProblem };

/** The current scan of the latest revision of a submission `s`. */
const currentOf = (kind: Kind, env: Cloudflare.Env) => currentScan(latestRevision(kind), trustedVersions(env));

/** Whether the latest revision of a submission `s` can only be published with an exception, as SQL. */
export const needsWaiver = (kind: Kind, env: Cloudflare.Env) => `EXISTS (
  SELECT 1 FROM security_scan_records AS v
  WHERE v.id = ${currentOf(kind, env)} AND v.status = 'failed' AND ${waiverOf("v")} IS NULL)`;

/**
 * Whether an exception can still publish a submission `s` that the automated review rejected for
 * its scan, as SQL. Not if there is a newer one, or if another was published since: then the old
 * version would come back, or a fix be rejected.
 */
export const canReopen = (kind: Kind, env: Cloudflare.Env) => `(
  s.status = 'rejected' AND s.reviewed_by_github_id IS NULL AND ${needsWaiver(kind, env)}
  AND NOT EXISTS (SELECT 1 FROM ${kind.submissions} AS o WHERE o.${kind.key} = s.${kind.key} AND o.id <> s.id
    AND (o.status = 'pending' OR (o.status = 'approved' AND (o.created_at > s.created_at OR o.reviewed_at >= s.reviewed_at)))))`;

/** For the audit entry: what was known about the revision when it was decided. */
export const scanDetails = (kind: Kind, env: Cloudflare.Env) => `'security_scan_id', ${currentOf(kind, env)}`;

/** Makes an exception for what the current scan of a submission found. Does nothing if that didn't fail. */
export const insertWaiver = (env: Cloudflare.Env, kind: Kind, now: string, id: string, reason: string, auditId: string) =>
  env.DB.prepare(
    `INSERT INTO security_waivers (entry_digest, reason, findings_json, audit_id, created_at)
     SELECT v.entry_digest, ?, v.blocking_json, ?, ?
     FROM ${kind.submissions} AS s JOIN security_scan_records AS v ON v.id = ${currentOf(kind, env)}
     WHERE s.id = ? AND v.status = 'failed' AND ${AUDITED}`,
  ).bind(reason, auditId, now, id, auditId);

/** Makes an exception for the revision that is published now, and returns whether there was something to except. */
export async function waivePublished(
  env: Cloudflare.Env,
  kind: Kind,
  admin: User,
  now: string,
  { id, revision, reason }: { id: string; revision: number; reason: string },
): Promise<boolean> {
  const { done } = await audited(
    env, admin, now,
    {
      action: "waive_security",
      targetType: kind.target,
      targetId: id,
      details: { revision, security_waiver_reason: reason },
      storedDetails: `json_object('${kind.key}', s.${kind.key}, ${scanDetails(kind, env)})`,
      when: `FROM ${kind.submissions} AS s JOIN ${kind.entries} AS e ON e.id = s.${kind.key}
        WHERE s.id = ? AND s.status = 'approved' AND s.latest_revision = ? AND e.status = 'published'
          AND e.published_revision_id = ${latestRevision(kind)} AND ${needsWaiver(kind, env)}`,
      values: [id, revision],
    },
    (auditId) => [
      insertWaiver(env, kind, now, id, reason, auditId),
      env.DB.prepare(
        `UPDATE catalog_meta SET version = version + 1, updated_at = ? WHERE id = 1 AND ${AUDITED}`,
      ).bind(now, auditId),
    ],
    env.DB.prepare("SELECT 1"),
  );
  return done;
}

/** The refusal of an approval that only lacks the reason of the exception. */
export function waiverRequired(row: unknown, revision: number): Response | undefined {
  const decided = row as (Decided & { needs_waiver: number; version_taken?: number }) | undefined;
  return decided?.status === "pending" && decided.revision === revision && !decided.blocked && !decided.not_owner
    && !decided.version_taken && decided.needs_waiver
    ? errorResponse(409, "security_waiver_required", "a security finding needs an exception reason")
    : undefined;
}

/** What the current scan of a submission says to an admin. One without a scan has no warning. */
export function currentScanWarnings(row: ScanRow, status: string): Warning[] {
  const scan = readScan(row);
  if (status === "approved") {
    return scan?.installsPaused
      ? [{ code: "security_installs_paused", message: "A serious problem was found in this version" }]
      : [];
  }
  if (scan?.status === "failed" && !scan.waived) return [{ code: "security_scan_failed", message: "Problem found" }];
  return scan?.status === "inconclusive" ? [{ code: "security_scan_inconclusive", message: "Check did not finish" }] : [];
}

/**
 * GET /api/v1/admin/submissions/{id}/security-scan, and the same for workflow-submissions: the
 * current scan of the latest revision, as the public would see it. 404 if there is none.
 */
export async function readSubmissionScan(env: Cloudflare.Env, kind: Kind, id: string): Promise<Response> {
  const row = await env.DB.prepare(
    `SELECT ${scanColumn(latestRevision(kind), env)} AS security_scan FROM ${kind.submissions} AS s WHERE s.id = ?`,
  ).bind(id).first<ScanRow>();
  const scan = row && readScan(row);
  return scan
    ? new Response(messageJson(CatalogSecurityScanSchema, scan), { headers: { "Content-Type": JSON_TYPE } })
    : notFound();
}
