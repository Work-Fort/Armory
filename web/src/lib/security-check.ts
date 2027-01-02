// SPDX-License-Identifier: Apache-2.0
// What the security check of an app or a workflow says, in the approved words. They never say
// more than the check did: not that something has no problems, and not that a person looked at it.
import { html, nothing, svg } from "lit";
import type { CatalogSecurityScan, SecurityScanFinding } from "@workfort/proto";
import { findingText, isOutOfDate, placeText } from "../../../src/worker/security-findings";
import { date } from "./view";
import { sign } from "./workflow-views";

type Scan = CatalogSecurityScan | undefined;
type Tone = "good" | "bad" | "caution" | "muted";

const PASSED: Record<string, string> = { passed: "Passed", advisories: "Passed with notes" };

/** The result as one of the seven labels. A status that this page doesn't know is no pass. */
export function checkResult(scan: Scan, now = Date.now()): { label: string; tone: Tone } {
  if (!scan) return { label: "Not checked yet", tone: "muted" };
  if (scan.installsPaused) return { label: "Problem found", tone: "bad" };
  if (scan.waived) return { label: "Allowed with a known problem", tone: "caution" };
  if (scan.status === "failed") return { label: "Problem found", tone: "bad" };
  const passed = Object.hasOwn(PASSED, scan.status) ? PASSED[scan.status] : undefined;
  if (passed === undefined) return { label: "Check did not finish", tone: "muted" };
  return isOutOfDate(scan.scannedAt, now) ? { label: "Check is out of date", tone: "muted" } : { label: passed, tone: "good" };
}

const MARKS: Record<Tone, ReturnType<typeof svg>> = {
  good: svg`<path d="m9 12 2.2 2.2 4.1-4.2" />`,
  bad: svg`<path d="M12 8v4.5M12 15.8h.01" />`,
  caution: svg`<path d="M12 8v4.5M12 15.8h.01" />`,
  muted: svg`<path d="M9 12h6" />`,
};

/** The result as a shield and the words. */
export function checkLabel(scan: Scan) {
  const { label, tone } = checkResult(scan);
  return html`<span class="check" data-check=${tone}>
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M12 3 5 5.5V11c0 4.5 2.9 8 7 10 4.1-2 7-5.5 7-10V5.5L12 3Z" />${MARKS[tone]}
    </svg>${label}</span>`;
}

/** The rows of the facts: the result, and when it was made. */
export const checkFacts = (scan: Scan) => html`
  <div><dt>Security check</dt><dd>${checkLabel(scan)}</dd></div>
  ${scan ? html`<div><dt>Checked</dt><dd>${date(scan.scannedAt, { time: true })}</dd></div>` : nothing}`;

/** What everyone must see first: that adding it is paused, or that the store made an exception. */
export function checkAlert(scan: Scan) {
  const { tone } = checkResult(scan);
  if (tone === "bad") {
    return html`<void-alert color="error" data-security-alert>
      <void-alert-title>A serious problem was found in this version</void-alert-title>
      <void-alert-description>${scan?.installsPaused
        ? "Adding this version is paused until the problem is fixed."
        : "You can still add this version. Read below what was found."}</void-alert-description>
    </void-alert>`;
  }
  if (tone !== "caution") return nothing;
  return html`<void-alert color="warning" data-security-alert>
    <void-alert-title>Allowed with a known problem</void-alert-title>
    <void-alert-description>
      <p>The store made an exception.</p>
      ${scan?.waiverDisclosure ? html`<p class="prewrap">${scan.waiverDisclosure}</p>` : nothing}
    </void-alert-description>
  </void-alert>`;
}

/** What to show instead of how to add something, while that is paused. */
export const pausedText = () => html`<p class="install-text" data-paused>Paused until the problem is fixed.</p>`;

/** Where a finding is, in the form that a page shows. Undefined to leave it out. */
type Place = (finding: SecurityScanFinding) => string | undefined;

function findingItem(finding: SecurityScanFinding, placeOf: Place) {
  const { title, isSerious, prefix } = findingText(finding);
  const { summary, remediation } = finding;
  const place = placeOf(finding);
  return html`
    <li data-finding=${isSerious ? "serious" : "small"}>
      ${sign("warning")}
      <div>
        <strong>${title}</strong>
        <p class="muted">${prefix} ${summary}${place === undefined ? nothing : html` <span data-location>(${place})</span>`}</p>
        ${remediation === undefined ? nothing : html`<p><span class="muted">What you can do:</span> ${remediation}</p>`}
      </div>
    </li>`;
}

export const findingList = (findings: readonly SecurityScanFinding[], placeOf: Place) =>
  html`<ul class="ruled">${findings.map((finding) => findingItem(finding, placeOf))}</ul>`;

/** What was found, for the page of an app or a workflow. Nothing if there is nothing to list. `steps` are the names of a workflow's. */
export const checkFindings = (scan: Scan, steps: readonly string[] = []) => scan && scan.findings.length > 0 ? html`
  <void-section data-findings>
    <void-section-head><h2>What the security check found</h2></void-section-head>
    ${findingList(scan.findings, (finding) => placeText(finding, steps))}
  </void-section>` : nothing;
