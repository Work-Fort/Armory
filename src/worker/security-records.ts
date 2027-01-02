// SPDX-License-Identifier: Apache-2.0
// Which stored security scan is current ("Which scan is current" in
// workfort/armory/v1/security_scan.proto), and what the public sees of it.
import { create, fromJson, toJson, type JsonObject, type JsonValue } from "@bufbuild/protobuf";
import {
  CatalogSecurityScanSchema, SecurityScanFindingSchema, SecurityScanSeverity, SecurityScanSeverityCountsSchema,
  type CatalogSecurityScan, type SecurityScanFinding, type SecurityScanReport,
} from "@workfort/proto";
import { SEMVER } from "./manifest";
import { advisorySummary, SCAN_MAX_AGE_DAYS } from "./security-findings";
import { policiesForReading } from "./security-policies";
import { compareBytes } from "./verification-records";
import { WRITE_OPTIONS } from "./wire";

/** How many findings the public summary has. */
const FINDINGS_MAX = 50;

/** As many digits as follow, so that a larger number is also the greater text. */
const sortableNumber = (digits: string) => `${String(digits.length).padStart(3, "0")}${digits}`;

/**
 * A semantic version as a text whose bytes sort by its precedence. A release gets "~", which
 * is greater than the "-" of a prerelease. Each part of that ends with "!", which is less than
 * any character of a longer part, and a number is less than a word.
 */
function sortableVersion(version: string): string {
  const [release = ""] = version.split("+");
  const dash = release.indexOf("-");
  const core = (dash < 0 ? release : release.slice(0, dash)).split(".").map(sortableNumber).join("");
  if (dash < 0) return `${core}~`;
  const parts = release.slice(dash + 1).split(".");
  return `${core}-${parts.map((part) => (/^\d+$/.test(part) ? `0${sortableNumber(part)}!` : `1${part}!`)).join("")}`;
}

/** Sorts as the records do, by their bytes. Their IDs decide if it is the same. */
export const precedenceOf = (
  { policyVersion, scannerVersion, dbVersion, scannedAt }:
    Pick<SecurityScanReport, "policyVersion" | "scannerVersion" | "dbVersion" | "scannedAt">,
) => [sortableVersion(policyVersion), sortableVersion(scannerVersion), dbVersion, scannedAt].join(" ");

const STATUSES = ["", "passed", "advisories", "failed", "inconclusive"];
export const statusOf = ({ status }: Pick<SecurityScanReport, "status">) => STATUSES[status] ?? "";

const isBlocking = ({ severity }: SecurityScanFinding) =>
  severity === SecurityScanSeverity.CRITICAL || severity === SecurityScanSeverity.HIGH;

/** Says which critical and high findings there are. A waiver of some is none of others. */
export const blockingJson = ({ findings }: Pick<SecurityScanReport, "findings">) =>
  JSON.stringify([...new Set(findings.filter(isBlocking).map(({ code, component }) => JSON.stringify([code, component ?? ""])))].sort());

/** What the public sees of a report. A waiver, which can come later, is added by `readScan`. */
export function publicJson(report: SecurityScanReport): string {
  const scan = create(CatalogSecurityScanSchema, {
    status: statusOf(report),
    scannerVersion: report.scannerVersion,
    policyVersion: report.policyVersion,
    dbVersion: report.dbVersion,
    scannedAt: report.scannedAt,
    severityCounts: create(SecurityScanSeverityCountsSchema, report.severityCounts),
    missingCoverage: [...new Set(report.missingCoverage.map(({ check }) => check))].sort(compareBytes),
    // The numbers go from CRITICAL to INFO, and sort() keeps the order within one.
    findings: [...report.findings]
      .sort((a, b) => a.severity - b.severity)
      .slice(0, FINDINGS_MAX)
      .map((finding) => create(SecurityScanFindingSchema, finding)),
  });
  return JSON.stringify(toJson(CatalogSecurityScanSchema, scan, WRITE_OPTIONS));
}

/**
 * The trusted versions as an SQL list. They are checked again, although only valid ones are
 * ever trusted, because they become a part of the statement.
 */
