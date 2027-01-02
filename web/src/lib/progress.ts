// SPDX-License-Identifier: Apache-2.0
// How far a workflow is after its publisher sent it, in the approved words. They never say that a
// person looks at it, and never more about the security check than that it passed.
import type { CatalogSecurityScan, SecurityScanFinding, WorkflowSubmission } from "@workfort/proto";
import { findingText } from "../../../src/worker/security-findings";

export type Mark = "done" | "running" | "problem" | "waiting";

export interface Stage {
  name: "Sent" | "Security check" | "Review" | "In the store";
  mark: Mark;
  /** A text, or the time at which it happened. */
  text?: string;
  at?: string;
}

const serious = (scan: CatalogSecurityScan | undefined): SecurityScanFinding[] =>
  (scan?.findings ?? []).filter((finding) => findingText(finding).isSerious);

const isProblem = (scan: CatalogSecurityScan | undefined): boolean =>
  scan !== undefined && !scan.waived && (scan.status === "failed" || scan.installsPaused);

function checkStage({ status, securityScan: scan }: WorkflowSubmission): Stage {
  const stage = (mark: Mark, text: string): Stage => ({ name: "Security check", mark, text });
  if (isProblem(scan)) {
    const count = Math.max(1, serious(scan).length);
    return stage("problem", count === 1 ? "1 problem" : `${String(count)} problems`);
  }
  if (scan?.waived) return stage("done", "Allowed with a known problem");
  if (scan?.status === "passed" || scan?.status === "advisories") return stage("done", "Passed");
  if (status !== "pending") return stage("waiting", "Not started");
  return scan ? stage("waiting", "Check did not finish") : stage("running", "Running");
}

function reviewStage(submission: WorkflowSubmission, check: Stage): Stage {
  const stage = (mark: Mark, text: string): Stage => ({ name: "Review", mark, text });
  if (submission.status === "approved") return stage("done", "Passed");
  if (check.mark === "problem") return stage("waiting", "Not started");
  if (submission.status === "rejected") return stage("problem", "Not accepted");
  if (submission.status !== "pending") return stage("waiting", "Not started");
  if (check.mark === "running") return stage("waiting", "WorkFort will review it");
  return check.mark === "done" ? stage("running", "Running") : stage("waiting", "Not finished yet");
}

export function stagesOf(submission: WorkflowSubmission): Stage[] {
  const check = checkStage(submission);
  return [
    { name: "Sent", mark: "done", at: submission.createdAt },
    check,
    reviewStage(submission, check),
    submission.status === "approved"
      ? { name: "In the store", mark: "done", at: submission.updatedAt }
      : { name: "In the store", mark: "waiting", text: "Not yet" },
  ];
}

/** Why it can't get into the store, and what to do about it. Undefined if nothing is wrong. */
export function problemOf({ status, securityScan: scan, reviewNote }: WorkflowSubmission): { title: string; texts: string[] } | undefined {
  if (status !== "pending" && status !== "rejected") return undefined;
  if (isProblem(scan)) {
    const texts = serious(scan).map(({ summary, remediation }) =>
      [summary, remediation].filter((text) => text).map((text) => (/[.!?]$/.test(text ?? "") ? text : `${text ?? ""}.`)).join(" "));
    return { title: "Problem found", texts: texts.length > 0 ? texts : reviewNote ? [reviewNote] : [] };
  }
  return status === "rejected" ? { title: "Not accepted", texts: reviewNote ? [reviewNote] : [] } : undefined;
}
