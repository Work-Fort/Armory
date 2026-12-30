// SPDX-License-Identifier: Apache-2.0
// Reads workfort.scope.v1.MicrofrontendVerificationReport as strictly as
// workfort/scope/v1/microfrontend_verification.proto demands. The numbers in the
// comments are those of its section "Validity".
import { equals, fromJson, type JsonValue } from "@bufbuild/protobuf";
import { reflect, type ReflectMessage } from "@bufbuild/protobuf/reflect";
import {
  MicrofrontendVerificationReportSchema,
  MicrofrontendVerificationSuiteSchema,
  MissingCoverageReason,
  ShellChannel,
  VerificationCaseOrigin,
  VerificationCaseStatus,
  VerificationFindingKind,
  VerificationOutcome,
  type MandatoryVerificationCase,
  type MicrofrontendSubject,
  type MicrofrontendVerificationReport,
  type MicrofrontendVerificationSuite,
  type MicrofrontendVerifier,
} from "@workfort/proto";
import scopeSuite100 from "./verifier-suites/scope-v0.131.0.json";
import scopeSuite110 from "./verifier-suites/scope-v0.151.0.json";
import scopeSuite111 from "./verifier-suites/scope-v0.152.1.json";

export const REPORT_TYPE = MicrofrontendVerificationReportSchema.typeName;
export const DIGEST = /^sha256:[0-9a-f]{64}$/;
export const STORE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The entries of a setting that separates them by commas. */
export const configList = (config: string | undefined) =>
  (config ?? "").split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");

/** The stores in VERIFICATION_EVIDENCE_STORES. */
export const evidenceStores = (config: string | undefined): ReadonlySet<string> =>
  new Set(configList(config).filter((name) => STORE_NAME.test(name)));

/** What the receiver itself trusts. Never taken from a report. */
export interface Trust {
  suites: ReadonlyMap<string, MicrofrontendVerificationSuite>;
  /** Names of the stores that may hold evidence. */
  stores: ReadonlySet<string>;
}

/** The checks that every suite of schema version 1 must have. */
export const SUITE_CHECKS = [
  "mount", "unmount", "navigate_away_and_back", "deep_link", "keyboard_focus", "live_theme_switch",
  "console_errors", "network_errors", "horizontal_overflow", "overlay_stacking", "shared_packages",
];
const SUITE_PACKAGES = ["@voidable/ui", "@voidable/theme"];
/** A pass needs a mandatory case at each of these widths. */
const VIEWPORT_WIDTHS = [390, 1440];

const isDigest = (value: string | undefined) => value !== undefined && DIGEST.test(value);
const isOptionalDigest = (value: string | undefined) => value === undefined || isDigest(value);
const isUnique = (ids: readonly string[]) => !ids.includes("") && new Set(ids).size === ids.length;
const isRelativePath = (path: string) =>
  !/[\\\p{Cc}]/u.test(path) && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");

/** Whether every enum value in the message, at any level, is defined. */
function hasKnownEnums(message: ReflectMessage): boolean {
  return message.fields.every((field) => {
    if (!message.isSet(field)) return true;
    switch (field.fieldKind) {
      case "enum":
        return field.enum.value[message.get(field)] !== undefined;
      case "message":
        return hasKnownEnums(message.get(field));
      case "list": {
        const values = [...message.get(field)];
        if (field.listKind === "enum") return values.every((v) => field.enum.value[v as number] !== undefined);
        return field.listKind !== "message" || values.every((v) => hasKnownEnums(v as ReflectMessage));
      }
      default:
        return true;
    }
  });
}

/** Reads the JSON of a report. Unknown fields and enum values are errors. */
export function parseReport(json: JsonValue): MicrofrontendVerificationReport | undefined {
  try {
    const report = fromJson(MicrofrontendVerificationReportSchema, json);
    return hasKnownEnums(reflect(MicrofrontendVerificationReportSchema, report)) ? report : undefined;
  } catch {
    return undefined;
  }
}

