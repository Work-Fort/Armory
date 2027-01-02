// SPDX-License-Identifier: Apache-2.0
// The moderation of workflows: their queue, the published ones, and the page of one submission.
import type { JsonObject } from "@bufbuild/protobuf";
import { html, nothing } from "lit";
import { ListCatalogWorkflowsResponseSchema, type WorkflowBundle } from "@workfort/proto";
import { readBundle } from "../../../src/worker/workflow-bundle";
import type { ListWorkflowReviewsResponse, WorkflowReviewResponse } from "../../../src/worker/workflow-wire";
import { call, fetchJson, query } from "../lib/api";
import { DecisionView, type Decision, type DecisionState } from "../lib/decision";
import { diffJson, type DiffRow } from "../lib/diff";
import { ListView, type ListState } from "../lib/list-view";
import { LIMIT, PublishedView, statusControl, warningPills } from "../lib/moderation";
import { appIcon, backLink, date, empty, failure, loading, problemList, statusState } from "../lib/view";
import "../lib/workflow-preview";
import { abilityList, instructionList, stepList } from "../lib/workflow-views";
import { diffRow } from "./review";

const PATH = "/api/v1/admin/workflow-submissions";
const iconOf = ({ icon_url: url }: JsonObject) => (typeof url === "string" ? url : undefined);

type QueueState = ListState<ListWorkflowReviewsResponse> & { status: string };

export class WorkflowQueuePage extends ListView<ListWorkflowReviewsResponse, QueueState> {
  protected state: QueueState = { status: "pending" };

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = "Workflow submissions | WorkFort Apps moderation";
  }

  protected fetchPage(page: number) {
    return fetchJson<ListWorkflowReviewsResponse>(`${PATH}${query({ status: this.state.status, page, limit: LIMIT })}`, { signal: this.signal });
  }

  protected override render() {
    return html`
      <void-section gap="stack">
        ${statusControl(this.state.status, (status) => {
          this.set({ status, list: undefined });
          void this.load(1);
        })}
        ${this.renderPage()}
      </void-section>`;
  }

  protected renderList(list: ListWorkflowReviewsResponse) {
    if (list.total === 0) return empty("Nothing here", `There are no ${this.state.status} submissions.`);
    return html`
      <void-table stack hoverable aria-label="Submissions">
        <table>
          <thead>
            <tr><th data-stack="title">Workflow</th><th>Submitted by</th><th>Kind</th><th>To check</th><th>Waiting since</th></tr>
          </thead>
          <tbody>
            ${list.items.map(({ submission, published_workflow: published, warnings }) => html`
              <tr>
                <td>
                  <a class="app-link" href=${`/admin/workflows/${submission.id}`}>
                    ${appIcon(iconOf(submission.workflow))}
                    <span>${submission.workflow.label} <span class="muted">${submission.workflow.version}</span></span>
                  </a>
                </td>
                <td>${submission.submitter_github_login}</td>
                <td class="nowrap">${published ? "Update" : "New workflow"}, revision ${submission.revision}</td>
                <td>${warnings.length === 0 ? html`<span class="muted">Nothing flagged</span>` : warningPills(warnings)}</td>
                <td class="nowrap">${date(submission.created_at, { time: true })}</td>
              </tr>`)}
          </tbody>
        </table>
      </void-table>`;
  }
}

export class PublishedWorkflowsPage extends PublishedView {
  protected readonly names = {
    one: "workflow",
    many: "workflows",
    notice: "Delisting hides this workflow from the catalog only. Copies already installed in forts keep running, and WorkFort does not warn about delisted workflows yet.",
  };

  protected async search(search: string) {
    const { items, ...page } = await call(ListCatalogWorkflowsResponseSchema, `/api/v1/workflows${search}`, { signal: this.signal });
    return { ...page, items: items.map(({ workflow, ...item }) => ({ entry: workflow, ...item })) };
  }
}

interface ReviewState extends DecisionState {
  answer?: WorkflowReviewResponse;
  error?: string | undefined;
}

/** What makes a workflow act, or says who may. */
const CRITICAL = ["hooks", "starter_rules", "steps", "transitions", "slots"];

const table = (label: string, rows: readonly DiffRow[], isPublished: boolean, icons?: [string?, string?]) => html`
  <void-table stack="48rem" aria-label=${label}>
    <table class="diff">
      <thead><tr><th data-stack="title">Field</th>${isPublished ? html`<th>Published</th>` : nothing}<th>Submitted</th></tr></thead>
      <tbody>${rows.map((row) => diffRow(row, isPublished, icons))}</tbody>
    </table>
  </void-table>`;

/** What Armory adds to an entry. The digests differ whenever anything does. */
function written(workflow: JsonObject | undefined): JsonObject | undefined {
  if (!workflow) return undefined;
  const shown = { ...workflow };
  for (const key of ["icon_url", "bundle_url", "entry_digest", "preview_summary"]) Reflect.deleteProperty(shown, key);
  const icon = iconOf(workflow);
  return icon === undefined ? shown : { icon: icon.slice(icon.lastIndexOf("/") + 1), ...shown };
}

