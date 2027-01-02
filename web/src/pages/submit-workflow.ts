// SPDX-License-Identifier: Apache-2.0
import { create } from "@bufbuild/protobuf";
import { html, nothing } from "lit";
import {
  CatalogWorkflowSchema, fromWireJson, SubmitWorkflowRequestSchema, toWireJson, WorkflowSubmissionResponseSchema,
  type WorkflowBundle, type WorkflowSubmission,
} from "@workfort/proto";
import { ApiError, call, errorText } from "../lib/api";
import "../lib/icon-upload";
import type { Icon } from "../lib/icon-upload";
import { navigate } from "../lib/router";
import { session } from "../lib/session";
import { detailOf, failure, kindSwitch, loading, problemList, publisherGate, valueOf, View } from "../lib/view";
import { CHOICE_FIELDS, choiceField } from "../lib/workflow-choices";
import { checkWorkflow, draftFromWorkflow, emptyWorkflow, entryOf, type WorkflowDraft } from "../lib/workflow-draft";
import "../lib/workflow-preview";
import { abilityList, instructionList } from "../lib/workflow-views";

const BUNDLE_MAX = 512 * 1024;

interface State {
  draft: WorkflowDraft;
  fileName: string;
  fileError?: string | undefined;
  note: string;
  icon?: Icon | undefined;
  /** The pending submission being edited. */
  editing?: WorkflowSubmission | undefined;
  loading: boolean;
  loadError?: string | undefined;
  /** Shows the problems of empty fields too. */
  checked: boolean;
  saving: boolean;
  error?: string | undefined;
  /** What only the server could find, by the path of the field. */
  refused: Map<string, string>;
  stale: boolean;
}

