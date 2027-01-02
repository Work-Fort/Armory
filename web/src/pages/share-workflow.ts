// SPDX-License-Identifier: Apache-2.0
// Where the Workflows app sends people with their workflow: they check it, and send it. Nothing is
// submitted before that. The workflow is in Armory's database meanwhile, never in the browser.
// Without one, this is the page to upload the file.
import { create } from "@bufbuild/protobuf";
import { html, nothing } from "lit";
import {
  CatalogWorkflowSchema, ClaimWorkflowHandoffResponseSchema, fromWireJson, SubmitWorkflowRequestSchema, toWireJson,
  WorkflowSubmissionResponseSchema, type WorkflowBundle,
} from "@workfort/proto";
import { ApiError, call, errorText, locationOf } from "../lib/api";
import { handoff } from "../lib/handoff";
import { navigate } from "../lib/router";
import { session } from "../lib/session";
import { backLink, empty, failure, loading, publisherGate, valueOf, View } from "../lib/view";
import { CHOICE_FIELDS, choiceField } from "../lib/workflow-choices";
import { checkWorkflow, draftFromHandoff, entryOf, type WorkflowDraft } from "../lib/workflow-draft";
import { ALL_PARTS, partOf, partRows, type ViewPart } from "../lib/workflow-views";
import "./submit-workflow";

const PAGE = "/submit-workflow";

interface State {
  draft?: WorkflowDraft;
  error?: string | undefined;
  /** The fields that the publisher has to fill in, because the Workflows app could not. They stay when they are right. */
  asked: Set<string>;
  /** Shows the problems of empty fields too. */
  checked: boolean;
  sending: boolean;
  switching: boolean;
  sendError?: string | undefined;
  /** What only the server could find, by the path of the field. */
  refused: Map<string, string>;
}

const FIELDS: Record<string, { label: string; helper?: string; optional?: true }> = {
  label: { label: "Name" },
  name: { label: "ID", helper: "Lowercase letters, digits and hyphens. It can't change later" },
  tagline: { label: "Tagline", helper: "One line for the workflow's card" },
  description: { label: "Description", helper: "Plain text. Line breaks are kept" },
  version: { label: "Version" },
  category: { label: "Category" },
  license: { label: "License" },
  tags: { label: "Tags", helper: "Optional lowercase words separated by commas, such as chat, agents", optional: true },
  "author.name": { label: "Author" },
  repo_url: { label: "Repository", optional: true },
};

