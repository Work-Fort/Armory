// SPDX-License-Identifier: Apache-2.0
import type { JsonValue } from "@bufbuild/protobuf";
import { html, nothing } from "lit";
import { SubmissionResponseSchema, UploadIconResponseSchema, type Submission } from "@workfort/proto";
import { ApiError, call, errorText } from "../lib/api";
import {
  COMMON_PLATFORMS, draftFromApp, draftProblems, emptyDraft, imageAdvice, importManifest, manifestOf,
  type Draft, type Imported, type Item, type ItemList,
} from "../lib/draft";
import { navigate } from "../lib/router";
import { session } from "../lib/session";
import { appIcon, detailOf, failure, loading, publisherGate, valueOf, View } from "../lib/view";

const ICON_MAX = 128 * 1024;

const NEW_ITEMS: Record<ItemList, Item> = {
  commands: { name: "", description: "" },
  volumes: { name: "", mount_path: "", kind: "data", description: "" },
  env: { name: "", description: "" },
};

interface State {
  draft: Draft;
  note: string;
  icon?: { sha256: string; url: string } | undefined;
  iconError?: string | undefined;
  uploading: boolean;
  /** The pending submission being edited. */
  editing?: Submission | undefined;
  loadError?: string | undefined;
  loading: boolean;
  /** Shows the problems of empty fields too. */
  checked: boolean;
  saving: boolean;
  error?: string | undefined;
  /** What only the server could find, by the path of the field. */
  refused: Map<string, string>;
  stale: boolean;
  source: string;
  imported?: Imported | undefined;
}

/**
 * The editor of a submission: a new one, a new revision of a pending one
 * (?edit=<id>), or an update that starts from an earlier one (?from=<id>).
 */
