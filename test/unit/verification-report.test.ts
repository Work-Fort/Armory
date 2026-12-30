// SPDX-License-Identifier: Apache-2.0
import { fromJson, type JsonObject, type JsonValue } from "@bufbuild/protobuf";
import { MicrofrontendVerificationSuiteSchema, VerificationFindingKind, VerificationOutcome } from "@workfort/proto";
import { describe, expect, it } from "vitest";
import scopeSuite100 from "../../src/worker/verifier-suites/scope-v0.131.0.json";
import scopeSuite110 from "../../src/worker/verifier-suites/scope-v0.151.0.json";
import scopeSuite111 from "../../src/worker/verifier-suites/scope-v0.152.1.json";
import {
  deriveOutcome, parseReport, readReport, trustedSuites, validSuite, type Trust,
} from "../../src/worker/verification-report";
import { changedReport, VECTOR_STORE, vectors, vectorSuites, type Change } from "../fixtures/verification-vectors";

const SCOPE_SUITES = [
  {
    release: "v0.131.0",
    version: "1.0.0",
    digest: "sha256:97bca0adf56956d96bd8b0f228e59b924b875904ae3451c1f3c376bdb456ed13",
    suite: scopeSuite100,
  },
  {
    release: "v0.151.0",
    version: "1.1.0",
    digest: "sha256:8bf85f953924fb21768d27a9f88a672157eade01c8ac2c1ea04fadf350729422",
    suite: scopeSuite110,
  },
  {
    release: "v0.152.1",
    version: "1.1.1",
    digest: "sha256:e784216695504938cd27f8ecd6c65b0c6450fc8e3716769b96b12aab055a12c7",
    suite: scopeSuite111,
  },
];
const SCOPE_DIGESTS = SCOPE_SUITES.map(({ digest }) => digest);
const trust: Trust = { suites: trustedSuites(JSON.stringify(vectorSuites)), stores: new Set([VECTOR_STORE]) };

const read = (json: JsonValue, trusted = trust) =>
  readReport(new TextEncoder().encode(JSON.stringify(json)), trusted);
const problem = (changes: Change[], trusted = trust) => {
  const result = read(changedReport(changes), trusted);
  return "problem" in result ? result.problem : undefined;
};
const base = vectors.base_report as unknown as {
  cases: { id: string }[];
  evidence: { id: string }[];
  findings?: JsonValue[];
};

/** A report of a pass in which every case of one of Scope's own suites ran. */
function scopeReport({ version, digest, suite }: (typeof SCOPE_SUITES)[number]): JsonObject {
  const cases = suite.mandatory_cases.map(({ case_id, check }) => ({
    id: case_id,
    check,
    origin: "VERIFICATION_CASE_ORIGIN_SUITE",
    status: "VERIFICATION_CASE_STATUS_PASSED",
    viewport_width: case_id.startsWith("phone") ? 390 : 1440,
    viewport_height: 900,
  }));
  const evidence = suite.mandatory_cases.flatMap(({ case_id, evidence_kinds }) =>
    evidence_kinds.map((kind) => ({
      id: `${case_id}/${kind}`,
      kind,
      case_id,
      object: {
        store: VECTOR_STORE, key: `run/${case_id}/${kind}`, digest, size_bytes: "1", media_type: "text/plain",
      },
    })),
  );
  const report: JsonObject = {
    ...(changedReport([{ path: ["subject", "journeys_digest"] }]) as JsonObject),
    mandatory_cases: suite.mandatory_cases,
    cases,
    evidence,
    findings: [],
    missing_coverage: [
      { check: "source", reason: "MISSING_COVERAGE_REASON_SOURCE_UNAVAILABLE" },
      { check: "journeys", reason: "MISSING_COVERAGE_REASON_NOT_DECLARED" },
    ],
  };
  Object.assign(report.verifier as JsonObject, { suite_version: version, suite_digest: digest });
  return report;
}