/** The editor of a workflow's submission, with the same ?edit= and ?from= as the one of an app. */
export class SubmitWorkflowPage extends View<State> {
  protected state: State = {
    draft: emptyWorkflow(), fileName: "", note: "", loading: false, checked: false, saving: false, refused: new Map(), stale: false,
  };
  private readonly params = new URLSearchParams(location.search);
  /** The last check, because a file can have 512 KiB. */
  private last: { draft: WorkflowDraft; result: ReturnType<typeof checkWorkflow> } | undefined;

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = "Share a workflow | WorkFort Apps";
    void this.load();
  }

  private check() {
    const { draft } = this.state;
    if (this.last?.draft !== draft) {
      this.last = { draft, result: checkWorkflow(draft, { allowReserved: session.user?.isAdmin === true }) };
    }
    return this.last.result;
  }

  private readonly load = async () => {
    const edit = this.params.get("edit");
    const id = edit ?? this.params.get("from");
    if (id === null || !session.user || session.user.isBlocked) return;
    this.set({ loading: true, loadError: undefined, stale: false, error: undefined });
    await this.attempt(
      async () => {
        const { submission, bundle } = await call(
          WorkflowSubmissionResponseSchema, `/api/v1/workflow-submissions/${encodeURIComponent(id)}`, { signal: this.signal },
        );
        if (!submission?.workflow) throw new Error("The answer has no submission.");
        if (edit !== null && submission.status !== "pending") {
          throw new Error(`This submission is ${submission.status}, so it can no longer be edited.`);
        }
        const { workflow, iconSha256: sha256, note } = submission;
        const url = workflow.iconUrl;
        this.set({
          draft: draftFromWorkflow(workflow, bundle),
          icon: sha256 !== undefined && url !== undefined ? { sha256, url } : undefined,
          ...(edit === null ? {} : { editing: submission, note: note ?? "" }),
          refused: new Map(),
          loading: false,
        });
      },
      (loadError) => { this.set({ loading: false, loadError }); },
    );
  };

  private setText(path: string, value: string): void {
    const { draft } = this.state;
    this.set({ draft: { ...draft, text: { ...draft.text, [path]: value } }, refused: new Map() });
  }

  private readonly choose = async (file: File | undefined) => {
    if (!file) return;
    let bundle: string;
    try {
      // file.text() would repair bytes that aren't UTF-8 and drop a BOM.
      bundle = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
    } catch {
      this.set({ fileError: "The file must be JSON in UTF-8." });
      return;
    }
    const { draft } = this.state;
    this.set({ draft: { ...draft, bundle }, fileName: file.name, fileError: undefined, refused: new Map() });
    // The name in the file is a start for the one in the catalog.
    const name = this.check().bundle?.name;
    if (name !== undefined && !draft.text.label) this.setText("label", name);
  };

  private readonly save = async (event: Event) => {
    event.preventDefault();
    const { draft, note, icon, editing, saving } = this.state;
    if (saving) return;
    this.set({ checked: true, error: undefined, refused: new Map(), stale: false });
    if (this.check().problems.size > 0 || draft.bundle === undefined) {
      await this.updateComplete;
      this.querySelector("[data-problems]")?.scrollIntoView({ block: "center" });
      return;
    }
    this.set({ saving: true });
    const json = toWireJson(SubmitWorkflowRequestSchema, create(SubmitWorkflowRequestSchema, {
      workflow: fromWireJson(CatalogWorkflowSchema, entryOf(draft)),
      bundle: draft.bundle,
      ...(icon ? { iconSha256: icon.sha256 } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
      // Refused if another tab saved a revision since this one was opened.
      ...(editing ? { expectedRevision: editing.revision } : {}),
    }));
    try {
      const { submission } = await call(
        WorkflowSubmissionResponseSchema,
        `/api/v1/workflow-submissions${editing ? `/${encodeURIComponent(editing.id)}` : ""}`,
        { method: editing ? "PUT" : "POST", json },
      );
      navigate(`/my-submissions/workflows${editing || !submission ? "" : `/${submission.id}`}`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) void session.refresh();
      const problems = error instanceof ApiError ? error.problems : [];
      this.set({
        saving: false,
        error: errorText(error),
        stale: error instanceof ApiError && error.code === "stale_revision",
        refused: new Map(problems.map(({ location, message }) => [location.replace(/^body\.(?:workflow\.)?/, ""), message])),
      });
    }
  };

  protected override render() {
    const { draft, editing, loadError } = this.state;
    const gate = publisherGate("Publishers sign in, so that every workflow has an owner.");
    return html`
      <void-page width="column">
        <void-page-head>
          <h1>${editing ? `Edit ${draft.text.label ?? "submission"}` : "Share a workflow"}</h1>
          <p>
            ${editing
              ? `Saving replaces revision ${String(editing.revision)} with revision ${String(editing.revision + 1)} in the review queue.`
              : "WorkFort reviews every submission before it appears in the catalog."}
          </p>
        </void-page-head>
        ${editing ? nothing : kindSwitch("/submit", "/submit/workflow", "workflows")}
        ${gate ?? (loadError !== undefined
          ? failure(loadError, () => void this.load())
          : this.state.loading ? loading("the submission") : this.renderForm())}
      </void-page>`;
  }

  private renderForm() {
    const { draft, note, checked, saving, error, stale, refused, editing, icon } = this.state;
    const { problems, bundle } = this.check();
    const all = new Map([...refused, ...problems]);
    const problemOf = (path: string) => (checked || refused.has(path) || draft.text[path] ? (all.get(path) ?? nothing) : nothing);
    const tagsPath = [...all.keys()].find((path) => /^tags(?:\[|$)/.test(path)) ?? "tags";
    const category = CHOICE_FIELDS.get("category");
    const text = (path: string, label: string, { helper = "", required = false, type = "text", placeholder = "" } = {}) => html`
      <void-field label=${label} ?required=${required} error=${path === "tags" && draft.text.tags ? (all.get(tagsPath) ?? nothing) : problemOf(path)}>
        <void-input type=${type} data-field=${path} placeholder=${placeholder || nothing} autocomplete="off" autocapitalize="none"
          .value=${draft.text[path] ?? ""}
          @void-input=${(event: Event) => { this.setText(path, valueOf(event)); }}></void-input>
        ${helper ? html`<void-field-helper>${helper}</void-field-helper>` : nothing}
      </void-field>`;
    return html`
      <form @submit=${this.save} novalidate>
        ${this.renderFile(bundle)}
        <armory-icon-upload .icon=${icon} .problem=${refused.get("icon_sha256")}
          @icon-change=${(event: Event) => { this.set({ icon: detailOf<Icon | undefined>(event) }); }}></armory-icon-upload>

        <void-section gap="stack">
          <void-section-head><h2>About the workflow</h2></void-section-head>
          <div class="pair">
            ${text("label", "Name", { required: true })}
            ${editing
              ? html`<void-field label="ID">
                  <void-input data-field="name" disabled .value=${draft.text.name ?? ""}></void-input>
                  <void-field-helper>The ID stays the same. Submit another workflow on its own.</void-field-helper>
                </void-field>`
              : text("name", "ID", { required: true, helper: "Lowercase letters, digits and hyphens. It can't change later" })}
          </div>
          ${text("tagline", "Tagline", { required: true, helper: "One line for the workflow's card" })}
          <void-field label="Description" required error=${problemOf("description")}>
            <void-textarea rows="6" data-field="description" .value=${draft.text.description ?? ""}
              @void-input=${(event: Event) => { this.setText("description", valueOf(event)); }}></void-textarea>
            <void-field-helper>Plain text. Line breaks are kept</void-field-helper>
          </void-field>
          <div class="pair">
            ${text("version", "Version", { required: true })}
            ${category && choiceField("category", category, draft.text.category, problemOf("category"), (value) => { this.setText("category", value); })}
            ${text("license", "License", { required: true, helper: "Such as Apache-2.0" })}
          </div>
          ${text("tags", "Tags", { helper: "Optional lowercase words separated by commas, such as chat, agents" })}
          <div class="pair">
            ${text("author.name", "Author", { required: true })}
            ${text("author.url", "Author's website", { type: "url", placeholder: "https://" })}
          </div>
          <div class="pair">
            ${text("repo_url", "Repository", { type: "url", placeholder: "https://" })}
            ${text("docs_url", "Documentation", { type: "url", placeholder: "https://" })}
          </div>
          ${text("min_flow_version", "Oldest Workflows version", { helper: "Leave empty if any version works" })}
        </void-section>

        <void-section gap="stack">
          <void-section-head><h2>Submit</h2></void-section-head>
          <void-field label="Note for the review" error=${refused.get("note") ?? nothing}>
            <void-textarea rows="3" maxlength="1000" .value=${note}
              @void-input=${(event: Event) => { this.set({ note: valueOf(event) }); }}></void-textarea>
            <void-field-helper>Never published</void-field-helper>
          </void-field>
          ${checked && problems.size > 0 ? problemList(problems) : nothing}
          ${error === undefined ? nothing : html`
            <void-alert color="error" data-save-error>
              <void-alert-title>${error}</void-alert-title>
              <void-alert-description>
                ${stale
                  ? "This submission was saved somewhere else since you opened it. Load the latest revision to go on. Your changes here will be lost."
                  : refused.size > 0
                    ? html`<ul>${[...refused].map(([path, message]) => html`<li>${path ? html`<code>${path}</code> ` : nothing}${message}</li>`)}</ul>`
                    : "Nothing was saved."}
              </void-alert-description>
              ${stale ? html`<void-alert-actions><void-button @click=${() => void this.load()}>Load the latest revision</void-button></void-alert-actions>` : nothing}
            </void-alert>`}
          <void-actions justify="end">
            <void-button><a href="/my-submissions/workflows">Cancel</a></void-button>
            <void-button variant="filled" type="submit" ?disabled=${saving}>
              ${saving ? "Saving…" : editing ? `Save revision ${String(editing.revision + 1)}` : "Submit for review"}
            </void-button>
          </void-actions>
        </void-section>
      </form>`;
  }

  /** The file, and what everybody will see of it. */
  private renderFile(bundle: WorkflowBundle | undefined) {
    const { draft, fileName, fileError } = this.state;
    const problems = new Map([...this.check().problems].filter(([path]) => /^bundle\b/.test(path)));
    return html`
      <void-section gap="stack">
        <void-section-head><h2>Workflow file</h2></void-section-head>
        <void-dropzone accept=".json,application/json" max-size=${BUNDLE_MAX}
          @void-files=${(event: Event) => void this.choose(detailOf<{ files: File[] }>(event).files[0])}
          @void-reject=${(event: Event) => {
            const [first] = detailOf<{ rejected: { reason: string }[] }>(event).rejected;
            this.set({ fileError: first?.reason === "size" ? "The file must be at most 512 KiB." : "The file must be one JSON file." });
          }}>
          <void-actions>
            <void-dropzone-trigger><void-button size="sm">Choose a file</void-button></void-dropzone-trigger>
            <span class="muted" data-file>${bundle ? `${bundle.name}${fileName ? ` (${fileName})` : ""}` : fileName || "JSON, at most 512 KiB."}</span>
          </void-actions>
        </void-dropzone>
        ${fileError === undefined ? nothing : html`<span class="field-error" role="alert">${fileError}</span>`}
        ${draft.bundle !== undefined && problems.size > 0 ? problemList(problems) : nothing}
        ${bundle ? html`
          ${bundle.previewScreens.length > 0 ? html`<armory-workflow-preview .bundle=${bundle}></armory-workflow-preview>` : nothing}
          <details class="import"><summary>What it may do</summary>${abilityList(bundle)}</details>
          <details class="import"><summary>What agents are told</summary>${instructionList(bundle)}</details>` : nothing}
      </void-section>`;
  }
}

customElements.define("armory-submit-workflow", SubmitWorkflowPage);