/** The cases in one text that is the same for every order; undefined if they are incomplete or not unique. */
function mandatoryKey(cases: readonly MandatoryVerificationCase[]): string | undefined {
  const complete =
    isUnique(cases.map(({ caseId }) => caseId)) &&
    cases.every(({ check, evidenceKinds }) => check !== "" && evidenceKinds.length > 0 && isUnique(evidenceKinds));
  if (!complete) return undefined;
  return cases
    .map(({ caseId, check, evidenceKinds }) => JSON.stringify([caseId, check, ...[...evidenceKinds].sort()]))
    .sort()
    .join("\n");
}

export const validSuite = (suite: MicrofrontendVerificationSuite): boolean =>
  suite.schemaVersion === 1 &&
  suite.suiteVersion !== "" &&
  isDigest(suite.suiteDigest) &&
  mandatoryKey(suite.mandatoryCases) !== undefined &&
  SUITE_CHECKS.every((name) => suite.mandatoryCases.some(({ check }) => check === name)) &&
  isUnique(suite.sharedPackages) &&
  SUITE_PACKAGES.every((name) => suite.sharedPackages.includes(name));

/**
 * The built-in suites and those in `config`, a JSON array, by digest. Throws if
 * any is not valid or contradicts another one with its digest: a suite that is
 * left out silently would be hard to notice.
 */
export function trustedSuites(config?: string): Map<string, MicrofrontendVerificationSuite> {
  const more: unknown = config?.trim() ? JSON.parse(config) : [];
  if (!Array.isArray(more)) throw new Error("the trusted suites must be a JSON array");
  const suites = new Map<string, MicrofrontendVerificationSuite>();
  for (const json of [scopeSuite100, scopeSuite110, scopeSuite111, ...(more as JsonValue[])]) {
    const suite = fromJson(MicrofrontendVerificationSuiteSchema, json);
    if (!validSuite(suite)) throw new Error(`the trusted suite ${suite.suiteDigest} is not valid`);
    const known = suites.get(suite.suiteDigest);
    if (known && !equals(MicrofrontendVerificationSuiteSchema, known, suite)) {
      throw new Error(`two trusted suites have the digest ${suite.suiteDigest}`);
    }
    suites.set(suite.suiteDigest, suite);
  }
  return suites;
}

function validSubject(subject: MicrofrontendSubject | undefined): boolean {
  if (!subject) return false;
  const { artifact } = subject;
  const validArtifact =
    artifact.case === "image"
      ? artifact.value.platform !== "" &&
        isDigest(artifact.value.platformManifestDigest) &&
        isOptionalDigest(artifact.value.indexDigest)
      : isDigest(artifact.value);
  return (
    validArtifact &&
    isDigest(subject.manifestDigest) &&
    isOptionalDigest(subject.journeysDigest) &&
    isOptionalDigest(subject.fixturesDigest)
  );
}

const validVerifier = (verifier: MicrofrontendVerifier | undefined): boolean =>
  verifier !== undefined &&
  verifier.shellVersion !== "" &&
  isDigest(verifier.shellDigest) &&
  verifier.shellChannel !== ShellChannel.UNSPECIFIED &&
  verifier.suiteVersion !== "" &&
  isDigest(verifier.suiteDigest) &&
  isOptionalDigest(verifier.verifierImageDigest);

const nanoseconds = ({ seconds, nanos }: { seconds: bigint; nanos: number }) =>
  seconds * 1_000_000_000n + BigInt(nanos);

function validEnvironment({ environment }: MicrofrontendVerificationReport): boolean {
  if (!environment?.browserName || !environment.browserVersion) return false;
  const { startedAt, finishedAt } = environment;
  return (
    startedAt !== undefined && finishedAt !== undefined && nanoseconds(finishedAt) >= nanoseconds(startedAt)
  );
}

export type Derived = { outcome: VerificationOutcome } | { problem: string };

/**
 * The outcome that follows from a report's content, or the first rule that the
 * content breaks. Doesn't look at the outcome that the report claims.
 */
