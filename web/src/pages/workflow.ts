// SPDX-License-Identifier: Apache-2.0
// The page of one workflow, and its three lists: the steps, what it may do and what agents are told.
import { html, nothing, type TemplateResult } from "lit";
import { GetCatalogWorkflowResponseSchema, type CatalogWorkflow, type WorkflowBundle } from "@workfort/proto";
import { ApiError, call } from "../lib/api";
import { tagBadge } from "../lib/overflow";
import { checkAlert, checkFacts, checkFindings, pausedText } from "../lib/security-check";
import { orderTags } from "../lib/tags";
import { backLink, empty, failure, loading, outsideLink, View } from "../lib/view";
import { abilitiesOf, abilitySummary, instructionCount, instructionsOf, loadBundle, needsOf } from "../lib/workflow";
import { workflowIcon } from "../lib/workflow-icon";
import "../lib/workflow-preview";
import { abilityList, instructionList, sign, stepList } from "../lib/workflow-views";

interface State {
  workflow?: CatalogWorkflow;
  bundle?: WorkflowBundle;
  error?: string | undefined;
  /** Why the bundle can't be shown. */
  bundleError?: string | undefined;
  missing?: boolean;
}

const LISTS: Record<string, { title: string; text?: string; render: (bundle: WorkflowBundle) => TemplateResult }> = {
  steps: { title: "Steps", render: stepList },
  permissions: { title: "What it may do", text: "Nothing starts until you set it up.", render: abilityList },
  instructions: { title: "What agents are told", render: instructionList },
};

export class WorkflowPage extends View<State> {
  static override properties = { workflow: {}, list: {} };
  /** The ID of the workflow. */
  declare workflow: string;
  /** A key of LISTS, or "" for the page itself. */
  declare list: string;
  protected state: State = {};

  override connectedCallback(): void {
    super.connectedCallback();
    void this.load();
  }

  private readonly load = async () => {
    this.set({ error: undefined, bundleError: undefined });
    await this.attempt(
      async () => {
        const path = `/api/v1/workflows/${encodeURIComponent(this.workflow)}`;
        const { workflow: detail } = await call(GetCatalogWorkflowResponseSchema, path, { signal: this.signal });
        if (!detail?.workflow) throw new Error("The answer has no workflow.");
        this.set({ workflow: detail.workflow });
      },
      (message, error) => {
        this.set(error instanceof ApiError && error.status === 404 ? { missing: true } : { error: message });
      },
    );
    const { workflow } = this.state;
    if (!workflow) return;
    await this.attempt(
      async () => { this.set({ bundle: await loadBundle(workflow.bundleUrl, workflow.bundleDigest, this.signal) }); },
      (bundleError) => { this.set({ bundleError }); },
    );
  };

  protected override updated(): void {
    const { workflow } = this.state;
    const list = LISTS[this.list];
    if (workflow) document.title = `${list ? `${list.title} | ` : ""}${workflow.label} | WorkFort Apps`;
  }

  protected override render() {
    const { workflow, error, missing } = this.state;
    if (missing) {
      return html`<void-page width="column">${empty("Workflow not found", "It may have been removed from the catalog.",
        html`<void-button><a href="/workflows">All workflows</a></void-button>`)}</void-page>`;
    }
    if (error !== undefined) return html`<void-page width="column">${failure(error, () => void this.load())}</void-page>`;
    if (!workflow) return html`<void-page width="column">${loading("the workflow")}</void-page>`;
    const list = LISTS[this.list];
    return list ? this.renderSubView(workflow, list) : this.renderPage(workflow);
  }

  /** What `show` makes of the bundle, as soon as it is there. */
  private withBundle(show: (bundle: WorkflowBundle) => unknown) {
    const { bundle, bundleError } = this.state;
    if (bundleError !== undefined) return failure(bundleError, () => void this.load());
    return bundle ? show(bundle) : loading("the workflow");
  }

  private renderSubView(workflow: CatalogWorkflow, { title, text, render }: (typeof LISTS)[string]) {
    return html`
      <void-page width="full">
        <void-page-head>
          ${backLink(`/workflows/${workflow.id}`, workflow.label)}
          <h1>${title}</h1>
          ${text === undefined ? nothing : html`<p>${text}</p>`}
        </void-page-head>
        ${this.withBundle(render)}
      </void-page>`;
  }

  private renderPage(workflow: CatalogWorkflow) {
    return html`
      <void-page width="full">
        <void-page-head>
          ${backLink("/workflows", "All workflows")}
          <div class="detail-title">
            ${workflowIcon(workflow, "lg")}
            <div>
              <h1>${workflow.label}</h1>
              <p>${workflow.tagline}</p>
            </div>
          </div>
        </void-page-head>
        ${checkAlert(workflow.securityScan)}
        <div class="detail">
          <div class="detail-main">${checkFindings(workflow.securityScan, this.state.bundle?.steps.map(({ name }) => name))}${this.withBundle((bundle) => html`
            ${bundle.previewScreens.length > 0 ? html`<armory-workflow-preview .bundle=${bundle}></armory-workflow-preview>` : nothing}
            ${rows(workflow.id, bundle)}`)}
          </div>
          <aside class="detail-side">
            ${facts(workflow, this.state.bundle)}
            <void-panel>
              <void-panel-header><void-panel-title>Add to your Fort</void-panel-title></void-panel-header>
              <void-panel-body>
                ${workflow.securityScan?.installsPaused
                  ? pausedText()
                  : html`<p class="install-text">In WorkFort, open Apps, then Workflows.</p>`}
              </void-panel-body>
            </void-panel>
          </aside>
        </div>
      </void-page>`;
  }
}

/** The links to the three lists. A list without anything in it is left out. */
function rows(id: string, bundle: WorkflowBundle) {
  const row = (name: string, icon: Parameters<typeof sign>[0], text: string) => text === "" ? nothing : html`
    <li><a href=${`/workflows/${id}/${name}`} data-row=${name}>
      ${sign(icon)}
      <span><strong>${LISTS[name]?.title}</strong><span class="muted">${text}</span></span>
      ${sign("next")}
    </a></li>`;
  const count = instructionsOf(bundle).length;
  return html`
    <ul class="rows">
      ${row("steps", "steps", bundle.steps.map(({ name }) => name).join(", "))}
      ${row("permissions", "shield", abilitySummary(abilitiesOf(bundle)))}
      ${row("instructions", "agent", count === 0 ? "" : instructionCount(count))}
    </ul>`;
}

function facts(workflow: CatalogWorkflow, bundle: WorkflowBundle | undefined) {
  const { author, version, license, minFlowVersion } = workflow;
  const [tags = []] = orderTags([workflow]);
  const needs = [
    ...(bundle ? needsOf(bundle) : []),
    ...(minFlowVersion === undefined ? [] : [`Workflows ${minFlowVersion} or later`]),
  ].join(", ");
  const fact = (name: string, value: unknown) => html`<div><dt>${name}</dt><dd>${value}</dd></div>`;
  return html`
    <void-panel>
      <void-panel-body>
        <void-description-list class="facts">
          <dl>
            ${checkFacts(workflow.securityScan)}
            ${fact("Version", version)}
            ${author ? fact("Made by", author.url ? outsideLink(author.url, author.name) : author.name) : nothing}
            ${fact("License", license)}
            ${needs === "" ? nothing : fact("Needs", needs)}
            ${fact("Tags", html`<span class="pills tags">${tags.map(tagBadge)}</span>`)}
          </dl>
        </void-description-list>
      </void-panel-body>
    </void-panel>`;
}

customElements.define("armory-workflow", WorkflowPage);
