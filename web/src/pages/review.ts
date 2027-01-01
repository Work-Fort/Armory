// SPDX-License-Identifier: Apache-2.0
// One submission, compared with what is published, and the decision about it.
import { create } from "@bufbuild/protobuf";
import { html, nothing } from "lit";
import {
  ApproveSubmissionRequestSchema, GetAdminSubmissionResponseSchema, RejectSubmissionRequestSchema, SubmissionResponseSchema,
  toWireJson, type AdminSubmissionReview, type VerificationSummary,
} from "@workfort/proto";
import { ApiError, call } from "../lib/api";
import { diffApps, type DiffRow } from "../lib/diff";
import "../lib/verification-dialog";
import {
  backLink, appIcon, comparisonBadge, coverageLabels, date, failure, loading, outcomeBadge, statusState, valueOf, View,
} from "../lib/view";

interface State {
  review?: AdminSubmissionReview;
  error?: string | undefined;
  text: string;
  busy: boolean;
  /** Why the last decision was refused, or what was decided. */
  notice?: { color: "warning" | "error" | "success"; title: string; text: string } | undefined;
  /** The verification whose report is open. */
  report?: string | undefined;
}

/** These need an answer before an approval, so they are set apart from the list of changes. */
const PROMINENT: Partial<Record<string, string>> = {
  registry_owner_mismatch: "Registry owner does not match the submitter",
  previously_delisted: "This app was delisted before",
  verification_failed: "Verification failed",
  verification_inconclusive: "Verification was inconclusive",
  candidate_regression: "Candidate WorkFort regression",
};