export function deriveOutcome(report: MicrofrontendVerificationReport, trust: Trust): Derived {
  const { run, target, subject, verifier, findings, missingCoverage, sharedPackages } = report;

  // 1. Required fields and the form of digests. Those of lists are further down.
  if (report.schemaVersion !== 1) return { problem: "schema_version must be 1" };
  if (!run?.runId || !run.attemptId) return { problem: "run is not complete" };
  if (target && !(target.kind && target.id && target.revision)) return { problem: "target is not complete" };
  if (!validSubject(subject)) return { problem: "subject is not valid" };
  if (!validVerifier(verifier)) return { problem: "verifier is not valid" };
  if (!validEnvironment(report)) return { problem: "environment is not valid" };

  // 2. The suite, as the receiver knows it.
  const suite = trust.suites.get(verifier?.suiteDigest ?? "");
  if (!suite) return { problem: "verifier.suite_digest is not that of a trusted suite" };
  if (mandatoryKey(report.mandatoryCases) !== mandatoryKey(suite.mandatoryCases)) {
    return { problem: "mandatory_cases are not those of the trusted suite" };
  }

  const cases = new Map(report.cases.map((c) => [c.id, c]));
  const evidenceIds = new Set(report.evidence.map(({ id }) => id));
  const missingCaseIds = new Set(missingCoverage.map(({ caseId }) => caseId));
  const isKnownCase = (id: string | undefined) => id === undefined || cases.has(id);
  const isJourney = ({ origin }: { origin: VerificationCaseOrigin }) => origin === VerificationCaseOrigin.JOURNEY;

  // 1 and 3. Cases, gaps, evidence and findings, and what they refer to.
  if (!isUnique(report.cases.map(({ id }) => id))) return { problem: "the IDs of cases are not unique" };
  if (
    report.cases.some(
      (c) =>
        c.check === "" ||
        c.origin === VerificationCaseOrigin.UNSPECIFIED ||
        c.status === VerificationCaseStatus.UNSPECIFIED,
    )
  ) {
    return { problem: "a case is not complete" };
  }
  if (
    missingCoverage.some(
      ({ check, reason, caseId }) =>
        check === "" || reason === MissingCoverageReason.UNSPECIFIED || (caseId !== undefined && cases.has(caseId)),
    )
  ) {
    return { problem: "an entry of missing_coverage is not complete, or its case ran" };
  }
  if (!isUnique(report.evidence.map(({ id }) => id))) return { problem: "the IDs of evidence are not unique" };
  for (const { kind, caseId, object } of report.evidence) {
    if (
      kind === "" ||
      !isKnownCase(caseId) ||
      !object ||
      !isRelativePath(object.key) ||
      !isDigest(object.digest) ||
      object.sizeBytes < 1n ||
      object.mediaType === ""
    ) {
      return { problem: "a piece of evidence is not valid" };
    }
    if (!trust.stores.has(object.store)) return { problem: "a piece of evidence is in an unknown store" };
  }
  if (
    findings.some(
      (f) =>
        f.kind === VerificationFindingKind.UNSPECIFIED ||
        f.code === "" ||
        f.message === "" ||
        !isKnownCase(f.caseId) ||
        !f.evidenceIds.every((id) => evidenceIds.has(id)),
    )
  ) {
    return { problem: "a finding is not valid" };
  }

  // 4. Mandatory cases that neither ran nor are said to be missing.
  for (const { caseId, check } of suite.mandatoryCases) {
    const ran = cases.get(caseId);
    if (ran ? ran.check !== check || ran.origin !== VerificationCaseOrigin.SUITE : !missingCaseIds.has(caseId)) {
      return { problem: `the mandatory case ${caseId} is neither in cases nor in missing_coverage` };
    }
  }

  // 5. Failed cases and repeatable failures go together.
  const failures = findings.filter(({ kind }) => kind === VerificationFindingKind.REPEATABLE_FAILURE);
  if (failures.some(({ caseId, tries, seen }) => caseId === undefined || tries < 2 || seen !== tries)) {
    return { problem: "a repeatable failure was not seen in each of at least 2 tries of a case" };
  }
  const failedIds = new Set(failures.map(({ caseId }) => caseId));
  if (report.cases.some(({ id, status }) => (status === VerificationCaseStatus.FAILED) !== failedIds.has(id))) {
    return { problem: "the failed cases are not those with a repeatable failure" };
  }

  // 6. Source and journeys are either checked or said to be missing.
  const ranJourney = report.cases.some(isJourney);
  const hasJourneys = subject?.journeysDigest !== undefined;
  const journeyGaps = missingCoverage.filter(({ check }) => check === "journeys");
  if (
    !report.cases.some((c) => c.check === "source" && !isJourney(c)) &&
    !missingCoverage.some(({ check }) => check === "source")
  ) {
    return { problem: "nothing says whether the source was checked" };
  }
  if (
    (!ranJourney && journeyGaps.length === 0) ||
    (ranJourney && !hasJourneys) ||
    journeyGaps.some(({ reason }) => (reason === MissingCoverageReason.NOT_DECLARED) === hasJourneys)
  ) {
    return { problem: "the coverage of journeys doesn't fit subject.journeys_digest" };
  }

  // 7. Shared packages. A second copy is a failure.
  const failed = report.cases.filter(({ status }) => status === VerificationCaseStatus.FAILED);
  if (
    !isUnique(sharedPackages.map(({ name }) => name)) ||
    sharedPackages.some(({ loaded }) => loaded.some(({ version }) => version === ""))
  ) {
    return { problem: "shared_packages are not complete or not unique" };
  }
  if (
    sharedPackages.some(({ loaded }) => loaded.length > 1) &&
    !failed.some(({ check }) => check === "shared_packages")
  ) {
    return { problem: "a shared package was loaded more than once without a failed case" };
  }

  // The outcome: the first that applies.
  if (failed.length > 0) return { outcome: VerificationOutcome.FAILED };
  const provided = new Set(report.evidence.map(({ caseId, kind }) => JSON.stringify([caseId, kind])));
  const widths = suite.mandatoryCases.map(({ caseId }) => cases.get(caseId)?.viewportWidth);
  const complete =
    report.cases.every(({ status }) => status === VerificationCaseStatus.PASSED) &&
    suite.mandatoryCases.every(
      ({ caseId, evidenceKinds }) =>
        cases.has(caseId) && evidenceKinds.every((kind) => provided.has(JSON.stringify([caseId, kind]))),
    ) &&
    VIEWPORT_WIDTHS.every((width) => widths.includes(width)) &&
    suite.sharedPackages.every((name) => sharedPackages.some((used) => used.name === name)) &&
    missingCoverage.every(
      ({ check, reason }) =>
        (check === "source" && reason === MissingCoverageReason.SOURCE_UNAVAILABLE) ||
        (check === "journeys" && reason === MissingCoverageReason.NOT_DECLARED),
    );
  return { outcome: complete ? VerificationOutcome.PASSED : VerificationOutcome.INCONCLUSIVE };
}

export interface ReadReport {
  report: MicrofrontendVerificationReport;
  /** The exact text of the bytes. */
  text: string;
}

/** Reads and checks the bytes of a report. A wrong byte or byte order mark is an error, never replaced or skipped. */
export function readReport(bytes: Uint8Array, trust: Trust): ReadReport | { problem: string } {
  let text: string;
  let json: JsonValue;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    json = JSON.parse(text) as JsonValue;
  } catch {
    return { problem: "the report must be JSON in UTF-8 without a byte order mark" };
  }
  const report = parseReport(json);
  if (!report) return { problem: `the report is not a ${REPORT_TYPE}` };
  const derived = deriveOutcome(report, trust);
  if ("problem" in derived) return derived;
  // 8. The claimed outcome.
  return derived.outcome === report.outcome
    ? { report, text }
    : { problem: "outcome is not the one that follows from the report" };
}