export class WorkflowReviewPage extends DecisionView<ReviewState> {
  static override properties = { submission: { attribute: false } };
  /** The ID of the submission. */
  declare submission: string;
  protected state: ReviewState = { text: "", busy: false };

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = "Review | WorkFort Apps moderation";
    void this.load();
  }

  protected get decided() {
    const submission = this.state.answer?.review.submission;
    return submission && { revision: submission.revision, id: submission.submitter_github_id, login: submission.submitter_github_login };
  }

  protected readonly load = () =>
    this.attempt(
      async () => {
        const answer = await fetchJson<WorkflowReviewResponse>(`${PATH}/${encodeURIComponent(this.submission)}`, { signal: this.signal });
        this.set({ answer, error: undefined });
      },
      (error) => { this.set({ error }); },
    );

  protected async send(decision: Decision, revision: number, message: string): Promise<void> {
    await fetchJson(`${PATH}/${encodeURIComponent(this.submission)}/${decision}`, {
      method: "POST",
      json: decision === "reject" ? { revision, reason: message } : { revision, ...(message ? { note: message } : {}) },
    });
  }

  protected override render() {
    const { answer, error } = this.state;
    if (error !== undefined) return failure(error, () => void this.load());
    if (!answer) return loading("the submission");
    const { review: { submission, published_workflow: published, warnings }, bundle: text, published_bundle: publishedText } = answer;
    const { workflow } = submission;
    const isPublished = published !== undefined;
    const rows = diffJson(written(published), written(workflow), ["icon", "version"]);
    const changed = rows.filter(({ change }) => change !== "same").length;
    const bundle = text === undefined ? undefined : readBundle(text);
    return html`
      <void-stack gap="group">
        <void-stack gap="inside">
          ${backLink("/admin/workflows", "All submissions")}
          <div class="review-head">
            ${appIcon(iconOf(workflow), "lg")}
            <div>
              <h2>${workflow.label} <span class="muted">${workflow.version}</span></h2>
              <p class="muted">
                Revision <strong data-revision>${submission.revision}</strong> by ${submission.submitter_github_login}
                (ID ${submission.submitter_github_id}), updated ${date(submission.updated_at, { time: true })}
              </p>
            </div>
            ${statusState(submission.status)}
          </div>
          ${this.renderNotice()}
          ${warnings.filter(({ code }) => code === "previously_delisted").map(({ code, message }) => html`
            <void-alert color="warning" variant="filled" data-warning=${code}>
              <void-alert-title>This workflow was delisted before</void-alert-title>
              <void-alert-description>${message}</void-alert-description>
            </void-alert>`)}
          ${submission.note ? html`<div class="review-note"><strong>Publisher's note</strong><p class="prewrap">${submission.note}</p></div>` : nothing}
          ${submission.review_note ? html`<div class="review-note"><strong>Review note</strong><p class="prewrap">${submission.review_note}</p></div>` : nothing}
        </void-stack>

        ${bundle === undefined
          ? nothing
          : bundle.ok ? renderBundle(bundle.bundle) : problemList(new Map(bundle.errors.map(({ path, message }) => [path, message])))}

        <void-section>
          <void-section-head>
            <h2>${isPublished ? "Compared with the published version" : "New workflow"}</h2>
            <p>${isPublished
              ? `${String(changed)} of ${String(rows.length)} fields differ.`
              : "Nothing is published under this ID, so every field is new."}</p>
          </void-section-head>
          ${table("Catalog entry", rows, isPublished, [published && iconOf(published), iconOf(workflow)])}
        </void-section>
        ${text === undefined ? nothing : renderFile(text, publishedText)}

        ${submission.status === "pending" ? this.renderDecision() : nothing}
      </void-stack>`;
  }
}

const section = (title: string, content: unknown) => html`
  <void-section><void-section-head><h2>${title}</h2></void-section-head>${content}</void-section>`;

const renderBundle = (bundle: WorkflowBundle) => html`
  ${bundle.previewScreens.length > 0
    ? html`<div class="review-preview"><armory-workflow-preview .bundle=${bundle}></armory-workflow-preview></div>`
    : nothing}
  ${section("What it may do", abilityList(bundle))}
  ${section("What agents are told", instructionList(bundle))}
  ${section("Steps", stepList(bundle))}`;

/** Every field of the file, or those that an update changes. */
function renderFile(text: string, published: string | undefined) {
  const rows = diffJson(published === undefined ? undefined : JSON.parse(published) as JsonObject, JSON.parse(text) as JsonObject, CRITICAL);
  const shown = published === undefined ? rows : rows.filter(({ change }) => change !== "same");
  return html`
    <details class="import" data-file ?open=${published !== undefined}>
      <summary>Workflow file: ${published === undefined
        ? `${String(rows.length)} fields`
        : `${String(shown.length)} of ${String(rows.length)} fields differ`}</summary>
      ${shown.length > 0 ? table("Workflow file", shown, published !== undefined) : nothing}
    </details>`;
}

customElements.define("armory-workflow-queue", WorkflowQueuePage);
customElements.define("armory-published-workflows", PublishedWorkflowsPage);
customElements.define("armory-workflow-review", WorkflowReviewPage);
