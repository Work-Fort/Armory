// SPDX-License-Identifier: Apache-2.0
// POST /api/v1/security-scans: takes the security scans of submissions from the service that
// coordinated them. The checks and their order are those of
// workfort/armory/v1/security_scan.proto. The isolated job that scans never has the
// credential, and no session counts, so neither it nor a publisher can state a result.
import { IngestSecurityScanResponseSchema, SecurityScanTargetKind, type SecurityScanReport } from "@workfort/proto";
import { AUTOMATED_REVIEW } from "./audit";
import { followAdvisories } from "./advisories";
import { deliverAdvisories } from "./advisory-mail";
import { reviewAutomatically } from "./automated-review";
import { refuseBearer } from "./bearer";
import { entryDigest } from "./entry-digest";
import { canonicalBindings, UNBOUND, type EvidenceBinding } from "./evidence-bindings";
import { errorResponse, methodNotAllowed, noStore, notFound } from "./responses";
import { trustedPolicies, type Policies } from "./security-policies";
import {
  blockingJson, currentScan, pausesInstalls, precedenceOf, publicJson, statusOf, trustedVersions,
} from "./security-records";
import { readScanReport, SCAN_REPORT_TYPE, type ReadScan } from "./security-report";
import { APPS, WORKFLOWS, type Kind } from "./submission-rules";
import { readIngest, type Ingest } from "./verifications";
import { catalogApp, JSON_TYPE, messageJson } from "./wire";
import { catalogWorkflow } from "./workflow-catalog";

export const SECURITY_SCANS_PATH = "/api/v1/security-scans";

interface StoredRow {
  id: string;
  submission_id: string;
  revision: number;
  entry_digest: string;
  run_id: string;
  attempt_id: string;
  report_type: string;
  report_digest: string;
  status: string;
  scanner_version: string;
  policy_version: string;
  db_version: string;
  scanned_at: string;
  created_at: string;
  kind: Kind["noun"];
  bindings_digest: string;
}

const selectRecord = (env: Cloudflare.Env, { run_id, attempt_id }: Ingest) =>
  env.DB.prepare(
    `SELECT id, submission_id, revision, entry_digest, run_id, attempt_id, report_type, report_digest, status,
       scanner_version, policy_version, db_version, scanned_at, created_at, kind, bindings_digest
     FROM security_scan_records WHERE run_id = ? AND attempt_id = ?`,
  ).bind(run_id, attempt_id);

function recordResponse(row: StoredRow, status: 200 | 201): Response {
  const body = messageJson(IngestSecurityScanResponseSchema, {
    securityScan: {
      id: row.id,
      submissionId: row.submission_id,
      revision: row.revision,
      entryDigest: row.entry_digest,
      runId: row.run_id,
      attemptId: row.attempt_id,
      reportType: row.report_type,
      reportDigest: row.report_digest,
      status: row.status,
      scannerVersion: row.scanner_version,
      policyVersion: row.policy_version,
      dbVersion: row.db_version,
      scannedAt: row.scanned_at,
      createdAt: row.created_at,
    },
  });
  return new Response(body, { status, headers: { "Content-Type": JSON_TYPE } });
}

/** The answer if the attempt already has a record. */
const retryResponse = (row: StoredRow, ingest: Ingest): Response =>
  row.submission_id === ingest.submission_id &&
  row.revision === ingest.expected_revision &&
  row.report_type === ingest.report_type &&
  row.report_digest === ingest.report_digest &&
  row.bindings_digest === ingest.bindings.digest
    ? recordResponse(row, 200)
    : errorResponse(409, "conflicting_retry", "this attempt already has another record");

interface SubmissionState {
  noun: Kind["noun"];
  status: string;
  latest_revision: number;
  revision_id: string;
  manifest_json: string;
}

/** The submission with the ID, of either kind. The IDs of the two kinds start differently. */
const selectState = (env: Cloudflare.Env, id: string) =>
  env.DB.prepare(
    [APPS, WORKFLOWS].map(({ noun, submissions, revisions }) =>
      `SELECT '${noun}' AS noun, s.status, s.latest_revision, r.id AS revision_id, r.manifest_json
       FROM ${submissions} AS s JOIN ${revisions} AS r ON r.submission_id = s.id AND r.revision_number = s.latest_revision
       WHERE s.id = ?1`).join(" UNION ALL "),
  ).bind(id);

/** Why the submission takes no result for the revision, if so. */
function refuseState(state: SubmissionState | null | undefined, ingest: Ingest): Response | undefined {
  if (!state) return notFound();
  if (state.latest_revision !== ingest.expected_revision) {
    return errorResponse(409, "stale_revision", `the latest revision is ${String(state.latest_revision)}`);
  }
  // What is published is scanned again when more is known.
  return state.status === "pending" || state.status === "approved"
    ? undefined
    : errorResponse(409, "submission_closed", `the submission is ${state.status}`);
}