export class SubmitPage extends View<State> {
  protected state: State = {
    draft: emptyDraft(), note: "", uploading: false, loading: false, checked: false, saving: false,
    refused: new Map(), stale: false, source: "",
  };
  private readonly params = new URLSearchParams(location.search);

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = "Submit an app | WorkFort Armory";
    void this.load();
  }

  private get rules() {
    return { allowReserved: session.user?.isAdmin === true };
  }

  private readonly load = async () => {
    const edit = this.params.get("edit");
    const id = edit ?? this.params.get("from");
    if (id === null || !session.user || session.user.isBlocked) return;
    this.set({ loading: true, loadError: undefined, stale: false, error: undefined });
    await this.attempt(
      async () => {
        const { submission } = await call(SubmissionResponseSchema, `/api/v1/submissions/${encodeURIComponent(id)}`, {
          signal: this.signal,
        });
        if (!submission?.app) throw new Error("The answer has no submission.");
        if (edit !== null && submission.status !== "pending") {
          throw new Error(`This submission is ${submission.status}, so it can no longer be edited.`);
        }
        const { app, iconSha256, note } = submission;
        this.set({
          draft: draftFromApp(app),
          icon: iconSha256 && app.iconUrl ? { sha256: iconSha256, url: app.iconUrl } : undefined,
          ...(edit === null ? {} : { editing: submission, note: note ?? "" }),
          refused: new Map(),
          loading: false,
        });
      },
      (loadError) => { this.set({ loading: false, loadError }); },
    );
  };

  private edit(change: Partial<Draft>): void {
    this.set({ draft: { ...this.state.draft, ...change }, refused: new Map() });
  }

  private setText(path: string, value: string): void {
    this.edit({ text: { ...this.state.draft.text, [path]: value } });
  }

  private setItem(list: ItemList, index: number, change: Item): void {
    this.edit({ [list]: this.state.draft[list].map((item, i) => (i === index ? { ...item, ...change } : item)) });
  }

  private readonly upload = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > ICON_MAX) {
      this.set({ iconError: "The icon must be at most 128 KiB." });
      return;
    }
    this.set({ uploading: true, iconError: undefined });
    await this.attempt(
      async () => {
        const { sha256, url } = await call(UploadIconResponseSchema, "/api/v1/icons", { method: "POST", body: file });
        this.set({ icon: { sha256, url }, uploading: false });
      },
      (iconError) => { this.set({ uploading: false, iconError }); },
    );
  };

  private readonly save = async (event: Event) => {
    event.preventDefault();
    const { draft, note, icon, editing, saving } = this.state;
    if (saving) return;
    this.set({ checked: true, error: undefined, refused: new Map(), stale: false });
    if (draftProblems(draft, this.rules).size > 0) {
      await this.updateComplete;
      this.querySelector("[data-problems]")?.scrollIntoView({ block: "center" });
      return;
    }
    this.set({ saving: true });
    const json: Record<string, JsonValue> = {
      app: manifestOf(draft),
      ...(icon ? { icon_sha256: icon.sha256 } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
      // Refused if another tab saved a revision since this one was opened.
      ...(editing ? { expected_revision: editing.revision } : {}),
    };
    try {
      await (editing
        ? call(SubmissionResponseSchema, `/api/v1/submissions/${encodeURIComponent(editing.id)}`, { method: "PUT", json })
        : call(SubmissionResponseSchema, "/api/v1/submissions", { method: "POST", json }));
      navigate("/my-submissions");
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) void session.refresh();
      const problems = error instanceof ApiError ? error.problems : [];
      this.set({
        saving: false,
        error: errorText(error),
        stale: error instanceof ApiError && error.code === "stale_revision",
        refused: new Map(problems.map(({ location, message }) => [location.replace(/^body\.(?:app\.)?/, ""), message])),
      });
    }
  };

  protected override render() {
    const gate = publisherGate("Publishers sign in with GitHub, so that every app has an owner.");
    const { editing, loadError } = this.state;
    return html`
      <void-page>
        <void-page-head>
          <h1>${editing ? `Edit ${editing.app?.label ?? "submission"}` : "Submit an app"}</h1>
          <p>
            ${editing
              ? `Saving replaces revision ${String(editing.revision)} with revision ${String(editing.revision + 1)} in the review queue.`
              : "An Armory admin reviews every submission before it appears in the catalog."}
          </p>
        </void-page-head>
        ${gate ?? (loadError !== undefined
          ? failure(loadError, () => void this.load())
          : this.state.loading ? loading("the submission") : this.renderForm())}
      </void-page>`;
  }

  private renderForm() {
    const { draft, note, checked, saving, error, stale, refused, editing } = this.state;
    const problems = draftProblems(draft, this.rules);
    const all = new Map([...refused, ...problems]);
    const login = session.user?.githubLogin ?? "";
    const image = draft.text["container.image"]?.trim() ?? "";
    const advice = imageAdvice(image, login);

    /** The problem of a field, once there is something in it or the publisher tried to submit. */
    const problemOf = (path: string, value: unknown) =>
      checked || refused.has(path) || (value !== undefined && value !== "") ? (all.get(path) ?? nothing) : nothing;
    // The tags are one field, but each of them can have a problem.
    const tagsPath = [...all.keys()].find((path) => /^tags(?:\[|$)/.test(path)) ?? "tags";
    const text = (
      path: string,
      label: string,
      { helper = "", required = false, type = "text", placeholder = "", problemPath = path } = {},
    ) => html`
      <void-field label=${label} ?required=${required} error=${problemOf(problemPath, draft.text[path])}>
        <void-input
          type=${type} data-field=${path} placeholder=${placeholder || nothing} autocomplete="off" autocapitalize="none"
          .value=${draft.text[path] ?? ""}
          @void-input=${(event: Event) => { this.setText(path, valueOf(event)); }}
        ></void-input>
        ${helper ? html`<void-field-helper>${helper}</void-field-helper>` : nothing}
      </void-field>`;
    const itemText = (list: ItemList, index: number, key: string, label: string, options: { helper?: string; required?: boolean; disabled?: boolean } = {}) => {
      const value = draft[list][index]?.[key];
      const path = `${list === "commands" ? "" : "container."}${list}[${String(index)}].${key}`;
      return html`
        <void-field label=${label} ?required=${options.required} error=${problemOf(path, value)}>
          <void-input
            data-field=${path} autocomplete="off" autocapitalize="none" ?disabled=${options.disabled}
            .value=${typeof value === "string" ? value : ""}
            @void-input=${(event: Event) => { this.setItem(list, index, { [key]: valueOf(event) || undefined }); }}
          ></void-input>
          ${options.helper ? html`<void-field-helper>${options.helper}</void-field-helper>` : nothing}
        </void-field>`;
    };
    const flag = (list: ItemList, index: number, key: string, label: string, change: (on: boolean) => Item = (on) => ({ [key]: on || undefined })) => html`
      <void-checkbox
        data-flag=${`${list}[${String(index)}].${key}`}
        .checked=${Boolean(draft[list][index]?.[key])}
        @void-change=${(event: Event) => {
          this.setItem(list, index, change(detailOf<{ checked: boolean }>(event).checked));
        }}
      >${label}</void-checkbox>`;
    const items = (list: ItemList, title: string, help: string, add: string, row: (index: number) => unknown) => html`
      <void-section gap="stack">
        <void-section-head>
          <h2>${title}</h2>
          <p>${help}</p>
          <void-actions>
            <void-button size="sm" data-add=${list} @click=${() => { this.edit({ [list]: [...draft[list], { ...NEW_ITEMS[list] }] }); }}>${add}</void-button>
          </void-actions>
        </void-section-head>
        ${draft[list].map((item, index) => html`
          <fieldset class="item">
            <legend>${typeof item.name === "string" && item.name ? item.name : `${title} ${String(index + 1)}`}</legend>
            ${row(index)}
            <void-actions justify="end">
              <void-button size="sm" variant="ghost" @click=${() => { this.edit({ [list]: draft[list].filter((_, i) => i !== index) }); }}>Remove</void-button>
            </void-actions>
          </fieldset>`)}
      </void-section>`;

    const platforms = [...new Set([...COMMON_PLATFORMS, ...draft.platforms])];
    return html`
      <form @submit=${this.save} novalidate>
        ${this.renderImport()}
        ${this.renderIcon()}

        <void-section gap="stack">
          <void-section-head><h2>About the app</h2></void-section-head>
          <div class="pair">
            ${text("label", "Name", { required: true })}
            ${editing
              ? html`<void-field label="ID">
                  <void-input data-field="name" disabled .value=${draft.text.name ?? ""}></void-input>
                  <void-field-helper>The ID stays the same. Submit another app on its own.</void-field-helper>
                </void-field>`
              : text("name", "ID", { required: true, helper: "Lowercase letters, digits and hyphens. It can't change later" })}
          </div>
          ${text("tagline", "Tagline", { required: true, helper: "One line for the app's card" })}
          <void-field label="Description" required error=${problemOf("description", draft.text.description)}>
            <void-textarea rows="6" data-field="description" .value=${draft.text.description ?? ""}
              @void-input=${(event: Event) => { this.setText("description", valueOf(event)); }}></void-textarea>
            <void-field-helper>Plain text. Line breaks are kept</void-field-helper>
          </void-field>
          <div class="pair">
            ${text("version", "Version", { required: true })}
            ${text("category", "Category", { required: true, helper: "Such as productivity" })}
            ${text("license", "License", { required: true, helper: "Such as Apache-2.0" })}
          </div>
          ${text("tags", "Tags", {
            helper: "Optional lowercase words separated by commas, such as chat, agents", problemPath: tagsPath,
          })}
          <div class="pair">
            ${text("author.name", "Author", { required: true })}
            ${text("author.url", "Author's website", { type: "url", placeholder: "https://" })}
          </div>
          <div class="pair">
            ${text("repo_url", "Repository", { type: "url", placeholder: "https://" })}
            ${text("docs_url", "Documentation", { type: "url", placeholder: "https://" })}
          </div>
          <div class="pair">
            ${text("min_scope_version", "Oldest WorkFort version", { helper: "Leave empty if any version works" })}
            ${text("min_voidable_ui", "Oldest Voidable UI version", { helper: "Leave empty if any version works" })}
          </div>
        </void-section>

        <void-section gap="stack">
          <void-section-head><h2>Container</h2></void-section-head>
          <div>
            ${text("container.image", "Image", { required: true, placeholder: "ghcr.io/you/app:1.0.0@sha256:…" })}
            ${advice
              ? html`<p class="advice" data-image-advice data-ok=${String(advice.ok)}>${advice.text}</p>`
              : html`<p class="advice">Pin the image as repo:tag@sha256:digest, so that every fort runs what was reviewed.</p>`}
          </div>
          <div class="pair">
            ${text("container.port", "Port", { required: true })}
            ${text("container.health_path", "Health path", { helper: "Answers 200 when the app is ready" })}
          </div>
          <void-field label="Platforms" required error=${all.get("container.platforms") ?? nothing}>
            <div class="checks">
              ${platforms.map((platform) => html`
                <void-checkbox .checked=${draft.platforms.includes(platform)}
                  @void-change=${(event: Event) => {
                    const rest = draft.platforms.filter((item) => item !== platform);
                    this.edit({ platforms: detailOf<{ checked: boolean }>(event).checked ? [...rest, platform] : rest });
                  }}>${platform}</void-checkbox>`)}
            </div>
          </void-field>
        </void-section>

        ${items("env", "Variables", "Settings the container reads from its environment.", "Add variable", (i) => {
          const secret = draft.env[i]?.secret === true;
          return html`
            <div class="pair">
              ${itemText("env", i, "name", "Name", { required: true })}
              ${itemText("env", i, "default", "Default", { disabled: secret, helper: secret ? "A secret can't have a default" : "Can use ${WORKFORT_OIDC_ISSUER}, _AUDIENCE and _JWKS_URL" })}
            </div>
            ${itemText("env", i, "description", "Description", { required: true })}
            <div class="checks">
              ${flag("env", i, "required", "Required")}
              ${flag("env", i, "secret", "Secret", (on) => (on ? { secret: true, default: undefined } : { secret: undefined }))}
              ${flag("env", i, "generate", "Generate a random value", (on) => ({ generate: on ? "random32" : undefined }))}
            </div>`;
        })}

        ${items("volumes", "Volumes", "Where the app keeps its data, or reads files of the host.", "Add volume", (i) => html`
          <div class="pair">
            ${itemText("volumes", i, "name", "Name", { required: true })}
            ${itemText("volumes", i, "mount_path", "Mount path", { required: true, helper: "Each path can be used once" })}
            <void-field label="Kind">
              <void-select @void-change=${(event: Event) => { this.setItem("volumes", i, { kind: valueOf(event) }); }}>
                <select>
                  <option value="data" ?selected=${draft.volumes[i]?.kind !== "bind"}>Data, kept by the engine</option>
                  <option value="bind" ?selected=${draft.volumes[i]?.kind === "bind"}>Bind, a directory of the host</option>
                </select>
              </void-select>
            </void-field>
          </div>
          ${itemText("volumes", i, "description", "Description", { required: true })}
          <div class="checks">${flag("volumes", i, "read_only", "Read-only")}${flag("volumes", i, "required", "Required")}</div>`)}

        ${items("commands", "Slash commands", "Commands the app adds to chat.", "Add command", (i) => html`
          <div class="pair">
            ${itemText("commands", i, "name", "Name", { required: true, helper: "Without the slash" })}
            ${itemText("commands", i, "usage", "Usage", { helper: "Such as <title>" })}
          </div>
          ${itemText("commands", i, "description", "Description", { required: true })}`)}

        <void-section gap="stack">
          <void-section-head><h2>Submit</h2></void-section-head>
          <void-field label="Note to the reviewer" error=${refused.get("note") ?? nothing}>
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
            <void-button variant="ghost"><a href="/my-submissions">Cancel</a></void-button>
            <void-button variant="filled" type="submit" ?disabled=${saving}>
              ${saving ? "Saving…" : editing ? `Save revision ${String(editing.revision + 1)}` : "Submit for review"}
            </void-button>
          </void-actions>
        </void-section>
      </form>`;
  }

  private renderImport() {
    const { source, imported, editing } = this.state;
    const read = (text: string) => {
      this.set({ source: text, imported: text.trim() ? importManifest(text, this.rules) : undefined });
    };
    const use = () => {
      if (!imported?.ok) return;
      // The app of a submission can't change, so neither can its ID.
      const name = editing?.app?.name;
      const text = name === undefined ? imported.draft.text : { ...imported.draft.text, name };
      this.edit({ ...imported.draft, text });
      this.set({ checked: true, source: "", imported: undefined });
    };
    return html`
      <details class="import" ?open=${source !== ""}>
        <summary>Import a manifest from JSON</summary>
        <void-stack gap="inside">
          <void-dropzone accept=".json,application/json" max-size="65536"
            @void-files=${(event: Event) => {
              void detailOf<{ files: File[] }>(event).files[0]?.text().then(read);
            }}>
            <void-field label="Manifest">
              <void-textarea rows="8" class="mono" spellcheck="false" data-import .value=${source}
                @void-input=${(event: Event) => { read(valueOf(event)); }}></void-textarea>
              <void-field-helper>Paste the JSON of one app, or choose a file</void-field-helper>
            </void-field>
            <void-dropzone-trigger><void-button size="sm">Choose a file</void-button></void-dropzone-trigger>
          </void-dropzone>
          ${imported === undefined
            ? nothing
            : !imported.ok
              ? html`<void-alert color="error" data-import-error><void-alert-description>${imported.message}</void-alert-description></void-alert>`
              : html`
                <void-panel variant="bordered" data-import-preview>
                  <void-panel-header>
                    <void-panel-title>${imported.label || "Unnamed app"}</void-panel-title>
                    <void-panel-description>
                      ${[
                        imported.draft.text.version ?? "no version",
                        `${String(imported.draft.env.length)} variables`,
                        `${String(imported.draft.volumes.length)} volumes`,
                        `${String(imported.draft.commands.length)} commands`,
                      ].join(" · ")}
                    </void-panel-description>
                  </void-panel-header>
                  <void-panel-body>
                    <void-stack gap="inside">
                      <code class="image">${imported.draft.text["container.image"] ?? "no image"}</code>
                      ${imported.droppedIcon ? html`<p class="muted">Its icon_url is not used. Upload the icon below.</p>` : nothing}
                      ${imported.problems.size > 0 ? problemList(imported.problems) : html`<p class="muted">No problems found.</p>`}
                      <void-actions>
                        <void-button size="sm" variant="filled" data-use-import @click=${use}>Use this manifest</void-button>
                        <span class="muted">Replaces everything in the form.</span>
                      </void-actions>
                    </void-stack>
                  </void-panel-body>
                </void-panel>`}
        </void-stack>
      </details>`;
  }

  private renderIcon() {
    const { icon, iconError, uploading, refused } = this.state;
    const problem = iconError ?? refused.get("icon_sha256");
    return html`
      <void-section gap="stack">
        <void-section-head><h2>Icon</h2></void-section-head>
        <void-dropzone accept="image/png,image/webp" max-size=${ICON_MAX}
          @void-files=${(event: Event) => void this.upload(detailOf<{ files: File[] }>(event).files[0])}
          @void-reject=${(event: Event) => {
            const [first] = detailOf<{ rejected: { reason: string }[] }>(event).rejected;
            this.set({ iconError: first?.reason === "size" ? "The icon must be at most 128 KiB." : "The icon must be one PNG or WebP image." });
          }}>
          <div class="icon-upload">
            ${appIcon(icon?.url, "lg")}
            <void-stack gap="tight">
              <void-actions>
                <void-dropzone-trigger>
                  <void-button size="sm" ?disabled=${uploading}>${uploading ? "Uploading…" : icon ? "Replace icon" : "Upload icon"}</void-button>
                </void-dropzone-trigger>
                ${icon ? html`<void-button size="sm" variant="ghost" @click=${() => { this.set({ icon: undefined }); }}>Remove</void-button>` : nothing}
              </void-actions>
              <span class="muted">PNG or WebP, at most 128 KiB. Without one, the catalog shows a generic icon.</span>
              ${problem === undefined ? nothing : html`<span class="field-error" role="alert">${problem}</span>`}
            </void-stack>
          </div>
        </void-dropzone>
      </void-section>`;
  }
}

const problemList = (problems: Map<string, string>) => html`
  <void-alert color="error" data-problems>
    <void-alert-title>${problems.size === 1 ? "1 problem to fix" : `${String(problems.size)} problems to fix`}</void-alert-title>
    <void-alert-description>
      <ul>${[...problems].map(([path, message]) => html`<li><code>${path || "manifest"}</code> ${message}</li>`)}</ul>
    </void-alert-description>
  </void-alert>`;

customElements.define("armory-submit", SubmitPage);