describe("suites", () => {
  const parse = (suite: JsonValue) => fromJson(MicrofrontendVerificationSuiteSchema, suite);

  it.each(vectors.suites)("vector $id", ({ valid, suite }) => {
    expect(validSuite(parse(suite))).toBe(valid);
  });

  it.each(SCOPE_SUITES)("has the suite of Scope $release built in", ({ version, digest, suite }) => {
    const parsed = parse(suite);
    expect(validSuite(parsed)).toBe(true);
    expect([parsed.suiteVersion, parsed.suiteDigest]).toEqual([version, digest]);
    expect(parsed.mandatoryCases).toHaveLength(44);
    expect(parsed.sharedPackages).toEqual(["@voidable/ui", "@voidable/theme"]);
    expect(trustedSuites().get(digest)).toEqual(parsed);
  });

  it.each([undefined, "", " ", "[]"])("trusts only the built-in suites with the configuration %j", (config) => {
    expect([...trustedSuites(config).keys()]).toEqual(SCOPE_DIGESTS);
  });

  it("adds configured suites, also those that are built in", () => {
    const configured = [...vectorSuites, ...SCOPE_SUITES.map(({ suite }) => suite)];
    const digests = [...trustedSuites(JSON.stringify(configured)).keys()];
    expect(digests).toEqual([...SCOPE_DIGESTS, ...vectorSuites.map((suite) => suite.suite_digest)]);
  });

  it.each<[string, string]>([
    ["text that isn't JSON", "{"],
    ["an object", JSON.stringify(vectorSuites[0])],
    ["an unknown field", JSON.stringify([{ ...vectorSuites[0], extra: 1 }])],
    ...SCOPE_SUITES.map(({ version, digest }): [string, string] => [
      `another suite with the built-in digest of ${version}`,
      JSON.stringify([{ ...vectorSuites[0], suite_digest: digest }]),
    ]),
    ...vectors.suites.filter(({ valid }) => !valid).map(({ id, suite }): [string, string] => [id, JSON.stringify([suite])]),
  ])("refuses a configuration with %s", (_, config) => {
    expect(() => trustedSuites(config)).toThrow();
  });
});

