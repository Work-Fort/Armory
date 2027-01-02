// SPDX-License-Identifier: Apache-2.0
import { html, nothing, type LitElement } from "lit";
import { GetAppResponseSchema, type AppDetail, type CatalogApp } from "@workfort/proto";
import { ApiError, call } from "../lib/api";
import {
  composeFile, envFile, fillPlaceholders, hasPlaceholder, initialInputs, inputProblems, isSecret, random32, usedPlaceholders,
  type DeployInputs, type OidcValues,
} from "../lib/compose";
import { tagBadge } from "../lib/overflow";
import { checkAlert, checkFacts, checkFindings, pausedText } from "../lib/security-check";
import { orderTags } from "../lib/tags";
import {
  appIcon, backLink, coverageLabels, date, empty, failure, loading, outcomeState, outsideLink, valueOf, View,
} from "../lib/view";

const OIDC_LABELS: Record<keyof OidcValues, string> = {
  WORKFORT_OIDC_ISSUER: "OIDC issuer",
  WORKFORT_OIDC_AUDIENCE: "OIDC audience",
  WORKFORT_OIDC_JWKS_URL: "JWKS URL",
};

interface DetailState {
  detail?: AppDetail;
  error?: string | undefined;
  missing?: boolean;
}

export class DetailPage extends View<DetailState> {
  static override properties = { app: {} };
  /** The ID of the app. */
  declare app: string;
  protected state: DetailState = {};

  override connectedCallback(): void {
    super.connectedCallback();
    void this.load();
  }

  private readonly load = () => {
    this.set({ error: undefined });
    return this.attempt(
      async () => {
        const path = `/api/v1/apps/${encodeURIComponent(this.app)}`;
        const { app: detail } = await call(GetAppResponseSchema, path, { signal: this.signal });
        if (!detail?.app) throw new Error("The answer has no app.");
        document.title = `${detail.app.label} | WorkFort Apps`;
        this.set({ detail });
      },
      (message, error) => {
        this.set(error instanceof ApiError && error.status === 404 ? { missing: true } : { error: message });
      },
    );
  };

  protected override render() {
    const { detail, error, missing } = this.state;
    const app = detail?.app;
    if (missing) {
      return html`<void-page width="column">${empty("App not found", "It may have been removed from the catalog.",
        html`<void-button><a href="/">Browse all apps</a></void-button>`)}</void-page>`;
    }
    if (error !== undefined) return html`<void-page width="column">${failure(error, () => void this.load())}</void-page>`;
    if (!detail || !app) return html`<void-page width="column">${loading("the app")}</void-page>`;
    return html`
      <void-page width="full">
        <void-page-head>
          ${backLink("/", "All apps")}
          <div class="detail-title">
            ${appIcon(app.iconUrl, "lg")}
            <div>
              <h1>${app.label}</h1>
              <p>${app.tagline}</p>
            </div>
          </div>
        </void-page-head>
        ${checkAlert(app.securityScan)}
        <div class="detail">
          <div class="detail-main">
            ${checkFindings(app.securityScan)}
            <void-section>
              <void-section-head><h2>About</h2></void-section-head>
              <p class="prewrap">${app.description}</p>
            </void-section>
            ${app.commands.length > 0 ? commands(app) : nothing}
            <armory-install .app=${app}></armory-install>
          </div>
          <aside>${facts(app, detail)}</aside>
        </div>
      </void-page>`;
  }
}

const commands = (app: CatalogApp) => html`
  <void-section>
    <void-section-head><h2>Slash commands</h2></void-section-head>
    <void-description-list class="commands" justify="start">
      <dl>
        ${app.commands.map(({ name, usage, description }) => html`
          <div><dt>/${name}${usage ? ` ${usage}` : ""}</dt><dd>${description}</dd></div>`)}
      </dl>
    </void-description-list>
  </void-section>`;

/** One result for each platform. There is none for the whole app, because one platform says nothing about another. */
function scopeChecks({ verification }: CatalogApp) {
  if (!verification?.platforms.length) return "No published results";
  return html`<div class="scope-checks">${verification.platforms.map((p) => html`
    <div data-platform=${p.platform}>
      ${`${p.platform}: `}${outcomeState(p.outcome)}${` (WorkFort ${p.shellVersion})`}
      ${p.missingCoverage.length > 0 ? html`<div class="muted">${`Not covered: ${coverageLabels(p.missingCoverage)}`}</div>` : nothing}
    </div>`)}</div>`;
}

