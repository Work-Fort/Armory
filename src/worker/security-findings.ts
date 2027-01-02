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

/** A name for programs as words, such as "runs_as_root". Any other stays, such as "CVE-2026-12345". */
const wordsOf = (code: string) =>
  /^[a-z][a-z0-9_]*$/.test(code) ? code.charAt(0).toUpperCase() + code.slice(1).replaceAll("_", " ").trimEnd() : code;

export function findingText({ code, component, severity }: SecurityScanFinding): FindingText {
  const isSmall = SMALL.includes(severity);
  const isKnown = isSmall || severity === SecurityScanSeverity.CRITICAL || severity === SecurityScanSeverity.HIGH;
  return {
    title: component === undefined ? wordsOf(code) : `${wordsOf(code)}: ${component}`,
    isSerious: !isSmall,
    prefix: isSmall ? "Small." : isKnown ? "Serious." : "Unknown.",
  };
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
