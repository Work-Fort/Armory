// SPDX-License-Identifier: Apache-2.0
// Handing in security scans as the coordinating service does.
import { env } from "cloudflare:workers";
import { fromJson, type JsonObject, type JsonValue } from "@bufbuild/protobuf";
import { CatalogAppSchema, CatalogWorkflowSchema, SecurityScanReportSchema } from "@workfort/proto";
import { entryDigest } from "../../src/worker/entry-digest";
import { blockingJson, precedenceOf, publicJson, statusOf } from "../../src/worker/security-records";
import { workflowDigest } from "../../src/worker/workflow-manifest";
import { DIGEST, exampleManifest } from "../fixtures/example-app";
import { send, type SendOptions } from "./client";
import { base64, digestOf } from "./ingest";

export const SCANS = "/api/v1/security-scans";
export const SCAN_TOKEN = "scan-token-1";
export const scanBindings: Partial<Cloudflare.Env> = { SECURITY_SCAN_INGEST_TOKENS: SCAN_TOKEN };
export const PLATFORMS = { "linux/amd64": `sha256:${"a".repeat(64)}`, "linux/arm64": `sha256:${"b".repeat(64)}` };

const EVIDENCE = { evidence_id: "log", digest: `sha256:${"c".repeat(64)}`, size_bytes: "2048", media_type: "text/plain" };
export const BOUND = [{ ...EVIDENCE, store: "evidence", key: "run/log" }];

export type Report = JsonObject & { run_id: string; attempt_id: string; submission_id: string; submission_revision: number };

/** A time of day in the form of the contract. */
export const ago = (ms: number) => `${new Date(Date.now() - ms).toISOString().slice(0, 19)}Z`;

export const finding = (severity: string, change: JsonObject = {}): JsonObject => ({
  code: "runs_as_root", category: "config", severity: `SECURITY_SCAN_SEVERITY_${severity}`, summary: "The image starts as root.",
  remediation: "Set another user.", ...change,
});

/** The status and the counts that follow from the findings. */
export function found(...findings: JsonObject[]): JsonObject {
  const count = (severity: string) => findings.filter((item) => item.severity === `SECURITY_SCAN_SEVERITY_${severity}`).length;
  const counts = { critical: count("CRITICAL"), high: count("HIGH"), medium: count("MEDIUM"), low: count("LOW"), info: count("INFO") };
  const status = counts.critical + counts.high > 0 ? "FAILED" : findings.length > 0 ? "ADVISORIES" : "PASSED";
  return { findings, severity_counts: counts, status: `SECURITY_SCAN_STATUS_${status}` };
}

const common = (id: string, change: JsonObject): Report => ({
  schema_version: 1, submission_id: id, submission_revision: 1, scanner_version: "1.0.0", policy_version: "1.0.0",
  db_version: ago(7_200_000), scanned_at: ago(3_600_000), run_id: `run_${crypto.randomUUID()}`, attempt_id: "1",
  ...found(), missing_coverage: [], bound_evidence: [{ ...EVIDENCE, kind: "raw_log" }], ...change,
});

/** A clean report about an app, as it was submitted. */
export async function appReport(id: string, manifest: object = exampleManifest(), change: JsonObject = {}): Promise<Report> {
  return common(id, {
    entry_digest: await entryDigest(fromJson(CatalogAppSchema, JSON.parse(JSON.stringify(manifest)) as JsonValue)),
    target_kind: "SECURITY_SCAN_TARGET_KIND_CONTAINER",
    content_digests: [{ kind: "image_index", digest: DIGEST }],
    platform_digests: Object.entries(PLATFORMS).map(([platform, digest]) => ({ platform, platform_manifest_digest: digest })),
    completed_checks: ["sbom", "vulnerabilities", "secrets", "image_config"], ...change,
  });
}

/** A clean report about the latest revision of a workflow. */
export async function workflowReport(id: string, change: JsonObject = {}): Promise<Report> {
  const text = await env.DB.prepare(
    "SELECT manifest_json FROM workflow_submission_revisions WHERE submission_id = ? ORDER BY revision_number DESC",
  ).bind(id).first<string>("manifest_json");
  const workflow = fromJson(CatalogWorkflowSchema, JSON.parse(text ?? "") as JsonValue);
  return common(id, {
    entry_digest: await workflowDigest(workflow),
    target_kind: "SECURITY_SCAN_TARGET_KIND_WORKFLOW",
    content_digests: [
      { kind: "bundle", digest: workflow.bundleDigest }, ...workflow.previewAssets.map(({ digest }) => ({ kind: "preview_asset", digest })),
    ],
    completed_checks: ["bundle_schema", "effects", "secrets"], ...change,
  });
}