function facts(app: CatalogApp, detail: AppDetail) {
  const [tags = []] = orderTags([app]);
  const { author, container } = app;
  const publisher = detail.ownerHandle ?? detail.ownerDisplayName ?? (detail.ownerLogin && `${detail.ownerLogin} on GitHub`);
  const fact = (name: string, value: unknown) => html`<div><dt>${name}</dt><dd>${value}</dd></div>`;
  /** For a value that is too long to be beside its label. */
  const longFact = (name: string, value: unknown) => html`<div class="long-fact"><dt>${name}</dt><dd>${value}</dd></div>`;
  return html`
    <void-panel>
      <void-panel-body>
        <void-description-list class="facts">
          <dl>
            ${checkFacts(app.securityScan)}
            ${fact("Version", app.version)}
            ${author ? fact("Made by", author.url ? outsideLink(author.url, author.name) : author.name) : nothing}
            ${fact("License", app.license)}
            ${app.repoUrl || app.docsUrl
              ? fact("Links", html`<span class="links">
                  ${app.repoUrl ? outsideLink(app.repoUrl, "Code") : nothing}
                  ${app.docsUrl ? outsideLink(app.docsUrl, "Documentation") : nothing}
                </span>`)
              : nothing}
            ${fact("Tags", html`<span class="pills tags">${tags.map(tagBadge)}</span>`)}
            ${publisher ? fact("Published by", publisher) : nothing}
            ${fact("Platforms", container?.platforms.join(", "))}
            ${longFact("WorkFort checks", scopeChecks(app))}
            ${app.minScopeVersion
              ? fact("Needs", html`<span class="pills">
                  <void-badge size="sm" variant="outline">WorkFort ${app.minScopeVersion} or later</void-badge>
                </span>`)
              : nothing}
            ${longFact("Image", html`<code class="image">${container?.image}</code>`)}
            ${fact("Updated", date(detail.updatedAt))}
          </dl>
        </void-description-list>
      </void-panel-body>
    </void-panel>`;
}

interface InstallState {
  inputs: DeployInputs;
  oidc: Partial<OidcValues>;
  /** Variables whose value is shown. */
  revealed: Set<string>;
}

/** The ways to install an app: from Scope, or as a container on another host. */
export class InstallPanel extends View<InstallState> {
  static override properties = { app: { attribute: false } };
  declare app: CatalogApp;
  protected state: InstallState = { inputs: { env: {}, binds: {} }, oidc: {}, revealed: new Set() };

  /**
   * The values are made once: another secret on every render would never match a
   * copied file. They are set after the inputs exist, because void-input writes a
   * password that it starts with to an attribute, but not one that it gets later.
   */
  protected override firstUpdated(): void {
    const inputs = [...this.querySelectorAll<LitElement>("void-input")];
    void Promise.all(inputs.map((input) => input.updateComplete)).then(() => {
      this.set({ inputs: initialInputs(this.app) });
    });
  }

  private setEnv(name: string, value: string): void {
    const { inputs } = this.state;
    this.set({ inputs: { ...inputs, env: { ...inputs.env, [name]: value } } });
  }

  private setBind(name: string, value: string): void {
    const { inputs } = this.state;
    this.set({ inputs: { ...inputs, binds: { ...inputs.binds, [name]: value } } });
  }

  /** Fills a fort value into every variable whose default uses it. */
  private setOidc(name: keyof OidcValues, value: string): void {
    const oidc = { ...this.state.oidc, [name]: value };
    const env = { ...this.state.inputs.env };
    for (const item of this.app.container?.env ?? []) {
      if (item.default?.includes(`\${${name}}`)) env[item.name] = fillPlaceholders(item.default, oidc);
    }
    this.set({ oidc, inputs: { ...this.state.inputs, env } });
  }

  private toggle(name: string): void {
    const revealed = new Set(this.state.revealed);
    if (!revealed.delete(name)) revealed.add(name);
    this.set({ revealed });
  }

