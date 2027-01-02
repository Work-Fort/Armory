// SPDX-License-Identifier: Apache-2.0
// Reads workfort.armory.v1.SecurityScanReport as strictly as
// workfort/armory/v1/security_scan.proto demands. The numbers in the comments are those of
// its section "Validity".
import { fromJson, type DescMessage, type JsonValue } from "@bufbuild/protobuf";
import {
  MissingSecurityCoverageReason, SecurityScanReportSchema, SecurityScanSeverity, SecurityScanStatus, SecurityScanTargetKind,
  type SecurityScanFinding, type SecurityScanReport,
} from "@workfort/proto";
import { HIDDEN, SEMVER } from "./manifest";
import { secretProblem } from "./secrets";
import { OPEN_KEY, type Policies, type TargetKind } from "./security-policies";
import { DIGEST } from "./verification-report";
import { textualProblem } from "./workflow-bundle";

export const SCAN_REPORT_TYPE = SecurityScanReportSchema.typeName;

const SKEW_MS = 5 * 60 * 1000;
const CODE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

const SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"] as const;
type Severity = (typeof SEVERITIES)[number];
const COUNTS = { CRITICAL: "critical", HIGH: "high", MEDIUM: "medium", LOW: "low", INFO: "info" } as const;

const isDigest = (value: string) => DIGEST.test(value);
const isUnique = (values: readonly string[]) => new Set(values).size === values.length;

/** A time in the one form that the contract allows, so that two of them can be compared as text. */
function isTime(value: string): boolean {
  const time = TIME.test(value) ? new Date(value) : undefined;
  return time !== undefined && !Number.isNaN(time.getTime()) && time.toISOString() === value.replace("Z", ".000Z");
}

/** Whether a JSON value has only the keys of a message, and names of enum values instead of their numbers. */
function isStrict(desc: DescMessage, value: JsonValue): boolean {
  // Any other wrong type is found when the report is decoded.
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.entries(value).every(([key, member]) => {
    const field = desc.fields.find(({ name }) => name === key);
    if (!field || member === null) return false;
    const items = field.fieldKind === "list" && Array.isArray(member) ? member : [member];
    if (field.message) return items.every((item) => isStrict(field.message, item));
    return !field.enum || items.every((item) => typeof item === "string");
  });
}

/** A text for the public. One that seems to have a secret in it must never get out. */
const isPublicText = (value: string | undefined, max: number) =>
  value === undefined ||
  (value.trim() !== "" && Array.from(value).length <= max && !HIDDEN.test(value) && secretProblem(value) === undefined);

