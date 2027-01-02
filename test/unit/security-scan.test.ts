// SPDX-License-Identifier: Apache-2.0
import type { JsonObject } from "@bufbuild/protobuf";
import { SecurityScanSeverity, SecurityScanStatus, type SecurityScanFinding } from "@workfort/proto";
import { describe, expect, it } from "vitest";
import { isPrivateHost } from "../../src/worker/private-hosts";
import { findingText, isOutOfDate, placeText, rejectionNote } from "../../src/worker/security-findings";
import { trustedPolicies } from "../../src/worker/security-policies";
import { readScanReport } from "../../src/worker/security-report";
import { secretProblem } from "../../src/worker/secrets";
import { morePolicies, scanVectors } from "../fixtures/security-scan-vectors";

const policies = trustedPolicies(morePolicies);
const now = Date.parse(scanVectors.now);
const bytesOf = (text: string) => new TextEncoder().encode(text);
const read = (bytes: Uint8Array) => readScanReport(bytes, policies, now);
const hex = (text = "") => Uint8Array.from(text.match(/../g) ?? [], (pair) => parseInt(pair, 16));

describe("the contract vectors of Proto", () => {
  it.each(scanVectors.report_cases)("report: $id", ({ base, changes, valid, status }) => {
    const report = structuredClone(scanVectors.base_reports[base]) as JsonObject;
    for (const { path, value } of changes) {
      const parent = path.slice(0, -1).reduce<unknown>((at, key) => (at as Record<string | number, unknown>)[key], report);
      const last = path.at(-1) ?? "";
      if (value !== undefined) (parent as Record<string | number, unknown>)[last] = value;
      else if (Array.isArray(parent)) parent.splice(Number(last), 1);
      else Reflect.deleteProperty(parent as object, last);
    }
    const result = read(bytesOf(JSON.stringify(report)));
    expect("report" in result, JSON.stringify("problem" in result ? result.problem : "")).toBe(valid);
    if ("report" in result) expect(SecurityScanStatus[result.report.status]).toBe(status);
  });

  it.each(scanVectors.encodings)("encoding: $id", ({ base, replace, with: text, with_hex, prefix_hex }) => {
    const valid = scanVectors.report_texts[base] ?? "";
    expect("report" in read(bytesOf(valid))).toBe(true);
    const [before = "", after = ""] = replace === undefined ? ["", valid] : valid.split(replace);
    const middle = prefix_hex !== undefined ? hex(prefix_hex) : with_hex !== undefined ? hex(with_hex) : bytesOf(text ?? "");
    expect(read(Uint8Array.from([...bytesOf(before), ...middle, ...bytesOf(after)]))).toHaveProperty("problem");
  });
});

it("trusts only policies that it can read", () => {
  expect([...trustedPolicies(undefined).keys()]).toEqual(["1.0.0"]);
  for (const config of ["{", "[]", '{"v1":{}}', '{"1.1.0":{"blocks":["SEVERE"],"needs":{}}}', JSON.stringify(scanVectors.policies)]) {
    expect(() => trustedPolicies(config), config).toThrow();
  }
});

it("refuses a finding that repeats the secret it is about", () => {
  const report = structuredClone(scanVectors.base_reports.workflow) as JsonObject & { findings: JsonObject[] };
  (report.findings[0] as JsonObject).summary = `The step has the token ghp_${"a1B2".repeat(9)}`;
  expect(read(bytesOf(JSON.stringify(report)))).toEqual({ problem: "a finding is not valid" });
});

it("knows when a result is too old", () => {
  expect(isOutOfDate("2026-12-31T00:00:00Z", now)).toBe(false);
  expect(isOutOfDate("2026-12-03T11:59:59Z", now)).toBe(true);
  expect(isOutOfDate("", now)).toBe(true);
});