/** Hands in a report. `change` is for the request around it. */
export async function postScan(report: Report, change: object = {}, { bindings, headers, ...options }: SendOptions = {}): Promise<Response> {
  const text = JSON.stringify(report);
  return send(SCANS, {
    method: "POST", origin: null,
    headers: { Authorization: `Bearer ${SCAN_TOKEN}`, ...headers },
    bindings: { ...scanBindings, ...bindings },
    json: {
      submission_id: report.submission_id, expected_revision: report.submission_revision, run_id: report.run_id, attempt_id: report.attempt_id,
      report_type: "workfort.armory.v1.SecurityScanReport", report_digest: await digestOf(text),
      report: base64(new TextEncoder().encode(text)), bound_evidence: BOUND, ...change,
    },
    ...options,
  });
}

/**
 * Stores a scan of the latest revision, clean unless `change` says otherwise, without the
 * automated review: an admin can then decide. Any scan that is handed in later is newer.
 * `row` replaces columns. Does nothing if there is no such submission.
 */
export async function addScan(id: string, change: JsonObject = {}, row: Record<string, string> = {}): Promise<void> {
  const found = await env.DB.prepare(
    `SELECT 'app' AS kind, r.id, r.revision_number AS revision, r.manifest_json FROM submissions AS s
       JOIN submission_revisions AS r ON r.submission_id = s.id AND r.revision_number = s.latest_revision WHERE s.id = ?1
     UNION ALL SELECT 'workflow', r.id, r.revision_number, r.manifest_json FROM workflow_submissions AS s
       JOIN workflow_submission_revisions AS r ON r.submission_id = s.id AND r.revision_number = s.latest_revision WHERE s.id = ?1`,
  ).bind(id).first<{ kind: string; id: string; revision: number; manifest_json: string }>();
  if (!found) return;
  const all = { submission_revision: found.revision, db_version: ago(3 * 86_400_000), scanned_at: ago(2 * 86_400_000), ...change };
  const json = found.kind === "app" ? await appReport(id, JSON.parse(found.manifest_json) as object, all) : await workflowReport(id, all);
  const report = fromJson(SecurityScanReportSchema, json);
  const columns: Record<string, string | number> = {
    id: `scan_${crypto.randomUUID()}`, kind: found.kind, submission_id: id, submission_revision_id: found.id, revision: found.revision,
    entry_digest: report.entryDigest, run_id: report.runId, attempt_id: "1", report_type: "x", report_digest: "x", status: statusOf(report),
    scanner_version: report.scannerVersion, policy_version: report.policyVersion, db_version: report.dbVersion, scanned_at: report.scannedAt,
    precedence: precedenceOf(report), public_json: publicJson(report), blocking_json: blockingJson(report),
    bindings_json: JSON.stringify(BOUND), bindings_digest: "x", created_at: new Date().toISOString(), report_json: "{}", ...row,
  };
  const keys = Object.keys(columns);
  await env.DB.prepare(`INSERT INTO security_scan_records (${keys.join()}) VALUES (${keys.map(() => "?").join()})`)
    .bind(...Object.values(columns)).run();
}

/** What the MFE verification found for a platform of an app. */
export const addVerification = (submission: string, platform: keyof typeof PLATFORMS, outcome = "passed", digest = PLATFORMS[platform]) => {
  const id = `ver_${crypto.randomUUID()}`;
  return env.DB.prepare(
    `INSERT INTO verification_records (id, submission_id, submission_revision_id, revision, run_id, attempt_id,
       report_type, report_digest, outcome, shell_channel, shell_version, shell_digest, suite_version, suite_digest,
       platform_manifest_digest, platform, manifest_digest, report_json, created_at)
     SELECT ?1, s.id, r.id, r.revision_number, ?1, '1', 'x', 'x', ?2, 'stable', '1.0.0', 'x', '1', 'x', ?3, ?4, 'x', '{}', ?5
     FROM submissions AS s JOIN submission_revisions AS r ON r.submission_id = s.id AND r.revision_number = s.latest_revision
     WHERE s.id = ?6`,
  ).bind(id, outcome, digest, platform, new Date().toISOString(), submission).run();
};

export const audit = async (action: string) =>
  (await env.DB.prepare("SELECT * FROM audit_log WHERE action = ? ORDER BY created_at").bind(action).all<Record<string, string | number>>())
    .results.map(({ details_json, ...row }) => ({ ...row, details: JSON.parse(String(details_json)) as JsonObject }));
