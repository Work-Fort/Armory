// SPDX-License-Identifier: Apache-2.0
// What happens with a workflow after its publisher sent it. Only they can open it.
import { html, nothing, svg } from "lit";
import { WorkflowSubmissionResponseSchema, type WorkflowBundle, type WorkflowSubmission } from "@workfort/proto";
import { ApiError, call } from "../lib/api";
import { problemOf, stagesOf, type Mark } from "../lib/progress";
import { navigate } from "../lib/router";
import { session } from "../lib/session";
import { backLink, dayTime, empty, failure, loading, publisherGate, View } from "../lib/view";
import { withdrawDialog, withdrawWorkflow } from "../lib/withdraw";
import { ALL_PARTS, partOf, partRows } from "../lib/workflow-views";
import { readBundle } from "../../../src/worker/workflow-bundle";

/** How often to ask again while something is still to happen. */
const REFRESH_MS = 30_000;
const LIST = "/my-submissions/workflows";

interface State {
  sent?: WorkflowSubmission;
  bundle?: WorkflowBundle | undefined;
  error?: string | undefined;
  missing?: boolean;
  withdrawing: boolean;
  withdrawError?: string | undefined;
}

const MARKS: Record<Mark, ReturnType<typeof svg>> = {
  done: svg`<path d="m8.5 12.2 2.4 2.4 4.6-4.8" />`,
  running: svg`<circle cx="12" cy="12" r="3.5" fill="currentColor" stroke="none" />`,
  problem: svg`<path d="m9.2 9.2 5.6 5.6M14.8 9.2l-5.6 5.6" />`,
  waiting: svg``,
};

export class SentWorkflowPage extends View<State> {
  static override properties = { submission: {}, view: {} };
  /** The ID of the submission. */
  declare submission: string;
  /** "sent" for what was sent, a part of that, or "" for the progress. */
  declare view: string;
  protected state: State = { withdrawing: false };
  private timer: ReturnType<typeof setTimeout> | undefined;

  override connectedCallback(): void {
    super.connectedCallback();
    void this.load();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    clearTimeout(this.timer);
  }

  private readonly load = async () => {
    if (!session.user || session.user.isBlocked) return;
    clearTimeout(this.timer);
    await this.attempt(
      async () => {
        const { submission: sent, bundle } = await call(
          WorkflowSubmissionResponseSchema, `/api/v1/workflow-submissions/${encodeURIComponent(this.submission)}`, { signal: this.signal },
        );
        if (!sent?.workflow) throw new Error("The answer has no submission.");
        const file = bundle === undefined || this.state.bundle ? undefined : readBundle(bundle);
        this.set({ sent, error: undefined, ...(file?.ok ? { bundle: file.bundle } : {}) });
      },
      (error, cause) => {
        // What is on the page stays there if only a later try fails.
        if (cause instanceof ApiError && cause.status === 404) this.set({ missing: true });
        else if (!this.state.sent) this.set({ error });
      },
    );
    if (!this.signal.aborted && this.state.sent?.status === "pending") this.timer = setTimeout(() => void this.load(), REFRESH_MS);
  };

  private readonly withdraw = () =>
    this.attempt(
      async () => {
        await withdrawWorkflow(this.submission);
        navigate(LIST);
      },
      (withdrawError) => { this.set({ withdrawError }); },
    );

  protected override updated(): void {
    document.title = `${this.state.sent?.workflow?.label ?? "My workflows"} | WorkFort Apps`;
  }

  protected override render() {
    const { sent, bundle, error, missing } = this.state;
    const gate = publisherGate("Your submissions are listed here after you sign in.");
    if (!gate && missing) {
      return html`<void-page width="column">${empty("Workflow not found", "You can only open workflows you sent yourself.",
        html`<void-button><a href=${LIST}>My workflows</a></void-button>`)}</void-page>`;
    }
    if (!gate && sent) return this.view === "" ? this.renderProgress(sent) : this.renderSent(sent, bundle);
    return html`
      <void-page width="column">
        ${gate ?? (error === undefined ? loading("the workflow") : failure(error, () => void this.load()))}
      </void-page>`;
  }

  private renderProgress(sent: WorkflowSubmission) {
    const { withdrawing, withdrawError } = this.state;
    const problem = problemOf(sent);
    const { workflow, status } = sent;
    return html`
      <void-page width="column">
        <void-page-head>
          ${backLink(LIST, "My workflows")}
          <h1>${workflow?.label}</h1>
          <p>Version ${workflow?.version}, sent by ${workflow?.author?.name}</p>
        </void-page-head>
        <div class="sent">
          ${problem ? html`
            <void-alert color="error" data-problem>
              <void-alert-title>${problem.title}</void-alert-title>
              <void-alert-description>${problem.texts.map((text) => html`<p class="prewrap">${text}</p>`)}</void-alert-description>
            </void-alert>` : nothing}
          <ol class="progress">${stagesOf(sent).map(({ name, mark, text, at }) => html`
            <li data-mark=${mark}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="10" />${MARKS[mark]}
              </svg>
              <div><strong>${name}</strong><span class="muted">${at === undefined ? text : dayTime(at)}</span></div>
            </li>`)}
          </ol>
          <void-actions justify="end" class="stacked">
            <void-button data-withdraw ?disabled=${status !== "pending" && status !== "rejected"}
              @click=${() => { this.set({ withdrawing: true }); }}>Withdraw</void-button>
            <void-button><a href=${`${LIST}/${this.submission}/sent`}>See what you sent</a></void-button>
          </void-actions>
        </div>
        ${withdrawDialog(
          withdrawing ? sent : undefined, withdrawError,
          () => { this.set({ withdrawing: false, withdrawError: undefined }); }, () => void this.withdraw(),
        )}
      </void-page>`;
  }

  private renderSent({ workflow }: WorkflowSubmission, bundle: WorkflowBundle | undefined) {
    const base = `${LIST}/${this.submission}`;
    const part = partOf(this.view);
    return html`
      <void-page width="column">
        <void-page-head>
          ${backLink(part ? `${base}/sent` : base, workflow?.label ?? "")}
          <h1>${part ? part.title : `${workflow?.label ?? ""}, version ${workflow?.version ?? ""}`}</h1>
          ${part?.text === undefined ? nothing : html`<p>${part.text}</p>`}
        </void-page-head>
        ${!bundle ? failure("This workflow can't be shown.") : part ? part.render(bundle) : partRows(bundle, ALL_PARTS, (name) => `${base}/${name}`)}
      </void-page>`;
  }
}

customElements.define("armory-sent-workflow", SentWorkflowPage);
