// SPDX-License-Identifier: Apache-2.0
// The report of one verification. Nothing of it is shown unless its bytes have the
// digest in Armory's record, and its text is untrusted, so it is only ever text.
import { fromJson, type JsonValue } from "@bufbuild/protobuf";
import { html, nothing } from "lit";
import {
  EvidenceDownloadUrlResponseSchema, GetVerificationResponseSchema, MicrofrontendVerificationReportSchema,
  VerificationFindingKind, type GetVerificationResponse, type MicrofrontendVerificationReport,
} from "@workfort/proto";
import { ApiError, call } from "./api";
import { coverageLabel, failure, loading, View } from "./view";

const FINDING_LABELS: Partial<Record<VerificationFindingKind, string>> = {
  [VerificationFindingKind.REPEATABLE_FAILURE]: "Failure",
  [VerificationFindingKind.VERSION_WARNING]: "Version warning",
  [VerificationFindingKind.COMPONENT_DIAGNOSTIC]: "Component warning",
  [VerificationFindingKind.VISUAL_SUGGESTION]: "Visual note",
};

const NOT_VERIFIED = "This report could not be verified.";

export interface VerifiedReport {
  report: MicrofrontendVerificationReport;
  /** The exact text of its bytes. */
  text: string;
  platform: string;
  channel: string;
}

/** The report in a response, or undefined if it isn't provably the one that Armory recorded. */
export async function verifiedReport(response: GetVerificationResponse): Promise<VerifiedReport | undefined> {
  const { verification, report: bytes } = response;
  if (verification?.reportType !== MicrofrontendVerificationReportSchema.typeName || !bytes?.length) return undefined;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  const digest = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (verification.reportDigest !== `sha256:${digest}`) return undefined;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const report = fromJson(MicrofrontendVerificationReportSchema, JSON.parse(text) as JsonValue);
    const { subject, verifier, findings } = report;
    if (report.schemaVersion !== 1 || subject?.artifact.case !== "image" || !verifier) return undefined;
    // JSON can also have the number of a kind that doesn't exist.
    if (findings.some(({ kind }) => FINDING_LABELS[kind] === undefined)) return undefined;
    return { report, text, platform: subject.artifact.value.platform, channel: verification.shellChannel };
  } catch {
    return undefined;
  }
}

interface State {
  shown?: VerifiedReport | undefined;
  error?: string | undefined;
  /** Whether trying again can help. */
  retry: boolean;
  /** What went wrong with the evidence that was opened last. */
  evidenceError?: { id: string; message: string } | undefined;
}

/** Shows the report of `verification`, a VerificationRecord.id, while it is set. Fires "report-close". */
export class VerificationDialog extends View<State> {
  static override properties = { verification: { attribute: false } };
  declare verification: string | undefined;
  protected state: State = { retry: false };

  protected override willUpdate(changed: Map<PropertyKey, unknown>): void {
    if (!changed.has("verification")) return;
    this.state = { retry: false };
    if (this.verification !== undefined) void this.load();
  }

  private readonly load = async () => {
    const id = this.verification ?? "";
    /** Sets the state unless another report was opened meanwhile. */
    const set = (change: Partial<State>) => {
      if (this.verification === id) this.set(change);
    };
    set({ error: undefined });
    await this.attempt(
      async () => {
        const path = `/api/v1/verifications/${encodeURIComponent(id)}`;
        const shown = await verifiedReport(await call(GetVerificationResponseSchema, path, { signal: this.signal }));
        set(shown ? { shown } : { error: NOT_VERIFIED, retry: false });
      },
      (message, error) => {
        const isCorrupt = error instanceof ApiError && error.code === "report_corrupt";
        set(isCorrupt ? { error: NOT_VERIFIED, retry: false } : { error: message, retry: true });
      },
    );
  };

  /** Asks for a link only now, and keeps it nowhere: it is a secret while it works. */
  private async openEvidence(evidenceId: string): Promise<void> {
    const id = this.verification ?? "";
    this.set({ evidenceError: undefined });
    await this.attempt(
      async () => {
        const path = `/api/v1/verifications/${encodeURIComponent(id)}/evidence/${encodeURIComponent(evidenceId)}/url`;
        const { url } = await call(EvidenceDownloadUrlResponseSchema, path, { method: "POST", signal: this.signal });
        if (!url.startsWith("https://")) throw new Error("The answer has no link.");
        if (this.verification === id) window.open(url, "_blank", "noopener,noreferrer");
      },
      (message, error) => {
        if (this.verification !== id) return;
        const isUnavailable = error instanceof ApiError && error.status === 409;
        this.set({
          evidenceError: { id: evidenceId, message: isUnavailable ? "Evidence links are not enabled for this run." : message },
        });
      },
    );
  }

  private readonly close = () => {
    this.dispatchEvent(new CustomEvent("report-close"));
  };

  protected override render() {
    const { shown, error, retry } = this.state;
    const verifier = shown?.report.verifier;
    return html`
      <void-dialog size="lg" ?open=${this.verification !== undefined} @void-close=${this.close}>
        <void-dialog-title>Verification report</void-dialog-title>
        ${shown ? html`<void-dialog-description data-summary>${
          `${shown.platform} · WorkFort ${verifier?.shellVersion ?? ""} (${shown.channel}) · Suite ${verifier?.suiteVersion ?? ""}`
        }</void-dialog-description>` : nothing}
        <void-dialog-body>
          ${error !== undefined
            ? failure(error, retry ? () => void this.load() : undefined)
            : shown
              ? this.renderReport(shown)
              : this.verification === undefined ? nothing : loading("the report")}
        </void-dialog-body>
        <void-dialog-actions><void-button data-close @click=${this.close}>Close</void-button></void-dialog-actions>
      </void-dialog>`;
  }

  private renderReport({ report, text }: VerifiedReport) {
    const { missingCoverage, findings, evidence } = report;
    const { evidenceError } = this.state;
    return html`
      <div class="report">
        ${missingCoverage.length > 0 ? html`
          <section data-section="coverage">
            <h3>Not covered</h3>
            <ul>${missingCoverage.map(({ check, detail }) => html`
              <li>${coverageLabel(check)}${detail ? html`<div class="muted prewrap">${detail}</div>` : nothing}</li>`)}
            </ul>
          </section>` : nothing}
        ${findings.length > 0 ? html`
          <section data-section="findings">
            <h3>Findings</h3>
            <ul>${findings.map(({ kind, code, message }) => html`
              <li><strong>${FINDING_LABELS[kind]}</strong> <code>${code}</code><div class="prewrap">${message}</div></li>`)}
            </ul>
          </section>` : nothing}
        ${evidence.length > 0 ? html`
          <section data-section="evidence">
            <h3>Evidence</h3>
            <ul>${evidence.map(({ id, kind, caseId }) => html`
              <li>
                <div class="evidence">
                  <span class="break">${`${kind}${caseId ? ` (${caseId})` : ""}`}</span>
                  <void-button size="sm" data-evidence=${id} @click=${() => void this.openEvidence(id)}>Open</void-button>
                </div>
                <div role="status" class="muted">${evidenceError?.id === id ? evidenceError.message : nothing}</div>
              </li>`)}
            </ul>
          </section>` : nothing}
        <details>
          <summary>Show raw report</summary>
          <void-code aria-label="Verification report"><pre><code data-raw>${text}</code></pre></void-code>
        </details>
      </div>`;
  }
}

customElements.define("armory-verification-dialog", VerificationDialog);
