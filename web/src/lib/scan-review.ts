// SPDX-License-Identifier: Apache-2.0
// The security scan on the page of a submission, for its moderation.
import { html, nothing } from "lit";
import { CatalogSecurityScanSchema, type CatalogSecurityScan } from "@workfort/proto";
import { ApiError, call } from "./api";
import { checkAlert, checkLabel, findingList } from "./security-check";
import { date } from "./view";

/** The scan of the submission at the path, or undefined if there is none. */
export async function loadScan(path: string, signal: AbortSignal): Promise<CatalogSecurityScan | undefined> {
  try {
    return await call(CatalogSecurityScanSchema, `${path}/security-scan`, { signal });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return undefined;
    throw error;
  }
}

const isBlocking = (scan: CatalogSecurityScan | undefined) => scan?.status === "failed" && !scan.waived;

/**
 * Whether an exception can be made: to publish a submission, also one that its scan got rejected,
 * or to let what is published be added again.
 */
export const canExcept = (scan: CatalogSecurityScan | undefined, status: string | undefined) =>
  isBlocking(scan) && (status === "pending" || status === "approved" || status === "rejected");

/** `exception` is the field for its reason. */
export const scanSection = (scan: CatalogSecurityScan | undefined, exception: unknown) => html`
  <void-section data-scan>
    <void-section-head><h2>Security scan</h2></void-section-head>
    <void-stack gap="inside">
      <void-description-list class="facts">
        <dl>
          <div><dt>Security check</dt><dd>${checkLabel(scan)}</dd></div>
          ${scan ? html`
            <div><dt>Checked</dt><dd>${date(scan.scannedAt, { time: true })}</dd></div>
            <div><dt>Scanner</dt><dd>${scan.scannerVersion}</dd></div>
            <div><dt>Policy</dt><dd>${scan.policyVersion}</dd></div>
            <div><dt>Database</dt><dd>${scan.dbVersion}</dd></div>
            ${scan.missingCoverage.length > 0 ? html`<div><dt>Missing coverage</dt><dd>${scan.missingCoverage.join(", ")}</dd></div>` : nothing}`
          : nothing}
        </dl>
      </void-description-list>
      ${scan?.waived ? checkAlert(scan) : nothing}
      ${scan && scan.findings.length > 0 ? findingList(scan.findings) : nothing}
      ${exception}
    </void-stack>
  </void-section>`;