export const trustedVersions = (env: Cloudflare.Env) =>
  [...policiesForReading(env).keys()].filter((version) => SEMVER.test(version)).map((version) => `'${version}'`).join(", ");

/** The newest policy that Armory trusts. */
const newestPolicy = (env: Cloudflare.Env) =>
  [...policiesForReading(env).keys()].reduce((a, b) => (sortableVersion(a) > sortableVersion(b) ? a : b));

/**
 * Whether a record is good enough to decide by, as SQL: it has bound evidence, is by the newest
 * policy, because an older one may not know all rules, and isn't too old. Both values in it are
 * Armory's own: a checked version and a time.
 */
export const isUpToDate = (alias: string, env: Cloudflare.Env, now: Date) => {
  const oldest = new Date(now.getTime() - SCAN_MAX_AGE_DAYS * 24 * 60 * 60 * 1000).toISOString();
  return `(${alias}.bindings_json <> '[]' AND ${alias}.policy_version = '${newestPolicy(env)}'
    AND strftime('%s', ${alias}.scanned_at) >= strftime('%s', '${oldest}'))`;
};

/** The ID of the current record of a revision, as SQL. Both parameters are SQL too. */
export const currentScan = (revisionId: string, trusted: string, condition = "") => `(
  SELECT c.id FROM security_scan_records AS c
  WHERE c.submission_revision_id = ${revisionId} AND c.policy_version IN (${trusted}) ${condition}
  ORDER BY c.precedence DESC, c.id DESC LIMIT 1)`;

/** The reason of the exception for a record, or NULL if there is none that has all of its findings, as SQL. */
export const waiverOf = (alias: string) => `CASE WHEN ${alias}.status = 'failed' THEN (
  SELECT w.reason FROM security_waivers AS w
  WHERE w.sequence = (SELECT max(l.sequence) FROM security_waivers AS l WHERE l.entry_digest = ${alias}.entry_digest)
    AND NOT EXISTS (SELECT 1 FROM json_each(${alias}.blocking_json) AS b
      WHERE b.value NOT IN (SELECT k.value FROM json_each(w.findings_json) AS k))) END`;

/** Whether a record stops new installs, as SQL. */
export const pausesInstalls = (alias: string) =>
  `(${alias}.public_json ->> '$.severity_counts.critical' > 0 AND ${waiverOf(alias)} IS NULL)`;

/** The current scan of a revision, as SQL for a column that `readScan` reads. NULL if there is none. */
export const scanColumn = (revisionId: string, env: Cloudflare.Env) => `(
  SELECT json_object('scan', json(v.public_json), 'waiver', ${waiverOf("v")})
  FROM security_scan_records AS v WHERE v.id = ${currentScan(revisionId, trustedVersions(env))})`;

export interface ScanRow {
  /** From `scanColumn`. */
  security_scan: string | null;
}

/**
 * The same for the public entry, with the advisory about it. Only what is published has one:
 * src/worker/advisories.ts makes it from the same findings.
 */
export function readPublicScan(row: ScanRow): CatalogSecurityScan | undefined {
  const scan = readScan(row);
  // They are sorted by severity.
  const [finding] = scan?.findings ?? [];
  if (scan && finding?.severity === SecurityScanSeverity.CRITICAL) {
    scan.advisoryId = finding.code;
    scan.advisorySummary = advisorySummary(finding);
  }
  return scan;
}

/** CatalogSecurityScan from a column. Absent means that there was no scan, which is never a pass. */
export function readScan({ security_scan: json }: ScanRow): CatalogSecurityScan | undefined {
  if (json === null) return undefined;
  const { scan, waiver } = JSON.parse(json) as { scan: JsonObject; waiver: string | null };
  const read = fromJson(CatalogSecurityScanSchema, scan as JsonValue);
  read.waived = waiver !== null;
  if (waiver !== null) read.waiverDisclosure = waiver;
  read.installsPaused = (read.severityCounts?.critical ?? 0) > 0 && !read.waived;
  return read;
}