/** Whether exactly the image that the app pins was scanned, on all its platforms, or the report says for which it wasn't. */
function isImage(image: string, platforms: readonly string[], { report, needed }: ReadScan): boolean {
  const pinned = image.split("@")[1];
  const index = report.contentDigests[0]?.digest;
  const read = report.platformDigests;
  const isMissing = (platform: string) =>
    needed.every((check) =>
      report.missingCoverage.some((gap) => gap.check === check && (gap.platform === undefined || gap.platform === platform)));
  const isPinned =
    index === undefined
      ? read.length === 0 || (platforms.length === 1 && read[0]?.platformManifestDigest === pinned)
      : index === pinned;
  return (
    isPinned &&
    [...read, ...report.missingCoverage].every(({ platform }) => platform === undefined || platforms.includes(platform)) &&
    platforms.every((platform) => read.some((scanned) => scanned.platform === platform) || isMissing(platform))
  );
}

/** Whether the report is about the entry and the content of the revision. */
async function isSubject(state: SubmissionState, read: ReadScan): Promise<boolean> {
  const { report } = read;
  const row = { manifest_json: state.manifest_json, icon_sha256: null, icon_ext: null };
  if (state.noun === "app") {
    const app = catalogApp(row, "");
    return (
      report.targetKind === SecurityScanTargetKind.CONTAINER &&
      report.entryDigest === (await entryDigest(app)) &&
      isImage(app.container?.image ?? "", app.container?.platforms ?? [], read)
    );
  }
  const workflow = await catalogWorkflow(row, "");
  const wanted = [
    `bundle ${workflow.bundleDigest}`, ...workflow.previewAssets.map(({ digest }) => `preview_asset ${digest}`),
  ];
  // The report has no entry twice.
  const scanned = new Set(report.contentDigests.map(({ kind, digest }) => `${kind} ${digest}`));
  return (
    report.targetKind === SecurityScanTargetKind.WORKFLOW &&
    report.entryDigest === workflow.entryDigest &&
    scanned.size === new Set(wanted).size &&
    wanted.every((content) => scanned.has(content))
  );
}

/** What happens in the catalog if the new record `n`, whose ID is ?1, is the current one of what is published. */
function catalogChanges(env: Cloudflare.Env, kind: Kind, id: string, now: string): D1PreparedStatement[] {
  const trusted = trustedVersions(env);
  const published = `FROM security_scan_records AS n
    JOIN ${kind.entries} AS e ON e.published_revision_id = n.submission_revision_id AND e.status = 'published'
    LEFT JOIN security_scan_records AS o ON o.id = ${currentScan("n.submission_revision_id", trusted, "AND c.id <> n.id")}
    WHERE n.id = ?1 AND n.id = ${currentScan("n.submission_revision_id", trusted)}`;
  return [
    env.DB.prepare(
      `UPDATE catalog_meta SET version = version + 1, updated_at = ?2 WHERE id = 1 AND EXISTS (
         SELECT 1 ${published} AND (o.id IS NULL OR o.public_json <> n.public_json OR o.blocking_json <> n.blocking_json))`,
    ).bind(id, now),
    // For the admins, and only when it starts.
    env.DB.prepare(
      `INSERT INTO audit_log (id, actor_github_id, actor_github_login, action, target_type, target_id, created_at, details_json)
       SELECT ?3, ?4, ?5, 'pause_installs', '${kind.noun}', e.id, ?2, json_object(
         'security_scan_id', n.id, 'entry_digest', n.entry_digest, 'security_report_digest', n.report_digest)
       ${published} AND ${pausesInstalls("n")} AND (o.id IS NULL OR NOT ${pausesInstalls("o")})`,
    ).bind(id, now, `aud_${crypto.randomUUID()}`, AUTOMATED_REVIEW.githubId, AUTOMATED_REVIEW.githubLogin),
  ];
}