describe("reports", () => {
  it.each(vectors.reports)("vector $id", ({ valid, outcome, changes }) => {
    const json = changedReport(changes);
    expect("report" in read(json)).toBe(valid);
    const report = parseReport(json);
    const derived = report && deriveOutcome(report, trust);
    expect(derived && "outcome" in derived ? VerificationOutcome[derived.outcome] : null).toBe(outcome);
  });

  it("keeps the exact text", () => {
    const text = ` ${JSON.stringify(vectors.base_report, null, 3)}\n`;
    expect(readReport(new TextEncoder().encode(text), trust)).toMatchObject({ text });
  });

  it("refuses times in the wrong order, down to the nanosecond", () => {
    const times = (started_at: string, finished_at: string): Change[] => [
      { path: ["environment", "started_at"], value: started_at },
      { path: ["environment", "finished_at"], value: finished_at },
    ];
    expect(problem(times("2026-12-29T04:00:00Z", "2026-12-29T04:00:00Z"))).toBeUndefined();
    expect(problem(times("2026-12-29T04:00:00.000000002Z", "2026-12-29T04:00:00.000000001Z"))).toMatch(/environment/);
  });

  it.each<[string, Change[], RegExp]>([
    ["an empty browser name", [{ path: ["environment", "browser_name"], value: "" }], /environment/],
    ["no start", [{ path: ["environment", "started_at"] }], /environment/],
    ["no shell version", [{ path: ["verifier", "shell_version"] }], /verifier/],
    ["an unspecified channel", [{ path: ["verifier", "shell_channel"] }], /verifier/],
    ["no run", [{ path: ["run"] }], /run/],
    ["a case without a status", [{ path: ["cases", 0, "status"] }], /case/],
    ["a case without an origin", [{ path: ["cases", 0, "origin"] }], /case/],
    ["an enum name that doesn't exist", [{ path: ["cases", 0, "status"], value: "MAYBE" }], /is not a/],
    ["an enum number in a list", [{ path: ["cases", 0, "color_scheme"], value: 99 }], /is not a/],
    ["an unknown field in a list", [{ path: ["cases", 0, "extra"], value: 1 }], /is not a/],
    [
      "evidence with the same ID",
      [{ path: ["evidence", 1, "id"], value: base.evidence[0]?.id ?? "" }],
      /evidence are not unique/,
    ],
    ["an absolute key", [{ path: ["evidence", 0, "object", "key"], value: "/a.png" }], /evidence is not valid/],
    ["a key with ..", [{ path: ["evidence", 0, "object", "key"], value: "a/../b.png" }], /evidence is not valid/],
    ["an unknown store", [{ path: ["evidence", 0, "object", "store"], value: "elsewhere" }], /unknown store/],
    [
      "a finding for an unknown case",
      [{ path: ["findings"], value: [{ kind: 2, code: "x", message: "x", case_id: "nope" }] }],
      /finding/,
    ],
    [
      "a finding with unknown evidence",
      [{ path: ["findings"], value: [{ kind: 2, code: "x", message: "x", evidence_ids: ["nope"] }] }],
      /finding/,
    ],
    [
      "a case that ran and is missing",
      [{
        path: ["missing_coverage", 0],
        value: { check: "source", case_id: base.cases[0]?.id ?? "", reason: "MISSING_COVERAGE_REASON_SOURCE_UNAVAILABLE" },
      }],
      /its case ran/,
    ],
    [
      "a shared package twice",
      [{ path: ["shared_packages"], value: [{ name: "@voidable/ui" }, { name: "@voidable/ui" }] }],
      /shared_packages/,
    ],
    [
      "a loaded copy without a version",
      [{ path: ["shared_packages", 0, "loaded"], value: [{}] }],
      /shared_packages/,
    ],
  ])("refuses %s", (_, changes, message) => {
    expect(problem(changes)).toMatch(message);
  });

  it("needs the store and the suite to be configured", () => {
    expect(problem([], { ...trust, stores: new Set() })).toMatch(/unknown store/);
    expect(problem([], { ...trust, suites: trustedSuites() })).toMatch(/trusted suite/);
  });

  const builtIn = { ...trust, suites: trustedSuites() };

  it.each(SCOPE_SUITES)("takes a complete report of suite $version, and not a pass without the phone", (scope) => {
    const report = scopeReport(scope);
    expect(read(report, builtIn)).toHaveProperty("report");
    report.cases = (report.cases as JsonObject[]).map((c) => ({ ...c, viewport_width: 1440 }));
    expect(read(report, builtIn)).toEqual({ problem: "outcome is not the one that follows from the report" });
  });

  it.each(SCOPE_SUITES)("takes a pass of suite $version that has visual suggestions", (scope) => {
    const report = scopeReport(scope);
    const [first] = report.cases as { id: string }[];
    report.findings = ["low_contrast", "focus_not_visible"].map((code) => ({
      kind: "VERIFICATION_FINDING_KIND_VISUAL_SUGGESTION",
      code,
      message: `Suggestion: ${code}`,
      case_id: first?.id ?? "",
    }));
    const parsed = parseReport(report);
    expect(parsed?.findings.map(({ kind, code }) => [kind, code])).toEqual([
      [VerificationFindingKind.VISUAL_SUGGESTION, "low_contrast"],
      [VerificationFindingKind.VISUAL_SUGGESTION, "focus_not_visible"],
    ]);
    expect(parsed && deriveOutcome(parsed, builtIn)).toEqual({ outcome: VerificationOutcome.PASSED });
    expect(read(report, builtIn)).toHaveProperty("report");
  });
});
