// SPDX-License-Identifier: Apache-2.0
// What a security scan says to people: its findings in the approved words, and how long it
// counts. The web app uses this file too.
import { SecurityScanSeverity, type SecurityScanFinding } from "@workfort/proto";

/** Older than this, a result says too little about the problems that are known today. */
export const SCAN_MAX_AGE_DAYS = 30;

export const isOutOfDate = (scannedAt: string, now: number): boolean =>
  // Also if it isn't a time.
  !(Date.parse(scannedAt) >= now - SCAN_MAX_AGE_DAYS * 24 * 60 * 60 * 1000);

const SMALL: readonly SecurityScanSeverity[] = [SecurityScanSeverity.MEDIUM, SecurityScanSeverity.LOW, SecurityScanSeverity.INFO];

export interface FindingText {
  title: string;
  /** A severity that isn't known is never shown as harmless. */
  isSerious: boolean;
  prefix: "Serious." | "Small." | "Unknown.";
}

/** The approved titles of codes whose own words say too little. */
const TITLES: Readonly<Record<string, string>> = {
  asks_for_passwords: "An agent instruction asks for passwords",
  starts_alone: "An agent can start without a person",
  runs_as_root: "Runs as root",
};

/** A name for programs as words, such as "old_package". Any other stays, such as "CVE-2026-12345". */
const wordsOf = (code: string) =>
  Object.hasOwn(TITLES, code) ? (TITLES[code] ?? code) : /^(?!(?:cve|cwe|ghsa)_)[a-z][a-z0-9_]*$/.test(code) ? code.charAt(0).toUpperCase() + code.slice(1).replaceAll("_", " ").trimEnd() : code;

export function findingText({ code, component, severity }: SecurityScanFinding): FindingText {
  const isSmall = SMALL.includes(severity);
  const isKnown = isSmall || severity === SecurityScanSeverity.CRITICAL || severity === SecurityScanSeverity.HIGH;
  return {
    title: component === undefined ? wordsOf(code) : `${wordsOf(code)}: ${component}`,
    isSerious: !isSmall,
    prefix: isSmall ? "Small." : isKnown ? "Serious." : "Unknown.",
  };
}

/**
 * Where a finding in a workflow is, in words for everybody. Undefined if its summary names the
 * step already, or if there are no words for the place: a path says nothing to most people.
 */
export function placeText({ location = "", summary }: SecurityScanFinding, steps: readonly string[] = []): string | undefined {
  const [, index, rest = ""] = /^\/steps\/(\d{1,3})((?:\/.*)?)$/.exec(location) ?? [];
  if (index === undefined) return undefined;
  const number = String(Number(index) + 1);
  const name = steps[Number(index)];
  const isNamed = new RegExp(`\\bstep ${number}\\b`, "i").test(summary) || /\bstep ["“']?\p{Lu}/u.test(summary)
    || (name !== undefined && summary.toLowerCase().includes(`step ${name.toLowerCase()}`));
  if (isNamed) return undefined;
  return /\/prompt$/.test(rest) ? `Step ${number}, what agents are told` : `Step ${number}`;
}

/** A note lists at most this many. */
const NOTE_MAX = 20;

/** Why a submission was rejected, for its publisher: each serious finding, and what to do about it. */
export function rejectionNote(findings: readonly SecurityScanFinding[]): string {
  const serious = findings.filter((finding) => findingText(finding).isSerious).slice(0, NOTE_MAX);
  return [
    "A serious problem was found in this version",
    ...serious.map((finding) => {
      const { title, prefix } = findingText(finding);
      return [
        title,
        `${prefix} ${finding.summary}${finding.location === undefined ? "" : ` (${finding.location})`}`,
        ...(finding.remediation === undefined ? [] : [`What you can do: ${finding.remediation}`]),
      ].join("\n");
    }),
  ].join("\n\n");
}

const SUMMARY_MAX = 500;

export type AdvisoryFinding = Pick<SecurityScanFinding, "summary"> & { remediation?: string | null | undefined };

/** What an advisory says: what is wrong and what can be done. Both texts were checked for secrets when the report came in. */
export function advisorySummary({ summary, remediation }: AdvisoryFinding): string {
  const both = remediation ? `${summary}${/[.!?]$/.test(summary) ? "" : "."} ${remediation}` : summary;
  return Array.from(both).length <= SUMMARY_MAX ? both : summary;
}
