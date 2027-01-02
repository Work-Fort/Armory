// SPDX-License-Identifier: Apache-2.0
// What the stored verification records say: in short for those who may read them,
// and as the public facts in the catalog. The rules are those of
// workfort/armory/v1/verification.proto, api.proto and catalog.proto.
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import {
  CatalogVerificationCompatibilitySchema,
  VerificationFindingKind,
  type CatalogPlatformVerificationSchema,
  type CatalogVerificationCompatibility,
  type MicrofrontendVerificationReport,
  type MicrofrontendVerificationSuite,
  type VerificationComparisonSchema,
  type VerificationSummarySchema,
} from "@workfort/proto";
import { SEMVER } from "./manifest";
import { SUITE_CHECKS, trustedSuites } from "./verification-report";

export type Summary = MessageInitShape<typeof VerificationSummarySchema>;
export type Comparison = MessageInitShape<typeof VerificationComparisonSchema>;
type PlatformEntry = MessageInitShape<typeof CatalogPlatformVerificationSchema>;
type Suites = ReadonlyMap<string, MicrofrontendVerificationSuite>;

/** Orders texts by their bytes in UTF-8. The < of JavaScript compares UTF-16. */
export function compareBytes(a: string, b: string): number {
  const encoder = new TextEncoder();
  const [x, y] = [encoder.encode(a), encoder.encode(b)];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const difference = (x[i] ?? 0) - (y[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return x.length - y.length;
}

const uniqueSorted = (texts: readonly string[]) => [...new Set(texts)].sort(compareBytes);

/** Latest first, for the records with this alias. Compared as times: as text, ".5Z" comes before "Z". */
export const latestFirst = (alias: string) =>
  `strftime('%Y-%m-%dT%H:%M:%f', ${alias}.created_at) DESC, ${alias}.id DESC`;

/**
 * Selects the IDs of the latest records for each revision, platform manifest and
 * channel, as `id` where `place` is 1, among the records `l` that a condition finds.
 */
const ranked = (condition: string) => `
  SELECT l.id, row_number() OVER (
    PARTITION BY l.submission_revision_id, l.platform_manifest_digest, l.shell_channel
    ORDER BY ${latestFirst("l")}) AS place
  FROM verification_records AS l WHERE ${condition}`;

/** Selects the `id` of the latest stable record for each platform manifest of a revision, whose ID is an SQL expression. */
export const latestStable = (revisionId: string) =>
  `SELECT stable.id FROM (${ranked(`l.submission_revision_id = ${revisionId} AND l.shell_channel = 'stable'`)}) AS stable WHERE stable.place = 1`;

/** The checks in the missing coverage of a report, as SQL for a JSON list. */
const checksOf = (alias: string) => `json((
  SELECT json_group_array(DISTINCT json_extract(m.value, '$.check'))
  FROM json_each(${alias}.report_json, '$.missing_coverage') AS m WHERE m.type = 'object'))`;

/** How many findings of a report have one of the kinds. ProtoJSON allows an enum's name and its number. */
const findingsOf = (alias: string, ...kinds: VerificationFindingKind[]) => {
  const values = kinds.flatMap((kind) => [
    `'VERIFICATION_FINDING_KIND_${VerificationFindingKind[kind]}'`,
    String(kind),
  ]);
  return `(SELECT count(*) FROM json_each(${alias}.report_json, '$.findings') AS f
    WHERE f.type = 'object' AND json_extract(f.value, '$.kind') IN (${values.join(", ")}))`;
};

/** A record in short, as SQL for a JSON object that `summaryOf` reads. The reports stay in the database. */
export const summaryJson = (alias: string) => `json_object(
  'id', ${alias}.id, 'revision', ${alias}.revision, 'outcome', ${alias}.outcome,
  'shellChannel', ${alias}.shell_channel, 'shellVersion', ${alias}.shell_version,
  'shellDigest', ${alias}.shell_digest, 'suiteVersion', ${alias}.suite_version,
  'suiteDigest', ${alias}.suite_digest, 'platform', ${alias}.platform,
  'platformManifestDigest', ${alias}.platform_manifest_digest, 'createdAt', ${alias}.created_at,
  'facts', CASE WHEN json_valid(${alias}.report_json) THEN json_object(
    'checks', ${checksOf(alias)},
    'failures', ${findingsOf(alias, VerificationFindingKind.REPEATABLE_FAILURE)},
    'warnings', ${findingsOf(alias, VerificationFindingKind.VERSION_WARNING, VerificationFindingKind.COMPONENT_DIAGNOSTIC)}
  ) END)`;

interface StoredSummary {
  id: string;
  revision: number;
  outcome: string;
  shellChannel: string;
  shellVersion: string;
  shellDigest: string;
  suiteVersion: string;
  suiteDigest: string;
  platform: string;
  platformManifestDigest: string;
  createdAt: string;
  /** null if the stored report is damaged. */
  facts: { checks: string[]; failures: number; warnings: number } | null;
}

function summaryOf({ facts, ...record }: StoredSummary) {
  return {
    ...record,
    // Nobody can tell what a damaged report left out, so it never looks complete.
    missingCoverageChecks: facts ? uniqueSorted(facts.checks) : ["other"],
    repeatableFailureCount: facts?.failures ?? 0,
    warningCount: facts?.warnings ?? 0,
  };
}

/**
 * The latest results of a revision, whose ID is the SQL expression, as SQL for a
 * JSON list that `readSummaries` reads.
 */
export const summariesOf = (revisionId: string) => `(
  SELECT json_group_array(json(sorted.summary)) FROM (
    SELECT ${summaryJson("v")} AS summary
    FROM (${ranked(`l.submission_revision_id = ${revisionId}`)}) AS latest
    JOIN verification_records AS v ON v.id = latest.id
    WHERE latest.place = 1
    ORDER BY v.platform, v.platform_manifest_digest, v.shell_channel) AS sorted)`;

export const readSummaries = (json: string) => (JSON.parse(json) as StoredSummary[]).map(summaryOf);

/** The ID of the latest stable record with the same inputs as a candidate record, as SQL. */
export const baselineOf = (alias: string) => `(
  SELECT b.id FROM verification_records AS b
  WHERE b.submission_revision_id = ${alias}.submission_revision_id AND b.shell_channel = 'stable'
    AND b.platform_manifest_digest = ${alias}.platform_manifest_digest AND b.platform = ${alias}.platform
    AND b.suite_digest = ${alias}.suite_digest AND b.journeys_digest IS ${alias}.journeys_digest
    AND b.fixtures_digest IS ${alias}.fixtures_digest
  ORDER BY ${latestFirst("b")} LIMIT 1)`;

/** The baselines of a revision's latest candidate results, by the candidate's ID, as SQL for a JSON object. */
export const baselinesOf = (revisionId: string) => `(
  SELECT json_group_object(c.id, json(${summaryJson("base")}))
  FROM (${ranked(`l.submission_revision_id = ${revisionId} AND l.shell_channel = 'candidate'`)}) AS latest
  JOIN verification_records AS c ON c.id = latest.id
  JOIN verification_records AS base ON base.id = ${baselineOf("c")}
  WHERE latest.place = 1)`;

function comparison(candidate: ReturnType<typeof summaryOf>, baseline?: ReturnType<typeof summaryOf>) {
  let result = "not_compared";
  if (baseline) {
    if (baseline.outcome !== "passed") result = "baseline_not_passed";
    else if (candidate.outcome === "passed") result = "unchanged";
    else result = candidate.outcome === "failed" ? "passed_to_failed" : "passed_to_inconclusive";
  }
  return { candidate, baseline, result };
}

/** The comparisons of a revision, in the order of its summaries. */
export function readComparisons(summaries: ReturnType<typeof readSummaries>, baselines: string) {
  const byCandidate = JSON.parse(baselines) as Record<string, StoredSummary | undefined>;
  return summaries
    .filter(({ shellChannel }) => shellChannel === "candidate")
    .map((candidate) => {
      const baseline = byCandidate[candidate.id];
      return comparison(candidate, baseline && summaryOf(baseline));
    });
}

/** One comparison from the JSON of its two summaries. */
export const readComparison = (candidate: string, baseline: string) =>
  comparison(summaryOf(JSON.parse(candidate) as StoredSummary), summaryOf(JSON.parse(baseline) as StoredSummary));

/** The SQL of the latest candidate records of published apps. Its parameter ?1 is a shell version or NULL. */
export const LATEST_CANDIDATES = `
  SELECT a.id AS app_id, l.id, row_number() OVER (
    PARTITION BY a.id, l.platform_manifest_digest ORDER BY ${latestFirst("l")}) AS place
  FROM apps AS a JOIN verification_records AS l ON l.submission_revision_id = a.published_revision_id
  WHERE a.status = 'published' AND l.shell_channel = 'candidate' AND (?1 IS NULL OR l.shell_version = ?1)`;

/** What the catalog can take from a record. */
export interface PublicRow {
  id: string;
  revision_id: string;
  platform: string;
  outcome: string;
  shell_version: string;
  suite_version: string;
  suite_digest: string;
  created_at: string;
  /** PublicFacts as JSON, or null if the stored report is damaged. */
  facts: string | null;
}

interface PublicFacts {
  checks: string[];
  packages: { name: string; loaded: string[] }[];
}

/** Selects the public facts of the latest stable records `l` that a condition finds, as PublicRow, in the catalog's order. */
export const selectPublic = (condition: string) => `
  SELECT v.id, v.submission_revision_id AS revision_id, v.platform, v.outcome, v.shell_version,
    v.suite_version, v.suite_digest, v.created_at,
    CASE WHEN json_valid(v.report_json) THEN json_object(
      'checks', ${checksOf("v")},
      'packages', json((
        SELECT json_group_array(json_object('name', json_extract(p.value, '$.name'), 'loaded', json((
          SELECT json_group_array(json_extract(c.value, '$.version'))
          FROM json_each(p.value, '$.loaded') AS c WHERE c.type = 'object'))))
        FROM json_each(v.report_json, '$.shared_packages') AS p WHERE p.type = 'object'))
    ) END AS facts
  FROM (${ranked(`l.shell_channel = 'stable' AND ${condition}`)}) AS latest
  JOIN verification_records AS v ON v.id = latest.id
  WHERE latest.place = 1
  ORDER BY v.submission_revision_id, v.platform, ${latestFirst("v")}`;

/** The facts of a report that is not stored yet, as `selectPublic` will read them. */
export const publicFacts = ({ missingCoverage, sharedPackages }: MicrofrontendVerificationReport): string =>
  JSON.stringify({
    checks: missingCoverage.map(({ check }) => check),
    packages: sharedPackages.map(({ name, loaded }) => ({ name, loaded: loaded.map(({ version }) => version) })),
  } satisfies PublicFacts);

const PLATFORM = /^[a-z0-9]+\/[a-z0-9_]+(?:\/[a-z0-9.]+)?$/;
/** Any other check could tell something private, so it is only counted as "other". */
const PUBLIC_CHECKS: ReadonlySet<string> = new Set(["source", "journeys", ...SUITE_CHECKS]);

/** The catalog's entry for a record, or undefined if it can't be published. */
export function publicEntry(row: PublicRow, suites: Suites): PlatformEntry | undefined {
  if (
    row.facts === null ||
    !PLATFORM.test(row.platform) ||
    !SEMVER.test(row.shell_version) ||
    !SEMVER.test(row.suite_version)
  ) {
    return undefined;
  }
  const { checks, packages } = JSON.parse(row.facts) as PublicFacts;
  const listed = suites.get(row.suite_digest)?.sharedPackages ?? [];
  return {
    platform: row.platform,
    outcome: row.outcome,
    shellVersion: row.shell_version,
    suiteVersion: row.suite_version,
    sharedPackages: uniqueSorted(packages.map(({ name }) => name).filter((name) => listed.includes(name))).flatMap(
      (name) => {
        const loaded = packages.filter((used) => used.name === name).flatMap((used) => used.loaded);
        return uniqueSorted(loaded.filter((version) => SEMVER.test(version))).map((loadedVersion) => ({
          name,
          loadedVersion,
        }));
      },
    ),
    missingCoverage: uniqueSorted(checks.map((check) => (PUBLIC_CHECKS.has(check) ? check : "other"))),
    verifiedAt: row.created_at,
  };
}

/** The trusted suites for reading. A wrong configuration must not take the catalog down. */
function suitesForReading(env: Cloudflare.Env): Suites {
  try {
    return trustedSuites(env.VERIFICATION_TRUSTED_SUITES_JSON);
  } catch (error) {
    console.error("VERIFICATION_TRUSTED_SUITES_JSON is not valid", error);
    return trustedSuites();
  }
}

/** CatalogApp.verification by revision, from the rows of `selectPublic`. A revision without an entry is absent. */
export function publicVerifications(
  rows: readonly PublicRow[],
  env: Cloudflare.Env,
): Map<string, CatalogVerificationCompatibility> {
  const found = new Map<string, PlatformEntry[]>();
  const suites = rows.length > 0 ? suitesForReading(env) : new Map<string, never>();
  for (const row of rows) {
    const entry = publicEntry(row, suites);
    if (entry) found.set(row.revision_id, [...(found.get(row.revision_id) ?? []), entry]);
  }
  return new Map(
    [...found].map(([id, platforms]) => [id, create(CatalogVerificationCompatibilitySchema, { platforms })]),
  );
}