export class ReviewPage extends View<State> {
  static override properties = { submission: { attribute: false } };
  /** The ID of the submission. */
  declare submission: string;
  protected state: State = { text: "", busy: false };

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = "Review | WorkFort Apps moderation";
    void this.load();
  }

  private get path(): string {
    return `/api/v1/admin/submissions/${encodeURIComponent(this.submission)}`;
  }

  private readonly load = () =>
    this.attempt(
      async () => {
        const { review } = await call(GetAdminSubmissionResponseSchema, this.path, { signal: this.signal });
        if (!review?.submission) throw new Error("The answer has no submission.");
        this.set({ review, error: undefined });
      },
      (error) => { this.set({ error }); },
    );

  /** The buttons are at the end of the page, and the notice is at its start. */
  private async showNotice(): Promise<void> {
    await this.updateComplete;
    this.querySelector("[data-notice]")?.scrollIntoView({ block: "center" });
  }

  /** Decides about the revision on the page, never about a newer one. */
  private async decide(decision: "approve" | "reject"): Promise<void> {
    const { review, text, busy } = this.state;
    const revision = review?.submission?.revision;
    if (revision === undefined || busy) return;
    this.set({ busy: true, notice: undefined });
    const message = text.trim();
    const json =
      decision === "approve"
        ? toWireJson(ApproveSubmissionRequestSchema, create(ApproveSubmissionRequestSchema, { revision, ...(message ? { note: message } : {}) }))
        : toWireJson(RejectSubmissionRequestSchema, create(RejectSubmissionRequestSchema, { revision, reason: message }));
    await this.attempt(
      async () => {
        await call(SubmissionResponseSchema, `${this.path}/${decision}`, { method: "POST", json });
        this.set({
          busy: false,
          notice: {
            color: "success",
            title: decision === "approve" ? `Revision ${String(revision)} is published` : `Revision ${String(revision)} is rejected`,
            text: decision === "approve" ? "The catalog can take a minute to follow." : "The publisher sees your reason.",
          },
        });
        await this.load();
        await this.showNotice();
      },
      (detail, error) => {
        const conflict = error instanceof ApiError && error.status === 409;
        const stale = conflict && error.code === "stale_revision";
        if (!conflict) {
          this.set({ busy: false, notice: { color: "error", title: "Nothing was decided", text: detail } });
          void this.showNotice();
          return;
        }
        // The buttons stay off until the page shows what the server has now.
        void this.load().then(() => {
          const now = this.state.review?.submission?.revision;
          this.set({
            busy: false,
            notice: {
              color: "warning",
              title: stale ? "The publisher changed this submission" : "Nothing was decided",
              text: stale
                ? `Revision ${String(revision)} was not ${decision === "approve" ? "approved" : "rejected"}. This page now shows revision ${String(now)}. Review it before you decide.`
                : detail,
            },
          });
          return this.showNotice();
        });
      },
    );
  }

  protected override render() {
    const { review, error, notice, report } = this.state;
    if (error !== undefined) return failure(error, () => void this.load());
    const submission = review?.submission;
    if (!review || !submission) return loading("the submission");
    const { publishedApp, warnings } = review;
    const { app } = submission;
    const rows = diffApps(publishedApp, app);
    const changed = rows.filter(({ change }) => change !== "same").length;
    const prominent = warnings.filter(({ code }) => PROMINENT[code] !== undefined);
    const others = warnings.filter(({ code }) => PROMINENT[code] === undefined && code !== "verification_missing");
    return html`
      <void-stack gap="group">
        <void-stack gap="inside">
          ${backLink("/admin", "All submissions")}
          <div class="review-head">
            ${appIcon(app?.iconUrl, "lg")}
            <div>
              <h2>${app?.label} <span class="muted">${app?.version}</span></h2>
              <p class="muted">
                Revision <strong data-revision>${submission.revision}</strong> by ${submission.submitterGithubLogin}
                (ID ${String(submission.submitterGithubId)}), updated ${date(submission.updatedAt, { time: true })}
              </p>
            </div>
            ${statusState(submission.status)}
          </div>
          ${notice ? html`
            <void-alert color=${notice.color} data-notice>
              <void-alert-title>${notice.title}</void-alert-title>
              <void-alert-description>${notice.text}</void-alert-description>
            </void-alert>` : nothing}
          ${prominent.map(({ code, message }) => html`
            <void-alert color="warning" variant="filled" data-warning=${code}>
              <void-alert-title>${PROMINENT[code]}</void-alert-title>
              <void-alert-description>${message}</void-alert-description>
            </void-alert>`)}
          ${others.length > 0 ? html`
            <void-alert color="caution" data-changes>
              <void-alert-title>Changes to what runs in a fort</void-alert-title>
              <void-alert-description><ul>${others.map(({ message }) => html`<li class="break">${message}</li>`)}</ul></void-alert-description>
            </void-alert>` : nothing}
          ${submission.note ? html`<div class="review-note"><strong>Publisher's note</strong><p class="prewrap">${submission.note}</p></div>` : nothing}
          ${submission.reviewNote ? html`<div class="review-note"><strong>Review note</strong><p class="prewrap">${submission.reviewNote}</p></div>` : nothing}
        </void-stack>

        ${this.renderVerification(review)}

        <void-section>
          <void-section-head>
            <h2>${publishedApp ? "Compared with the published version" : "New app"}</h2>
            <p>${publishedApp
              ? `${String(changed)} of ${String(rows.length)} fields differ. Fields that change what runs in a fort come first.`
              : "Nothing is published under this ID, so every field is new."}</p>
          </void-section-head>
          <void-table stack="48rem" aria-label="Manifest fields">
            <table class="diff">
              <thead><tr><th data-stack="title">Field</th>${publishedApp ? html`<th>Published</th>` : nothing}<th>Submitted</th></tr></thead>
              <tbody>${rows.map((row) => diffRow(row, review))}</tbody>
            </table>
          </void-table>
        </void-section>

        ${submission.status === "pending" ? this.renderDecision(submission.revision) : nothing}
      </void-stack>
      <armory-verification-dialog .verification=${report} @report-close=${() => { this.set({ report: undefined }); }}></armory-verification-dialog>`;
  }

  private renderVerification({ submission, verificationComparisons, warnings }: AdminSubmissionReview) {
    const revision = String(submission?.revision ?? "");
    const results = submission?.verifications ?? [];
    const missing = warnings.filter(({ code }) => code === "verification_missing");
    return html`
      <void-section data-verification>
        <void-section-head>
          <h2>Verification</h2>
          <p>${results.length === 0
            ? `No WorkFort verification results for revision ${revision} yet.`
            : `Latest WorkFort checks for revision ${revision}. Verification does not approve an app.`}</p>
        </void-section-head>
        ${missing.length > 0
          ? html`<ul class="verifications muted" data-missing>${missing.map(({ message }) => html`<li>${message}</li>`)}</ul>`
          : nothing}
        ${results.length > 0 ? html`
          <void-table stack="48rem" aria-label="Verification">
            <table>
              <thead><tr>
                <th data-stack="title">Platform</th><th>Channel</th><th>Result</th><th>WorkFort</th><th>Missing coverage</th><th>Recorded</th><th data-stack="actions">Report</th>
              </tr></thead>
              <tbody>${results.map((result) => html`
                <tr>
                  <td>${result.platform}</td>
                  <td>${result.shellChannel}</td>
                  <td>${outcomeBadge(result.outcome)}</td>
                  <td class="break">${result.shellVersion}</td>
                  <td class="break">${result.missingCoverageChecks.length > 0 ? coverageLabels(result.missingCoverageChecks) : "None"}</td>
                  <td>${date(result.createdAt, { time: true })}</td>
                  <td><void-button size="sm" data-report=${result.id} @click=${() => { this.set({ report: result.id }); }}>View report</void-button></td>
                </tr>`)}</tbody>
            </table>
          </void-table>` : nothing}
        ${verificationComparisons.length > 0 ? html`
          <div data-comparisons>
            <h3>Candidate shell checks</h3>
            <p class="muted">Advisory checks against upcoming WorkFort releases. Working apps stay published.</p>
            <void-table stack="48rem" aria-label="Candidate shell checks">
              <table>
                <thead><tr><th data-stack="title">Platform</th><th>Candidate</th><th>Baseline</th><th>Comparison</th></tr></thead>
                <tbody>${verificationComparisons.map(({ candidate, baseline, result }) => html`
                  <tr>
                    <td>${candidate?.platform}</td>
                    <td>${shellResult(candidate)}</td>
                    <td>${shellResult(baseline)}</td>
                    <td>${comparisonBadge(result)}</td>
                  </tr>`)}</tbody>
              </table>
            </void-table>
          </div>` : nothing}
      </void-section>`;
  }

  private renderDecision(revision: number) {
    const { text, busy, review } = this.state;
    const submission = review?.submission;
    const block = new URLSearchParams({ id: String(submission?.submitterGithubId ?? ""), login: submission?.submitterGithubLogin ?? "" });
    return html`
      <void-section gap="stack">
        <void-section-head><h2>Decide about revision ${revision}</h2></void-section-head>
        <void-field label="Note to the publisher">
          <void-textarea rows="3" maxlength="1000" data-decision-text .value=${text}
            @void-input=${(event: Event) => { this.set({ text: valueOf(event) }); }}></void-textarea>
          <void-field-helper>Required to reject. The publisher sees it</void-field-helper>
        </void-field>
        <void-actions>
          <void-button variant="filled" color="success" data-approve ?disabled=${busy} @click=${() => void this.decide("approve")}>
            Approve revision ${revision}
          </void-button>
          <void-button color="error" data-reject ?disabled=${busy || !text.trim()} @click=${() => void this.decide("reject")}>
            Reject revision ${revision}
          </void-button>
          <void-button variant="ghost"><a href=${`/admin/blocked?${block.toString()}`}>Block publisher…</a></void-button>
        </void-actions>
      </void-section>`;
  }
}

/** The outcome and the version of Scope that it is from. */
export const shellResult = (result: VerificationSummary | undefined) =>
  result ? html`<span class="pills">${outcomeBadge(result.outcome)}<span class="break">${result.shellVersion}</span></span>` : html`<span>–</span>`;

function diffRow({ field, before, after, change, critical }: DiffRow, { publishedApp, submission }: AdminSubmissionReview) {
  const value = (text: string | undefined, url: string | undefined) =>
    text === undefined
      ? html`<span class="muted">Not set</span>`
      : html`<span class="diff-value">${field === "icon" ? appIcon(url) : nothing}<span>${text === "" ? html`<span class="muted">Empty</span>` : text}</span></span>`;
  return html`
    <tr data-field=${field} data-change=${publishedApp ? change : "same"}>
      <td>
        <code>${field.split(/(?<=[._])/).map((part) => html`${part}<wbr />`)}</code>
        ${publishedApp && change !== "same"
          ? html` <void-badge size="sm" color=${critical ? "warning" : "info"}>${change}</void-badge>`
          : nothing}
      </td>
      ${publishedApp ? html`<td class="diff-before">${value(before, publishedApp.iconUrl)}</td>` : nothing}
      <td class="diff-after">${value(after, submission?.app?.iconUrl)}</td>
    </tr>`;
}

customElements.define("armory-review", ReviewPage);
