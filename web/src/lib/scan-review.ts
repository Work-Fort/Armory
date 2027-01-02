// SPDX-License-Identifier: Apache-2.0
// The security scan on the page of a submission, for its moderation.
import { html, nothing } from "lit";
import type { CatalogSecurityScan } from "@workfort/proto";
import { checkAlert, checkLabel, findingList } from "./security-check";
import { date } from "./view";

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
            <div><dt>Scanner version</dt><dd>${scan.scannerVersion}</dd></div>
            <div><dt>Rules version</dt><dd>${scan.policyVersion}</dd></div>
            <div><dt>Known problems as of</dt><dd>${Number.isNaN(Date.parse(scan.dbVersion)) ? scan.dbVersion : date(scan.dbVersion, { time: true })}</dd></div>
            ${scan.missingCoverage.length > 0 ? html`<div><dt>Not checked</dt><dd>${scan.missingCoverage.join(", ")}</dd></div>` : nothing}`
          : nothing}
        </dl>
      </void-description-list>
      ${scan?.waived ? checkAlert(scan) : nothing}
      ${scan && scan.findings.length > 0 ? findingList(scan.findings, ({ location }) => location) : nothing}
      ${exception}
    </void-stack>
  </void-section>`;
