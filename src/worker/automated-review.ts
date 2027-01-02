// SPDX-License-Identifier: Apache-2.0
// Decides about a pending submission from what the coordinator handed in, without a person:
// publishes a revision whose checks are all done without a serious finding, and rejects one
// that has such a finding.
// Everything else stays pending. The decision is made again inside the transaction that
// publishes or rejects, so nothing that changes meanwhile can slip through.
import { AUTOMATED_REVIEW, audited, type AuditEntry } from "./audit";
import { closeApp, PUBLISHED_APP, publishApp } from "./moderation";
import { rejectionNote, SCAN_MAX_AGE_DAYS } from "./security-findings";
import { currentScan, newestPolicy, readScan, scanColumn, trustedVersions } from "./security-records";
import { bootstrapAdmins } from "./session";
import { APPS, BLOCKED, latestRevision, notOwnerOf, type Kind } from "./submission-rules";
import { latestStable } from "./verification-records";
import { closeWorkflow, PUBLISHED_WORKFLOW, publishWorkflow, VERSION_TAKEN } from "./workflow-moderation";

const DECISION_SOURCE = "automated_review";

/** What the review reads before it decides. */
interface Candidate {
  revision: number;
  scan_id: string | null;
  security_scan: string | null;
}

/** Each declared platform passed in the stable shell, as exactly the image that was scanned, and nothing else was found. */
const VERIFIED = `NOT EXISTS (
    SELECT 1 FROM json_each(r.manifest_json, '$.container.platforms') AS p WHERE NOT EXISTS (
      SELECT 1 FROM json_each(v.report_json, '$.platform_digests') AS d
      JOIN verification_records AS t ON t.platform_manifest_digest = d.value ->> '$.platform_manifest_digest'
      WHERE d.value ->> '$.platform' = p.value AND t.platform = p.value AND t.outcome = 'passed'
        AND t.id IN (${latestStable("r.id")})))
  AND NOT EXISTS (
    SELECT 1 FROM verification_records AS t WHERE t.id IN (${latestStable("r.id")}) AND t.outcome <> 'passed')`;

/** The submission `s` with its latest revision `r` and the scan `v`, if that is still the current one. */
const decided = (kind: Kind, env: Cloudflare.Env) => `
  FROM ${kind.submissions} AS s
  JOIN ${kind.revisions} AS r ON r.submission_id = s.id AND r.revision_number = s.latest_revision
  JOIN security_scan_records AS v ON v.id = ${currentScan("r.id", trustedVersions(env))}
  WHERE s.id = ? AND v.id = ? AND s.status = 'pending'`;

async function publish(env: Cloudflare.Env, kind: Kind, id: string, { revision, scan_id }: Candidate): Promise<void> {
  const isApp = kind === APPS;
  const now = new Date();
  const time = now.toISOString();
  const oldest = new Date(now.getTime() - SCAN_MAX_AGE_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const entry: AuditEntry = {
    action: "approve",
    targetType: kind.target,
    targetId: id,
    details: { revision, decision_source: DECISION_SOURCE },
    storedDetails: `json_object(${isApp ? PUBLISHED_APP : PUBLISHED_WORKFLOW}, 'entry_digest', v.entry_digest,
      'security_scan_id', v.id, 'security_report_digest', v.report_digest
      ${isApp ? `, 'verification_ids', json((SELECT json_group_array(l.id) FROM (${latestStable("r.id")}) AS l))` : ""})`,
    // The policy is the newest one: an older one may not know all rules. An entry that an admin
    // delisted comes back only by the decision of an admin.
    when: `${decided(kind, env)}
      AND v.status IN ('passed', 'advisories') AND v.blocking_json = '[]'
      AND v.public_json ->> '$.severity_counts.critical' = 0
      AND v.public_json ->> '$.severity_counts.high' = 0
      AND v.bindings_json <> '[]' AND v.policy_version = ? AND strftime('%s', v.scanned_at) >= strftime('%s', ?)
      AND NOT ${BLOCKED} AND NOT ${notOwnerOf(kind)}
      AND NOT EXISTS (SELECT 1 FROM ${kind.entries} AS e WHERE e.id = s.${kind.key} AND e.status = 'delisted')
      AND ${isApp ? VERIFIED : `NOT ${VERSION_TAKEN}`}`,
    values: [id, scan_id, newestPolicy(env), oldest, JSON.stringify(bootstrapAdmins(env))],
  };
  const change = { id, revision, reviewer: null, note: null };
  await audited(
    env, AUTOMATED_REVIEW, time, entry,
    (auditId) => (isApp ? publishApp : publishWorkflow)(env, time, change, auditId),
    env.DB.prepare("SELECT 1"),
  );
}

async function reject(env: Cloudflare.Env, kind: Kind, id: string, { revision, scan_id }: Candidate, reason: string): Promise<void> {
  const now = new Date().toISOString();
  await audited(
    env, AUTOMATED_REVIEW, now,
    {
      action: "reject",
      targetType: kind.target,
      targetId: id,
      details: { revision, decision_source: DECISION_SOURCE, reason },
      storedDetails: `json_object('${kind.key}', s.${kind.key}, 'submitter_github_id', CAST(s.submitter_github_id AS TEXT),
        'submitter_github_login', s.submitter_github_login, 'entry_digest', v.entry_digest,
        'security_scan_id', v.id, 'security_report_digest', v.report_digest)`,
      when: decided(kind, env),
      values: [id, scan_id],
    },
    (auditId) => (kind === APPS ? closeApp : closeWorkflow)(env, now, { id, reviewer: null, reason }, auditId),
    env.DB.prepare("SELECT 1"),
  );
}

/**
 * Call it whenever a result of the submission was stored, also for a retry: if the first try
 * ended between the record and the decision, the next one decides. Deciding twice does nothing.
 */
export async function reviewAutomatically(env: Cloudflare.Env, kind: Kind, id: string): Promise<void> {
  const revision = latestRevision(kind);
  const candidate = await env.DB.prepare(
    `SELECT s.latest_revision AS revision, ${currentScan(revision, trustedVersions(env))} AS scan_id,
       ${scanColumn(revision, env)} AS security_scan
     FROM ${kind.submissions} AS s WHERE s.id = ? AND s.status = 'pending'`,
  ).bind(id).first<Candidate>();
  const scan = candidate && readScan(candidate);
  if (!scan) return;
  const { critical = 0, high = 0 } = scan.severityCounts ?? {};
  if (scan.status === "failed" || critical > 0 || high > 0) {
    // An exception for exactly this entry and these findings is for an admin to use again.
    if (!scan.waived) await reject(env, kind, id, candidate, rejectionNote(scan.findings));
  } else if (scan.status === "passed" || scan.status === "advisories") {
    await publish(env, kind, id, candidate);
  }
}