  protected override render() {
    const { app } = this;
    // Without the files for another host too: they would be a way around the pause.
    if (app.securityScan?.installsPaused) {
      return html`
        <void-section gap="stack">
          <void-section-head><h2>Install in WorkFort</h2></void-section-head>
          ${pausedText()}
        </void-section>`;
    }
    const { inputs, revealed } = this.state;
    const problems = inputProblems(app, inputs);
    const open = Object.keys(problems).length;
    const compose = composeFile(app, inputs);
    const catalogUrl = `${location.origin}/catalog.json`;
    const { env = [], volumes = [] } = app.container ?? {};
    const secrets = env.some(isSecret);
    const showSecrets = revealed.has("");
    return html`
      <void-section gap="stack">
        <void-section-head><h2>Install in WorkFort</h2></void-section-head>
        <ol class="steps">
          <li>Open WorkFort and go to <strong>Apps</strong>.</li>
          <li>Find <strong>${app.label}</strong> and select Install.</li>
        </ol>
        <div class="copy-row">
          <div>
            <span class="muted">If Apps does not list these apps, add this catalog URL:</span>
            <code data-catalog-url>${catalogUrl}</code>
          </div>
          <armory-copy .text=${catalogUrl} label="Copy URL"></armory-copy>
        </div>
      </void-section>

      <void-section gap="stack">
        <void-section-head>
          <h2>Run it on another host</h2>
          <p>Fill in the values here, then save both files in one directory on the host. Nothing you enter leaves this page.</p>
        </void-section-head>
        ${usedPlaceholders(app).map(
          (name) => html`
            <void-field label=${OIDC_LABELS[name]}>
              <void-input
                autocomplete="off" autocapitalize="none" data-oidc=${name}
                @void-input=${(event: Event) => { this.setOidc(name, valueOf(event)); }}
              ></void-input>
              <void-field-helper>Your fort's value for ${name}</void-field-helper>
            </void-field>`,
        )}
        ${env
          .filter((item) => !hasPlaceholder(item.default ?? ""))
          .map((item) => {
            const masked = isSecret(item) && !revealed.has(item.name);
            return html`
              <void-field
                label=${item.name}
                ?required=${item.required === true}
              >
                <div class="input-row">
                  <void-input
                    type=${masked ? "password" : "text"}
                    autocomplete="off" autocapitalize="none" spellcheck="false" data-env=${item.name}
                    .value=${inputs.env[item.name] ?? ""}
                    @void-input=${(event: Event) => { this.setEnv(item.name, valueOf(event)); }}
                  ></void-input>
                  ${isSecret(item)
                    ? html`<void-button aria-label=${`${masked ? "Show" : "Hide"} ${item.name}`}
                        @click=${() => { this.toggle(item.name); }}>${masked ? "Show" : "Hide"}</void-button>`
                    : nothing}
                  ${item.generate
                    ? html`<void-button aria-label=${`Generate another ${item.name}`}
                        @click=${() => { this.setEnv(item.name, random32()); }}>Regenerate</void-button>`
                    : nothing}
                </div>
                <void-field-helper>${item.generate ? `${item.description} (generated in your browser)` : item.description}</void-field-helper>
              </void-field>`;
          })}
        ${volumes.map((volume) =>
          volume.kind === "bind"
            ? html`
              <void-field
                label=${`Host path for ${volume.name}`}
                error=${inputs.binds[volume.name] ? (problems[`bind:${volume.name}`] ?? nothing) : nothing}
                ?required=${volume.required === true}
              >
                <void-input
                  placeholder="/srv/…" autocapitalize="none" spellcheck="false" data-bind=${volume.name}
                  @void-input=${(event: Event) => { this.setBind(volume.name, valueOf(event)); }}
                ></void-input>
                <void-field-helper>${volume.description}. Mounted at ${volume.mountPath}${volume.readOnly ? ", read-only" : ""}${volume.required ? "" : ". Leave empty to go without it"}</void-field-helper>
              </void-field>`
            : html`<p class="muted" data-volume-note>
                <strong>${volume.name}</strong> (${volume.mountPath}): ${volume.description}. Kept in the Docker volume
                <code>${app.name}-${volume.name}</code>, so it survives updates. Back it up yourself.
              </p>`,
        )}
        ${open > 0
          ? html`<void-alert color="warning" role="status" data-pending>
              <void-alert-description>
                ${open === 1 ? "1 value is" : `${String(open)} values are`} still missing:
                ${Object.keys(problems).map((key) => key.replace(/^env:/, "").replace(/^bind:/, "host path for ")).join(", ")}.
              </void-alert-description>
            </void-alert>`
          : nothing}
        <div class="file">
          <div class="file-head"><strong class="mono">docker-compose.yml</strong><armory-copy .text=${compose} label="Copy"></armory-copy></div>
          <void-code aria-label="docker-compose.yml"><pre><code data-compose>${compose}</code></pre></void-code>
        </div>
        ${env.length > 0
          ? html`<div class="file">
              <div class="file-head">
                <strong class="mono">.env</strong>
                <void-actions>
                  ${secrets
                    ? html`<void-button size="sm" @click=${() => { this.toggle(""); }}>
                        ${showSecrets ? "Hide secrets" : "Show secrets"}
                      </void-button>`
                    : nothing}
                  <armory-copy .text=${envFile(app, inputs)} label=${secrets ? "Copy with secrets" : "Copy"}></armory-copy>
                </void-actions>
              </div>
              <void-code aria-label=".env"><pre><code data-env-file>${envFile(app, inputs, { mask: !showSecrets })}</code></pre></void-code>
            </div>`
          : nothing}
      </void-section>`;
  }
}

customElements.define("armory-detail", DetailPage);
customElements.define("armory-install", InstallPanel);
