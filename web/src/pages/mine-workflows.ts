// SPDX-License-Identifier: Apache-2.0
import { html, nothing } from "lit";
import type { ListMyWorkflowSubmissionsResponse, WorkflowSubmission, WorkflowSubmissionResponse } from "../../../src/worker/workflow-wire";
import { fetchJson, query } from "../lib/api";
import { ListView, type ListState } from "../lib/list-view";
import { session } from "../lib/session";
import { appIcon, date, empty, failure, kindSwitch, publisherGate, statusState } from "../lib/view";

interface State extends ListState<ListMyWorkflowSubmissionsResponse> {
  /** The submission to withdraw, while the publisher confirms it. */
  withdrawing?: WorkflowSubmission | undefined;
  withdrawError?: string | undefined;
}

const PATH = "/api/v1/workflow-submissions";

export class MineWorkflowsPage extends ListView<ListMyWorkflowSubmissionsResponse, State> {
  protected state: State = {};

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = "My submissions | WorkFort Apps";
  }

  protected override async load(page?: number): Promise<void> {
    if (session.user && !session.user.isBlocked) await super.load(page);
  }

  protected fetchPage(page: number) {
    return fetchJson<ListMyWorkflowSubmissionsResponse>(`${PATH}/mine${query({ page, limit: 20 })}`, { signal: this.signal });
  }

  private readonly withdraw = () =>
    this.attempt(
      async () => {
        const id = this.state.withdrawing?.id ?? "";
        await fetchJson<WorkflowSubmissionResponse>(`${PATH}/${encodeURIComponent(id)}/withdraw`, { method: "POST" });
        this.set({ withdrawing: undefined, withdrawError: undefined });
        await this.load();
      },
      (withdrawError) => { this.set({ withdrawError }); },
    );

  protected override render() {
    const { withdrawing, withdrawError } = this.state;
    const close = () => { this.set({ withdrawing: undefined, withdrawError: undefined }); };
    return html`
      <void-page width="column">
        <void-page-head>
          <h1>My submissions</h1>
          <p>The workflows you submitted, and what the reviewers said.</p>
          <void-actions><void-button variant="filled"><a href="/submit/workflow">Share a workflow</a></void-button></void-actions>
        </void-page-head>
        ${kindSwitch("/my-submissions", "/my-submissions/workflows", "workflows")}
        ${publisherGate("Your submissions are listed here after you sign in.") ?? this.renderPage()}
        <void-dialog size="sm" ?open=${withdrawing !== undefined} @void-close=${close}>
          <void-dialog-title>Withdraw ${withdrawing?.workflow.label}?</void-dialog-title>
          <void-dialog-description>
            It leaves the review queue. A version that is already published stays in the catalog.
          </void-dialog-description>
          <void-dialog-body>${withdrawError === undefined ? nothing : failure(withdrawError)}</void-dialog-body>
          <void-dialog-actions>
            <void-button @click=${close}>Keep it</void-button>
            <void-button variant="filled" color="error" data-confirm @click=${() => void this.withdraw()}>Withdraw</void-button>
          </void-dialog-actions>
        </void-dialog>
      </void-page>`;
  }

  protected renderList({ items }: ListMyWorkflowSubmissionsResponse) {
    if (items.length === 0) return empty("No submissions yet", "Share a workflow to see its review here.");
    return html`<div class="submissions">${items.map((item) => this.renderItem(item))}</div>`;
  }

  private renderItem(item: WorkflowSubmission) {
    const { workflow, status } = item;
    const id = encodeURIComponent(item.id);
    return html`
      <article class="submission">
        ${appIcon(typeof workflow.icon_url === "string" ? workflow.icon_url : undefined)}
        <div class="submission-main">
          <h2>${workflow.label} <span class="muted">${workflow.version}</span></h2>
          <p class="muted">Revision ${item.revision} · submitted ${date(item.created_at)} · updated ${date(item.updated_at, { time: true })}</p>
          ${item.review_note
            ? html`<div class="review-note"><strong>Reviewer's note</strong><p class="prewrap">${item.review_note}</p></div>`
            : nothing}
        </div>
        <div class="submission-side">
          ${statusState(status)}
          <void-actions justify="end">
            ${status === "pending"
              ? html`
                <void-button size="sm"><a href=${`/submit/workflow?edit=${id}`}>Edit</a></void-button>
                <void-button size="sm" data-withdraw @click=${() => { this.set({ withdrawing: item }); }}>Withdraw</void-button>`
              : html`<void-button size="sm"><a href=${`/submit/workflow?from=${id}`}>
                  ${status === "approved" ? "Submit an update" : "Submit again"}</a></void-button>`}
          </void-actions>
        </div>
      </article>`;
  }
}

customElements.define("armory-mine-workflows", MineWorkflowsPage);
