// SPDX-License-Identifier: Apache-2.0
import { html, nothing } from "lit";
import { ListMySubmissionsResponseSchema, SubmissionResponseSchema, type ListMySubmissionsResponse, type Submission } from "@workfort/proto";
import { call, query } from "../lib/api";
import { session } from "../lib/session";
import "../lib/verification-dialog";
import {
  appIcon, coverageLabels, date, empty, failure, kindSwitch, loading, outcomeBadge, pager, publisherGate, statusState, View,
} from "../lib/view";

interface State {
  list?: ListMySubmissionsResponse;
  page: number;
  error?: string | undefined;
  /** The submission to withdraw, while the publisher confirms it. */
  withdrawing?: Submission | undefined;
  withdrawError?: string | undefined;
  /** The verification whose report is open. */
  report?: string | undefined;
}

export class MinePage extends View<State> {
  protected state: State = { page: 1 };

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = "My submissions | WorkFort Apps";
    void this.load(1);
  }

  private async load(page: number): Promise<void> {
    if (!session.user || session.user.isBlocked) return;
    this.set({ page, error: undefined });
    await this.attempt(
      async () => {
        const path = `/api/v1/submissions/mine${query({ page, limit: 20 })}`;
        this.set({ list: await call(ListMySubmissionsResponseSchema, path, { signal: this.signal }) });
      },
      (error) => { this.set({ error }); },
    );
  }

  private readonly withdraw = () =>
    this.attempt(
      async () => {
        const id = this.state.withdrawing?.id ?? "";
        await call(SubmissionResponseSchema, `/api/v1/submissions/${encodeURIComponent(id)}/withdraw`, { method: "POST" });
        this.set({ withdrawing: undefined, withdrawError: undefined });
        await this.load(this.state.page);
      },
      (withdrawError) => { this.set({ withdrawError }); },
    );

  protected override render() {
    const { list, error, page, withdrawing, withdrawError, report } = this.state;
    const close = () => { this.set({ withdrawing: undefined, withdrawError: undefined }); };
    return html`
      <void-page width="column">
        <void-page-head>
          <h1>My submissions</h1>
          <p>The apps you submitted, and what the reviewers said.</p>
          <void-actions><void-button variant="filled"><a href="/submit">Submit an app</a></void-button></void-actions>
        </void-page-head>
        ${kindSwitch("/my-submissions", "/my-submissions/workflows", "apps")}
        ${publisherGate("Your submissions are listed here after you sign in.") ??
        (error !== undefined
          ? failure(error, () => void this.load(page))
          : !list
            ? loading("your submissions")
            : list.items.length === 0
              ? empty("No submissions yet", "Submit an app to see its review here.")
              : html`
                <div class="submissions">${list.items.map((item) => this.renderItem(item))}</div>
                ${pager(list, (next) => void this.load(next))}`)}
        <void-dialog size="sm" ?open=${withdrawing !== undefined} @void-close=${close}>
          <void-dialog-title>Withdraw ${withdrawing?.app?.label}?</void-dialog-title>
          <void-dialog-description>
            It leaves the review queue. A version that is already published stays in the catalog.
          </void-dialog-description>
          <void-dialog-body>${withdrawError === undefined ? nothing : failure(withdrawError)}</void-dialog-body>
          <void-dialog-actions>
            <void-button @click=${close}>Keep it</void-button>
            <void-button variant="filled" color="error" data-confirm @click=${() => void this.withdraw()}>Withdraw</void-button>
          </void-dialog-actions>
        </void-dialog>
        <armory-verification-dialog .verification=${report} @report-close=${() => { this.set({ report: undefined }); }}></armory-verification-dialog>
      </void-page>`;
  }

  private renderItem(item: Submission) {
    const { app, status } = item;
    const pending = status === "pending";
    return html`
      <article class="submission">
        ${appIcon(app?.iconUrl)}
        <div class="submission-main">
          <h2>${app?.label} <span class="muted">${app?.version}</span></h2>
          <p class="muted">Revision ${item.revision} · submitted ${date(item.createdAt)} · updated ${date(item.updatedAt, { time: true })}</p>
          ${item.reviewNote
            ? html`<div class="review-note"><strong>Reviewer's note</strong><p class="prewrap">${item.reviewNote}</p></div>`
            : nothing}
          ${item.verifications.length > 0
            ? html`<ul class="verifications" data-verifications>${item.verifications.map((result) => html`
                <li>
                  <span class="pills">
                    <span>${result.platform}</span><span>${result.shellChannel}</span>${outcomeBadge(result.outcome)}
                    <void-button size="sm" data-report=${result.id} @click=${() => { this.set({ report: result.id }); }}>View report</void-button>
                  </span>
                  ${result.missingCoverageChecks.length > 0
                    ? html`<div class="muted">${`Not covered: ${coverageLabels(result.missingCoverageChecks)}`}</div>`
                    : nothing}
                </li>`)}</ul>`
            : nothing}
        </div>
        <div class="submission-side">
          ${statusState(status)}
          <void-actions justify="end">
            ${pending
              ? html`
                <void-button size="sm"><a href=${`/submit?edit=${encodeURIComponent(item.id)}`}>Edit</a></void-button>
                <void-button size="sm" data-withdraw @click=${() => { this.set({ withdrawing: item }); }}>Withdraw</void-button>`
              : html`<void-button size="sm"><a href=${`/submit?from=${encodeURIComponent(item.id)}`}>
                  ${status === "approved" ? "Submit an update" : "Submit again"}</a></void-button>`}
          </void-actions>
        </div>
      </article>`;
  }
}

customElements.define("armory-mine", MinePage);