async function store(env: Cloudflare.Env, ingest: Ingest, read: ReadScan): Promise<Response> {
  const state = await selectState(env, ingest.submission_id).first<SubmissionState>();
  const refusal = refuseState(state, ingest);
  if (refusal || !state) return refusal ?? notFound();
  if (!(await isSubject(state, read))) {
    return errorResponse(422, "subject_mismatch", "the report is about another entry or other content than the revision");
  }

  const kind = state.noun === "app" ? APPS : WORKFLOWS;
  const { report, text } = read;
  const id = `scan_${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  // One batch is one transaction. The insert checks the submission again, because it can have
  // changed since it was read. A revision itself never changes.
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO security_scan_records (id, kind, submission_id, submission_revision_id, revision, entry_digest,
         run_id, attempt_id, report_type, report_digest, status, scanner_version, policy_version, db_version,
         scanned_at, precedence, public_json, blocking_json, bindings_json, bindings_digest, created_at, report_json)
       SELECT ?, '${kind.noun}', s.id, r.id, r.revision_number, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       FROM ${kind.submissions} AS s
       JOIN ${kind.revisions} AS r ON r.submission_id = s.id AND r.revision_number = s.latest_revision
       WHERE s.id = ? AND r.id = ? AND s.latest_revision = ? AND s.status IN ('pending', 'approved')
       ON CONFLICT (run_id, attempt_id) DO NOTHING`,
    ).bind(
      id, report.entryDigest, ingest.run_id, ingest.attempt_id, ingest.report_type, ingest.report_digest,
      statusOf(report), report.scannerVersion, report.policyVersion, report.dbVersion, report.scannedAt,
      precedenceOf(report), publicJson(report), blockingJson(report), ingest.bindings.json, ingest.bindings.digest, now, text,
      ingest.submission_id, state.revision_id, ingest.expected_revision,
    ),
    ...catalogChanges(env, kind, id, now),
    selectRecord(env, ingest),
    selectState(env, ingest.submission_id),
  ]);
  const row = results.at(-2)?.results[0] as StoredRow | undefined;
  if (row) return results[0]?.meta.changes === 1 ? recordResponse(row, 201) : retryResponse(row, ingest);
  return refuseState(results.at(-1)?.results[0] as SubmissionState | undefined, ingest)
    ?? errorResponse(409, "stale_revision", "the submission changed meanwhile");
}

/** Whether the places of the evidence are for exactly the evidence in the report. */
function isEvidence({ boundEvidence }: SecurityScanReport, json: string): boolean {
  const bindings = JSON.parse(json) as EvidenceBinding[];
  const wanted = boundEvidence.map(({ evidenceId, digest, sizeBytes, mediaType }) => ({
    evidence_id: evidenceId, store: "", key: "", digest, size_bytes: String(sizeBytes), media_type: mediaType,
  }));
  // The report doesn't say where its evidence is.
  return canonicalBindings(bindings.map((binding) => ({ ...binding, store: "", key: "" }))) === canonicalBindings(wanted);
}

async function ingestScan(request: Request, env: Cloudflare.Env): Promise<Response> {
  const refused = await refuseBearer(request, env.SECURITY_SCAN_INGEST_TOKENS, "the token may not hand in security scans");
  if (refused) return refused;
  const ingest = await readIngest(request);
  if (ingest instanceof Response) return ingest;

  const existing = await selectRecord(env, ingest).first<StoredRow>();
  if (existing) return reviewed(env, ingest, retryResponse(existing, ingest));

  if (ingest.report_type !== SCAN_REPORT_TYPE) {
    return errorResponse(422, "unsupported_report", `report_type must be ${SCAN_REPORT_TYPE}`);
  }
  let policies: Policies;
  try {
    policies = trustedPolicies(env.SECURITY_SCAN_POLICIES_JSON);
  } catch (error) {
    // Not the report's fault, so the caller may try again once it is fixed.
    console.error("SECURITY_SCAN_POLICIES_JSON is not valid", error);
    return errorResponse(503, "security_scan_unavailable", "security scans are not set up correctly");
  }
  const read = readScanReport(ingest.report, policies, Date.now());
  if ("problem" in read) return errorResponse(422, "invalid_report", read.problem);

  const { report } = read;
  if (
    report.runId !== ingest.run_id ||
    report.attemptId !== ingest.attempt_id ||
    report.submissionId !== ingest.submission_id ||
    report.submissionRevision !== ingest.expected_revision
  ) {
    return errorResponse(422, "binding_mismatch", "the report is for another run, attempt, submission or revision");
  }
  const { json } = ingest.bindings;
  if (json !== UNBOUND && !isEvidence(report, json)) {
    return errorResponse(422, "evidence_mismatch", "bound_evidence is not exactly the evidence in the report");
  }
  return reviewed(env, ingest, await store(env, ingest, read));
}

/** How much mail is sent right away. The cron trigger sends the rest. */
const MAIL_AT_ONCE = 40;

/** Decides about the submission, if that is possible now, and warns about what is published. */
async function reviewed(env: Cloudflare.Env, ingest: Ingest, response: Response): Promise<Response> {
  if (response.ok) {
    const row = await selectRecord(env, ingest).first<StoredRow>();
    const kind = row?.kind === "workflow" ? WORKFLOWS : APPS;
    await reviewAutomatically(env, kind, ingest.submission_id);
    await followAdvisories(env, kind, ingest.submission_id);
  }
  return response;
}

/** Answers SECURITY_SCANS_PATH, or returns undefined for any other. Its caller is a service, as that of verificationsApi. */
export async function securityScansApi(request: Request, env: Cloudflare.Env, ctx: ExecutionContext): Promise<Response | undefined> {
  if (new URL(request.url).pathname !== SECURITY_SCANS_PATH) return undefined;
  if (request.method !== "POST") return methodNotAllowed("POST");
  const response = await ingestScan(request, env);
  // The coordinator doesn't wait for the mail.
  if (response.ok) ctx.waitUntil(deliverAdvisories(env, MAIL_AT_ONCE));
  return noStore(response);
}