describe("TestIsolatedScannerNoAuthority: addresses", () => {
  it.each([
    "127.0.0.1", "localhost", "a.localhost", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254",
    "100.64.0.1", "100.127.255.255", "[::1]", "[::]", "[fd7a:115c:a1e0::1]", "[fe80::1]", "[::ffff:10.0.0.1]", "[2002:a00:1::]",
    "metadata.google.internal", "printer.local", "0x7f.1", "2130706433", "127.0.0.1.",
  ])("%s is private", (host) => {
    expect(isPrivateHost(new URL(`https://${host}/`).hostname)).toBe(true);
  });

  it.each(["example.com", "8.8.8.8", "100.63.255.255", "100.128.0.1", "172.32.0.1", "[2606:4700::1111]", "localhost.example.com", "internal.example.com"])(
    "%s is public", (host) => { expect(isPrivateHost(new URL(`https://${host}/`).hostname)).toBe(false); });
});

it("finds secrets by their form", () => {
  for (const text of [
    `sfk_${"a1B2c3D4".repeat(5)}`, `flk_${"a1B2c3D4".repeat(5)}`, "-----BEGIN OPENSSH PRIVATE KEY-----", "-----BEGIN CERTIFICATE-----",
    `ghp_${"a1B2".repeat(9)}`, `AKIA${"ABCD1234".repeat(2)}`, `Authorization: Bearer ${"a1B2c3D4".repeat(5)}`,
  ]) expect(secretProblem(text), text).toBeDefined();
  for (const text of ["Keeps your API keys", "Add a bearer token in the settings", "sfk_ and flk_ are prefixes"]) {
    expect(secretProblem(text), text).toBeUndefined();
  }
});

it("names a finding by its approved title, its words or its ID", () => {
  const titleOf = (code: string) => findingText({ code, severity: SecurityScanSeverity.LOW } as SecurityScanFinding).title;
  expect([
    "asks_for_passwords", "starts_alone", "runs_as_root", "old_package", "CVE-2026-1234", "GHSA-abcd-1234-wxyz", "CWE-79", "constructor", "cve_2026_1234",
  ].map(titleOf)).toEqual([
    "An agent instruction asks for passwords", "An agent can start without a person", "Runs as root", "Old package",
    "CVE-2026-1234", "GHSA-abcd-1234-wxyz", "CWE-79", "Constructor", "cve_2026_1234",
  ]);
});

it.each([
  ["/steps/1/prompt", "It asks for a password.", "Step 2, what agents are told"],
  ["/steps/1/timed_wake/prompt", "It asks for a password.", "Step 2, what agents are told"],
  ["/steps/0", "It has no rule.", "Step 1"],
  // The sentence says it already.
  ["/steps/1/prompt", "At the step Tests, the agent is told to copy it.", undefined],
  ["/steps/1/prompt", "In step 2, the agent is told to copy it.", undefined],
  ["/steps/1/prompt", "At the step go live, the agent is told to copy it.", undefined],
  // Another step.
  ["/steps/1/prompt", "As in step 20.", "Step 2, what agents are told"],
  // There are no words for these.
  ["/hooks/3/text", "It asks for a password.", undefined],
  ["/usr/lib/libssl.so.3", "It can crash.", undefined],
  [undefined, "It can crash.", undefined],
])("says where a finding is for everybody: %s, %s", (location, summary, expected) => {
  expect(placeText({ location, summary } as SecurityScanFinding, ["Build", "Go live"])).toBe(expected);
});

it("says what was found in the approved words", () => {
  const finding = (change: Partial<SecurityScanFinding>) =>
    ({ code: "runs_as_root", category: "config", severity: SecurityScanSeverity.HIGH, summary: "It starts as root.", ...change }) as SecurityScanFinding;
  expect(findingText(finding({}))).toEqual({ title: "Runs as root", isSerious: true, prefix: "Serious." });
  expect(findingText(finding({ code: "CVE-2026-1", component: "openssl@3", severity: SecurityScanSeverity.LOW })))
    .toEqual({ title: "CVE-2026-1: openssl@3", isSerious: false, prefix: "Small." });
  const later = JSON.parse("99") as SecurityScanSeverity;
  expect(findingText(finding({ severity: later }))).toEqual({ title: "Runs as root", isSerious: true, prefix: "Unknown." });
  expect(rejectionNote([
    finding({ location: "/Dockerfile", remediation: "Set another user." }), finding({ code: "other", severity: SecurityScanSeverity.LOW }),
  ])).toBe("A serious problem was found in this version\n\nRuns as root\nSerious. It starts as root. (/Dockerfile)\nWhat you can do: Set another user.");
});
