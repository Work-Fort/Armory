// SPDX-License-Identifier: Apache-2.0
// Security scans in the moderation: what they say about a submission, and the exceptions that
// admins make for a scan that failed.
import { create } from "@bufbuild/protobuf";
import { ApproveSubmissionRequestSchema, CatalogSecurityScanSchema, type ApproveSubmissionRequest } from "@workfort/proto";
import { AUDITED, audited } from "./audit";
import { Fields, REASON } from "./body";
import { entryDigest } from "./entry-digest";
import { errorResponse, notFound } from "./responses";
import type { Warning } from "./review";
import { secretProblem } from "./secrets";
import { currentScan, isUpToDate, readScan, scanColumn, trustedVersions, waiverOf, type ScanRow } from "./security-records";
import type { User } from "./session";
import { latestRevision, type Decided, type Kind } from "./submission-rules";
import { catalogApp, JSON_TYPE, messageJson } from "./wire";
import { catalogWorkflow } from "./workflow-catalog";

/** For the reason of an exception, which the public sees. */
const WAIVER = { max: 500, multiline: true, check: secretProblem };

/** The body of an approval, of an app or of a workflow, or the response that refuses it. */
export async function readApproval(request: Request): Promise<ApproveSubmissionRequest | Response> {
  const fields = await Fields.read(request, ["revision", "note", "security_waiver_reason"]);
  if (fields instanceof Response) return fields;
  const revision = fields.positiveInteger("revision");
  const note = fields.optionalText("note", REASON);
  const securityWaiverReason = fields.optionalText("security_waiver_reason", WAIVER);
  return fields.refusal() ?? create(ApproveSubmissionRequestSchema, {
    revision, ...(note !== undefined && { note }), ...(securityWaiverReason !== undefined && { securityWaiverReason }),
  });
}

/** The current scan of the latest revision of a submission `s`. */
const currentOf = (kind: Kind, env: Cloudflare.Env) => currentScan(latestRevision(kind), trustedVersions(env));

/** Whether the latest revision of a submission `s` can only be published with an exception, as SQL. */
const needsWaiver = (kind: Kind, env: Cloudflare.Env) => `EXISTS (
  SELECT 1 FROM security_scan_records AS v
  WHERE v.id = ${currentOf(kind, env)} AND v.status = 'failed' AND ${waiverOf("v")} IS NULL)`;

/**
 * Whether an exception can still publish a submission `s` that the automated review rejected for
 * its scan, as SQL. Not if there is a newer one, or if another was published since: then the old
 * version would come back, or a fix be rejected.
 */
const canReopen = (kind: Kind, env: Cloudflare.Env) => `(
  s.status = 'rejected' AND s.reviewed_by_github_id IS NULL AND ${needsWaiver(kind, env)}
  AND NOT EXISTS (SELECT 1 FROM ${kind.submissions} AS o WHERE o.${kind.key} = s.${kind.key} AND o.id <> s.id
    AND (o.status = 'pending' OR (o.status = 'approved' AND (o.created_at > s.created_at OR o.reviewed_at >= s.reviewed_at)))))`;

/** The entry_digest of a revision as it is now, or "" if there is no such revision. */
async function digestOf(env: Cloudflare.Env, { noun, revisions }: Kind, id: string, revision: number): Promise<string> {
  const manifest_json = await env.DB.prepare(
    `SELECT manifest_json FROM ${revisions} WHERE submission_id = ? AND revision_number = ?`,
  ).bind(id, revision).first<string>("manifest_json");
  if (manifest_json === null) return "";
  const row = { manifest_json, icon_sha256: null, icon_ext: null };
  return noun === "app" ? entryDigest(catalogApp(row, "")) : (await catalogWorkflow(row, "")).entryDigest;
}

/**
 * What an approval by an admin demands of the current scan of a submission `s`, to be checked in
 * the transaction that publishes. Without a scan that finished, has bound evidence, is up to
 * date and is about exactly this entry, nothing is published. One that failed also needs an exception.
 */
export async function scanGate(
  env: Cloudflare.Env,
  kind: Kind,
  now: Date,
  { id, revision, waiver }: { id: string; revision: number; waiver: string | undefined },
) {
  // The digest is Armory's own text, so it can be a part of the statement. A revision never changes.
  const needsScan = `NOT EXISTS (
    SELECT 1 FROM security_scan_records AS v
    WHERE v.id = ${currentOf(kind, env)} AND v.entry_digest = '${await digestOf(env, kind, id, revision)}'
      AND ${isUpToDate("v", env, now)}
      AND (v.status = 'failed' OR (v.status IN ('passed', 'advisories') AND v.blocking_json = '[]')))`;
  const isOpen = waiver === undefined
    ? `s.status = 'pending' AND NOT ${needsWaiver(kind, env)}`
    : `(s.status = 'pending' OR ${canReopen(kind, env)})`;
  return {
    /** Whether the submission can be published, as SQL. */
    when: `(${isOpen} AND NOT (${needsScan}))`,
    /** For `refusal`. */
    columns: `, ${needsScan} AS needs_scan, ${needsWaiver(kind, env)} AS needs_waiver, ${canReopen(kind, env)} AS can_reopen`,
    /** The answer to an approval that only the scan stopped. */
    refusal(row: unknown): Response | undefined {
      const decided = row as GateRow | undefined;
      const isDecidable = decided?.status === "pending" || (waiver !== undefined && decided?.can_reopen);
      if (!decided || !isDecidable || decided.revision !== revision || decided.blocked || decided.not_owner || decided.version_taken) {
        return undefined;
      }
      if (decided.needs_scan) {
        return errorResponse(409, "security_scan_required", "the revision needs a finished and current security scan");
      }
      return decided.needs_waiver && waiver === undefined
        ? errorResponse(409, "security_waiver_required", "a security finding needs an exception reason")
        : undefined;
    },
  };
}

interface GateRow extends Decided {
  version_taken?: number;
  needs_scan: number;
  needs_waiver: number;
  can_reopen: number;
}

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