function isLocation(value: string | undefined): boolean {
  if (!isPublicText(value, 500)) return false;
  if (value === undefined || !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return true;
  return !/[?#]/.test(value) && !/^[^/]*\/\/[^/]*@/.test(value);
}

const isFinding = (finding: SecurityScanFinding) =>
  CODE.test(finding.code) &&
  OPEN_KEY.test(finding.category) &&
  finding.severity !== SecurityScanSeverity.UNSPECIFIED &&
  isPublicText(finding.summary, 500) &&
  isPublicText(finding.component, 200) &&
  isLocation(finding.location) &&
  isPublicText(finding.remediation, 500);

/** 3. Whether the digests are those that the kind of target has. */
function fitsKind(kind: TargetKind, { contentDigests, platformDigests, missingCoverage }: SecurityScanReport): boolean {
  const count = (wanted: string) => contentDigests.filter((content) => content.kind === wanted).length;
  const only = (...kinds: string[]) => contentDigests.every((content) => kinds.includes(content.kind));
  if (kind === "CONTAINER") {
    return only("image_index") && count("image_index") <= 1 && isUnique(platformDigests.map(({ platform }) => platform));
  }
  return (
    platformDigests.length === 0 &&
    missingCoverage.every(({ platform }) => platform === undefined) &&
    (kind === "WORKFLOW" ? only("bundle", "preview_asset") && count("bundle") === 1 : only("server_metadata"))
  );
}

export type DerivedStatus = { status: SecurityScanStatus } | { problem: string };

/** The status that follows from a report's content, or the first rule that the content breaks. */
export function deriveStatus(report: SecurityScanReport, policies: Policies, now: number): DerivedStatus {
  const { severityCounts, findings, completedChecks, missingCoverage, boundEvidence } = report;
  const problem = (text: string) => ({ problem: text });

  // 1. Required fields and their form.
  if (report.schemaVersion !== 1) return problem("schema_version must be 1");
  if (!report.submissionId || report.submissionRevision < 1 || !report.runId || !report.attemptId) {
    return problem("the submission, the revision, the run or the attempt is missing");
  }
  if (!isDigest(report.entryDigest)) return problem("entry_digest is not valid");
  const kind = SecurityScanTargetKind[report.targetKind] as TargetKind | "UNSPECIFIED";
  if (kind === "UNSPECIFIED") return problem("target_kind is missing");
  if (!SEMVER.test(report.scannerVersion) || report.scannerVersion.length > 128) return problem("scanner_version is not valid");
  if (!isTime(report.dbVersion) || !isTime(report.scannedAt)) return problem("db_version or scanned_at is not valid");
  if (
    report.contentDigests.some(({ digest }) => !isDigest(digest)) ||
    !isUnique(report.contentDigests.map((content) => `${content.kind} ${content.digest}`)) ||
    report.platformDigests.some(({ platform, platformManifestDigest }) => !platform || !isDigest(platformManifestDigest))
  ) {
    return problem("a digest of the content is not valid");
  }
  if (!severityCounts) return problem("severity_counts is missing");
  if (!findings.every(isFinding)) return problem("a finding is not valid");
  if (
    !isUnique(boundEvidence.map(({ evidenceId }) => evidenceId)) ||
    boundEvidence.some((item) =>
      !item.evidenceId || !OPEN_KEY.test(item.kind) || !isDigest(item.digest) || item.sizeBytes < 1n || !item.mediaType)
  ) {
    return problem("a piece of evidence is not valid");
  }

  // 2. The policy, as the receiver knows it.
  const policy = policies.get(report.policyVersion);
  if (!policy) return problem("policy_version is not that of a trusted policy");

  if (!fitsKind(kind, report)) return problem("the digests don't fit target_kind");

  // 4. The checks.
  const missing = new Set(missingCoverage.map(({ check }) => check));
  if (
    ![...completedChecks, ...missing].every((check) => OPEN_KEY.test(check)) ||
    !isUnique(completedChecks) ||
    !isUnique(missingCoverage.map(({ check, platform }) => JSON.stringify([check, platform]))) ||
    missingCoverage.some(({ reason, platform }) => reason === MissingSecurityCoverageReason.UNSPECIFIED || platform === "")
  ) {
    return problem("the checks are not valid");
  }
  if (completedChecks.some((check) => missing.has(check))) return problem("a check is completed and missing");
  const needed = policy.needs[kind];
  if (!needed.every((check) => completedChecks.includes(check) || missing.has(check))) {
    return problem("a check that the policy needs is neither completed nor missing");
  }

  // 5. The numbers of findings.
  const isCounted = SEVERITIES.every((severity) => {
    const listed = findings.filter((finding) => finding.severity === SecurityScanSeverity[severity]).length;
    const counted = severityCounts[COUNTS[severity]];
    return severity === "CRITICAL" || severity === "HIGH" ? counted === listed : counted >= listed;
  });
  if (!isCounted) return problem("severity_counts doesn't fit the findings");

  // 6. The times.
  if (report.scannedAt < report.dbVersion) return problem("scanned_at is before db_version");
  if (Date.parse(report.scannedAt) > now + SKEW_MS) return problem("scanned_at is in the future");

  // The status: the first that applies.
  const has = (severity: Severity) => severityCounts[COUNTS[severity]] > 0;
  if (SEVERITIES.some((severity) => policy.blocks.includes(severity) && has(severity))) {
    return { status: SecurityScanStatus.FAILED };
  }
  if (needed.some((check) => missing.has(check))) return { status: SecurityScanStatus.INCONCLUSIVE };
  return { status: SEVERITIES.some(has) ? SecurityScanStatus.ADVISORIES : SecurityScanStatus.PASSED };
}

export interface ReadScan {
  report: SecurityScanReport;
  /** The checks that the policy needs for the target. */
  needed: readonly string[];
  /** The exact text of the bytes. */
  text: string;
}

/** Reads and checks the bytes of a report. */
export function readScanReport(bytes: Uint8Array, policies: Policies, now: number): ReadScan | { problem: string } {
  let text: string;
  let json: JsonValue;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    json = JSON.parse(text) as JsonValue;
  } catch {
    return { problem: "the report must be JSON in UTF-8 without a byte order mark" };
  }
  const malformed = textualProblem(text);
  if (malformed !== undefined) return { problem: `the report ${malformed}` };
  let report: SecurityScanReport;
  try {
    if (!isStrict(SecurityScanReportSchema, json)) throw new Error("not strict");
    report = fromJson(SecurityScanReportSchema, json);
  } catch {
    return { problem: `the report is not a ${SCAN_REPORT_TYPE}` };
  }
  const derived = deriveStatus(report, policies, now);
  if ("problem" in derived) return derived;
  // 7. The claimed status.
  if (derived.status !== report.status) return { problem: "status is not the one that follows from the report" };
  const kind = SecurityScanTargetKind[report.targetKind] as TargetKind;
  return { report, needed: policies.get(report.policyVersion)?.needs[kind] ?? [], text };
}