/** The field that has the problem at a path, such as "tags" for "tags[2]". */
const fieldOf = (path: string) => path.replace(/\[.*$/, "");

/** The name that people see as the author's. Never an identifier. */
const authorName = () => session.user?.account?.displayName ?? session.user?.account?.handle ?? session.user?.githubLogin ?? "";

const initials = (name: string) =>
  name.split(/[\s._-]+/).filter((word) => word !== "").slice(0, 2).map((word) => Array.from(word)[0]?.toUpperCase() ?? "").join("");

export class ShareWorkflowPage extends View<State> {
  static override properties = { view: {} };
  /** The part of the workflow that is open, or "" for the page itself. */
  declare view: string;
  protected state: State = { asked: new Set(), checked: false, sending: false, switching: false, refused: new Map() };
  private readonly params = new URLSearchParams(location.search);
  private readonly token = handoff.token;
  private last: { draft: WorkflowDraft; result: ReturnType<typeof checkWorkflow> } | undefined;
  /** Back from the sign-in, a browser can show this page as it was, without what it needs to go on. */
  private readonly shownAgain = (event: PageTransitionEvent) => { if (event.persisted) location.reload(); };

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = "Share a workflow | WorkFort Apps";
    addEventListener("pageshow", this.shownAgain);
    void this.load();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    removeEventListener("pageshow", this.shownAgain);
  }

  private check(draft: WorkflowDraft) {
    if (this.last?.draft !== draft) {
      this.last = { draft, result: checkWorkflow(draft, { allowReserved: session.user?.isAdmin === true }) };
    }
    return this.last.result;
  }

  private ended(): void {
    handoff.token = undefined;
    navigate(`${PAGE}?handoff=ended`, { replace: true });
  }

  private readonly load = async () => {
    const id = this.params.get("draft");
    if (!session.known || session.user?.isBlocked || (this.token === undefined && (id === null || !session.user))) return;
    this.set({ error: undefined });
    await this.attempt(
      async () => {
        if (this.token !== undefined) await this.take(this.token);
        else if (id !== null) await this.open(id);
      },
      (error, cause) => {
        if (cause instanceof ApiError && (cause.status === 404 || cause.status === 422)) this.ended();
        else this.set({ error });
      },
    );
  };

  /** Trades the token for a draft, now or in the sign-in that has to come first. */
  private async take(token: string): Promise<void> {
    const json = { handoff_token: token };
    if (!session.user) {
      const address = await locationOf("/auth/login", { method: "POST", json });
      handoff.token = undefined;
      location.assign(address);
      return;
    }
    const draft = await locationOf("/api/v1/workflow-handoffs/claim", { method: "POST", json });
    handoff.token = undefined;
    navigate(`${PAGE}?draft=${encodeURIComponent(draft.slice(draft.lastIndexOf("/") + 1))}`, { replace: true });
  }

  private async open(id: string): Promise<void> {
    const { bundle, metadata } = await call(
      ClaimWorkflowHandoffResponseSchema, `/api/v1/workflow-drafts/${encodeURIComponent(id)}`, { signal: this.signal },
    );
    const draft = draftFromHandoff(bundle, metadata, authorName());
    this.set({ draft, asked: new Set([...this.check(draft).problems.keys()].map(fieldOf)) });
  }

  private readonly send = async (event: Event) => {
    event.preventDefault();
    const { draft, sending, asked } = this.state;
    if (sending || draft?.bundle === undefined) return;
    this.set({ checked: true, sendError: undefined, refused: new Map() });
    const { problems } = this.check(draft);
    if (problems.size > 0) {
      this.set({ asked: new Set([...asked, ...[...problems.keys()].map(fieldOf)]) });
      await this.updateComplete;
      this.querySelector("[data-asked]")?.scrollIntoView({ block: "center" });
      return;
    }
    this.set({ sending: true });
    try {
      const { submission } = await call(
        WorkflowSubmissionResponseSchema,
        `/api/v1/workflow-submissions?draft=${encodeURIComponent(this.params.get("draft") ?? "")}`,
        {
          method: "POST",
          json: toWireJson(SubmitWorkflowRequestSchema, create(SubmitWorkflowRequestSchema, {
            workflow: fromWireJson(CatalogWorkflowSchema, entryOf(draft)), bundle: draft.bundle,
          })),
        },
      );
      navigate(`/my-submissions/workflows/${submission?.id ?? ""}`, { replace: true });
    } catch (error) {
      // What was entered stays, so the page is not started afresh here, also if the session ended.
      const refused = new Map(
        (error instanceof ApiError ? error.problems : []).map(({ location: at, message }) => [at.replace(/^body\.(?:workflow\.)?/, ""), message]),
      );
      if (error instanceof ApiError && error.code === "not_owner") refused.set("name", error.message);
      this.set({
        sending: false, sendError: errorText(error), refused,
        asked: new Set([...asked, ...[...refused.keys()].map(fieldOf).filter((path) => Object.hasOwn(FIELDS, path))]),
      });
    }
  };

  /** Signs in again, and gives the draft to the account that does. */
  private readonly switchAccount = async () => {
    if (this.state.switching) return;
    this.set({ switching: true, sendError: undefined });
    await this.attempt(
      async () => {
        location.assign(await locationOf(`/auth/login?draft=${encodeURIComponent(this.params.get("draft") ?? "")}`, { method: "POST" }));
      },
      (sendError) => { this.set({ switching: false, sendError }); },
    );
  };

  protected override render() {
    const { draft, error } = this.state;
    if (this.token === undefined && this.params.get("draft") === null) {
      if (this.params.get("handoff") !== "ended") return html`<armory-submit-workflow></armory-submit-workflow>`;
      return html`<void-page width="column" data-ended>
        ${empty("Please start again from Workflows", "This link no longer works. Nothing was sent.",
          html`<void-button><a href=${PAGE}>Use a file</a></void-button>`)}</void-page>`;
    }
    const gate = session.known && !session.user && this.token !== undefined
      ? undefined : publisherGate("Publishers sign in, so that every workflow has an owner.");
    const bundle = draft && this.check(draft).bundle;
    const part = partOf(this.view);
    if (!gate && draft && bundle) return part ? this.renderPart(draft, bundle, part) : this.renderDraft(draft, bundle);
    return html`
      <void-page width="column">
        <void-page-head><h1>Share a workflow</h1></void-page-head>
        ${gate ?? (error === undefined ? loading("the workflow") : failure(error, () => void this.load()))}
      </void-page>`;
  }

  private href(view?: string): string {
    return `${PAGE}?draft=${encodeURIComponent(this.params.get("draft") ?? "")}${view === undefined ? "" : `&view=${view}`}`;
  }

  private renderPart(draft: WorkflowDraft, bundle: WorkflowBundle, { title, text, render }: ViewPart) {
    return html`
      <void-page width="column">
        <void-page-head>
          ${backLink(this.href(), `Share ${draft.text.label ?? ""}`)}
          <h1>${title}</h1>
          ${text === undefined ? nothing : html`<p>${text}</p>`}
        </void-page-head>
        ${render(bundle)}
      </void-page>`;
  }

  private renderDraft(draft: WorkflowDraft, bundle: WorkflowBundle) {
    const { asked, sending, switching, sendError, refused } = this.state;
    const name = draft.text.label ?? "";
    const author = draft.text["author.name"] ?? "";
    const others = [...refused].filter(([path]) => !Object.hasOwn(FIELDS, fieldOf(path)));
    return html`
      <void-page width="column">
        <void-page-head>
          <h1>Share ${name}</h1>
          <p>Check everything, then send it.</p>
        </void-page-head>
        <form class="share" @submit=${this.send} novalidate>
          <div class="account">
            <void-avatar color="auto" initials=${initials(author) || "?"} alt=${author} color-key=${session.user?.account?.key?.subject ?? author}></void-avatar>
            <div><strong>${author}</strong><span class="muted">Shown as the author</span></div>
            <void-button data-switch ?disabled=${switching || sending} @click=${() => void this.switchAccount()}>Use another account</void-button>
          </div>
          ${asked.size > 0 ? html`<div class="asked" data-asked>
            ${Object.keys(FIELDS).filter((path) => asked.has(path)).map((path) => this.renderField(draft, path))}</div>` : nothing}
          <void-section gap="stack">
            <void-section-head><h2>${name}, version ${draft.text.version ?? ""}</h2></void-section-head>
            ${partRows(bundle, ALL_PARTS, (part) => this.href(part))}
          </void-section>
          ${sendError === undefined ? nothing : html`
            <void-alert color="error" data-send-error>
              <void-alert-title>${sendError}</void-alert-title>
              <void-alert-description>
                ${others.length > 0 ? html`<ul>${others.map(([path, message]) => html`<li><code>${path}</code> ${message}</li>`)}</ul>` : "Nothing was sent."}
              </void-alert-description>
            </void-alert>`}
          <void-actions justify="end" class="stacked">
            <void-button><a href="/my-submissions/workflows">Cancel</a></void-button>
            <void-button variant="filled" type="submit" ?disabled=${sending || switching}>Send</void-button>
          </void-actions>
        </form>
      </void-page>`;
  }

  private renderField(draft: WorkflowDraft, path: string) {
    const { checked, refused } = this.state;
    const { label = path, helper, optional } = FIELDS[path] ?? {};
    const all = [...refused, ...this.check(draft).problems];
    const problem = all.find(([at]) => fieldOf(at) === path)?.[1];
    const isShown = checked || refused.size > 0 || Boolean(draft.text[path]);
    const change = (value: string) => {
      const left = new Map([...refused].filter(([at]) => fieldOf(at) !== path));
      this.set({ draft: { ...draft, text: { ...draft.text, [path]: value } }, refused: left });
    };
    const error = isShown ? (problem ?? nothing) : nothing;
    const list = CHOICE_FIELDS.get(path);
    if (list) return choiceField(path, list, draft.text[path], error, change);
    const input = (event: Event) => { change(valueOf(event)); };
    return html`
      <void-field label=${label} ?required=${!optional} error=${error}>
        ${path === "description"
          ? html`<void-textarea rows="4" data-field=${path} .value=${draft.text[path] ?? ""} @void-input=${input}></void-textarea>`
          : html`<void-input data-field=${path} autocomplete="off" autocapitalize="none" .value=${draft.text[path] ?? ""} @void-input=${input}></void-input>`}
        ${helper === undefined ? nothing : html`<void-field-helper>${helper}</void-field-helper>`}
      </void-field>`;
  }
}

customElements.define("armory-share-workflow", ShareWorkflowPage);
