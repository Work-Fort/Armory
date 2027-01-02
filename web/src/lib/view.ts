// SPDX-License-Identifier: Apache-2.0
import { html, LitElement, nothing, type TemplateResult } from "lit";
import { ApiError, errorText } from "./api";
import { userName } from "./account";
import { session } from "./session";

/** A page or a part of one. It renders into the page itself, so the theme's styles apply. */
export abstract class View<State extends object> extends LitElement {
  protected abstract state: State;
  /** Ends the requests of a page that is no longer shown. */
  private readonly gone = new AbortController();

  protected override createRenderRoot(): HTMLElement {
    return this;
  }

  protected get signal(): AbortSignal {
    return this.gone.signal;
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.gone.abort();
  }

  protected set(change: Partial<State>): void {
    Object.assign(this.state, change);
    this.requestUpdate();
  }

  /** Runs `work` unless the page is gone, and gives an error to `failed`. */
  protected async attempt(work: () => Promise<void>, failed: (message: string, error: unknown) => void): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (this.signal.aborted) return;
      // The session ended meanwhile: the header and the page must show it.
      if (error instanceof ApiError && error.status === 401) void session.refresh();
      failed(errorText(error), error);
    }
  }
}

export const loading = (what: string) => html`<div class="loading"><void-spinner label=${`Loading ${what}`}></void-spinner></div>`;

export const failure = (message: string, retry?: () => void) => html`
  <void-alert color="error">
    <void-alert-description>${message}</void-alert-description>
    ${retry ? html`<void-alert-actions><void-button @click=${retry}>Try again</void-button></void-alert-actions>` : nothing}
  </void-alert>`;

export const empty = (title: string, text: string, action: TemplateResult | typeof nothing = nothing) => html`
  <void-empty bordered>
    <h2 class="empty-title">${title}</h2>
    <p>${text}</p>
    ${action === nothing ? nothing : html`<void-actions>${action}</void-actions>`}
  </void-empty>`;

const DATE = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const DATE_TIME = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function date(value: string | undefined, { time = false } = {}) {
  const parsed = new Date(value ?? "");
  if (Number.isNaN(parsed.getTime())) return html`<span>–</span>`;
  return html`<time datetime=${parsed.toISOString()}>${(time ? DATE_TIME : DATE).format(parsed)}</time>`;
}

const TIME = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });

/** A time, without the day if that is today: "Today, 10:42 AM". */
export function dayTime(value: string) {
  const parsed = new Date(value);
  return parsed.toDateString() === new Date().toDateString()
    ? html`<time datetime=${parsed.toISOString()}>Today, ${TIME.format(parsed)}</time>`
    : date(value, { time: true });
}

/** An app's icon, or the built-in one. Only icons that Armory hosts are ever loaded. */
export function appIcon(url: string | undefined, size: "sm" | "lg" = "sm") {
  const path = iconPath(url);
  return path === undefined
    ? html`<span class="app-icon" data-size=${size} data-generic aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round">
          <path d="M12 3 4 7.5v9L12 21l8-4.5v-9L12 3Zm-8 4.5 8 4.5m0 0 8-4.5M12 12v9" />
        </svg>
      </span>`
    : html`<img class="app-icon" data-size=${size} src=${path} alt="" loading="lazy" decoding="async" />`;
}

export const iconPath = (url: string | undefined) => /\/icons\/[0-9a-f]{64}\.(?:png|webp)$/.exec(url ?? "")?.[0];

/** A link that a publisher chose. Anything but https:// stays text. */
export const outsideLink = (url: string, text: string) =>
  /^https:\/\//.test(url) ? html`<a href=${url} target="_blank" rel="noopener noreferrer">${text}</a>` : html`${text}`;

/** The link to the list that a page belongs to. */
export const backLink = (href: string, text: string) => html`
  <a class="back" href=${href}>
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="m15 18-6-6 6-6" />
    </svg>${text}</a>`;

export const pager = (list: { total: number; page: number; limit: number }, go: (page: number) => void) =>
  list.total > list.limit
    ? html`<void-pagination
        total-items=${list.total}
        page-size=${list.limit}
        .value=${list.page}
        @void-change=${(event: CustomEvent<{ value: number }>) => {
          go(event.detail.value);
        }}
      ></void-pagination>`
    : nothing;

/** Where a submission or an app stands, as a dot and the word. */
export const statusState = (status: string) => {
  const color = { pending: "info", approved: "success", rejected: "error" }[status] ?? "default";
  return html`<void-state color=${color}>${status}</void-state>`;
};

const REVIEW_LABELS: Record<string, string> = { pending: "Not finished yet", approved: "Passed", rejected: "Not accepted" };

/** How the review of a publisher's own submission went. It never says that somebody looks at it. */
export const reviewState = (status: string) => {
  const color = { pending: "info", approved: "success", rejected: "error" }[status] ?? "default";
  return html`<void-state color=${color} data-review=${status}>${(Object.hasOwn(REVIEW_LABELS, status) ? REVIEW_LABELS[status] : undefined) ?? status}</void-state>`;
};

type Labels = Record<string, readonly [label: string, color: string]>;

const labelOf = (labels: Labels, value: string) =>
  (Object.hasOwn(labels, value) ? labels[value] : undefined) ?? (["Unknown", "default"] as const);

const badge = (labels: Labels, value: string) => {
  const [label, color] = labelOf(labels, value);
  return html`<void-badge size="sm" color=${color}>${label}</void-badge>`;
};

/** How a verification went. An outcome that this page doesn't know is no pass. */
const OUTCOMES: Labels = { passed: ["Passed", "success"], failed: ["Failed", "error"], inconclusive: ["Inconclusive", "warning"] };

export const outcomeBadge = (outcome: string) => badge(OUTCOMES, outcome);

/** The same as a dot and the word, for the app page. */
export const outcomeState = (outcome: string) => {
  const [label, color] = labelOf(OUTCOMES, outcome);
  return html`<void-state color=${color}>${label}</void-state>`;
};

/** How a candidate shell did in comparison with the stable one. */
export const comparisonBadge = (result: string) =>
  badge(
    {
      passed_to_failed: ["Regressed: failed", "error"],
      passed_to_inconclusive: ["Regressed: inconclusive", "warning"],
      unchanged: ["Unchanged", "success"],
      baseline_not_passed: ["Baseline did not pass", "default"],
      not_compared: ["Not compared", "default"],
    },
    result,
  );

const COVERAGE_LABELS: Record<string, string> = {
  source: "Source checks did not run",
  journeys: "No app journeys declared",
  other: "Other checks did not run",
};

/** What a verification left out. */
export const coverageLabel = (check: string) =>
  (Object.hasOwn(COVERAGE_LABELS, check) ? COVERAGE_LABELS[check] : undefined) ?? `Check did not run: ${check}`;

export const coverageLabels = (checks: readonly string[]) => checks.map(coverageLabel).join(", ");

/** Signs in and comes back to this page. The server checks and keeps the path meanwhile. */
export const signInButton = () => {
  const path = location.pathname + location.search;
  const href = path === "/" ? "/auth/login" : `/auth/login?return_to=${encodeURIComponent(path)}`;
  return html`<void-button variant="filled"><a href=${href}>Sign in</a></void-button>`;
};

/** The problems of a form, by the path of their field. */
export const problemList = (problems: Map<string, string>) => html`
  <void-alert color="error" data-problems>
    <void-alert-title>${problems.size === 1 ? "1 problem to fix" : `${String(problems.size)} problems to fix`}</void-alert-title>
    <void-alert-description>
      <ul>${[...problems].map(([path, message]) => html`<li><code>${path || "manifest"}</code> ${message}</li>`)}</ul>
    </void-alert-description>
  </void-alert>`;

/** The two kinds of submissions, as links between their pages. */
export const kindSwitch = (apps: string, workflows: string, current: "apps" | "workflows") => html`
  <void-nav-links class="kinds" role="navigation" aria-label="Kind">
    <a href=${apps} aria-current=${current === "apps" ? "page" : nothing}>Apps</a>
    <a href=${workflows} aria-current=${current === "workflows" ? "page" : nothing}>Workflows</a>
  </void-nav-links>`;

/** What to show instead of a page that needs a publisher. Undefined if the user may publish. */
export function publisherGate(purpose: string): TemplateResult | undefined {
  if (!session.known) return loading("your account");
  if (!session.user) return empty("Sign in first", purpose, signInButton());
  if (session.user.isBlocked) {
    return html`<void-alert color="error" data-blocked>
      <void-alert-title>This account may not publish</void-alert-title>
      <void-alert-description>
        An admin blocked ${userName(session.user.account, session.user.githubLogin)} from publishing. You can still browse and install apps.
      </void-alert-description>
    </void-alert>`;
  }
  return undefined;
}

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller names the type of the event
export const detailOf = <Detail>(event: Event) => (event as CustomEvent<Detail>).detail;
/** The new text of a void-input, void-textarea or void-select. */
export const valueOf = (event: Event) => detailOf<{ value: string }>(event).value;

/** A button that copies text and says so. */
export class CopyButton extends View<{ result: "" | "Copied" | "Copy failed" }> {
  static override properties = { text: { attribute: false }, label: {} };
  declare text: string;
  declare label: string;
  protected state: { result: "" | "Copied" | "Copy failed" } = { result: "" };

  protected override render() {
    return html`<void-button size="sm" @click=${() => void this.copy()}>
      <span aria-live="polite">${this.state.result || this.label}</span>
    </void-button>`;
  }

  private async copy(): Promise<void> {
    let result: "Copied" | "Copy failed" = "Copied";
    try {
      await navigator.clipboard.writeText(this.text);
    } catch {
      result = "Copy failed";
    }
    this.set({ result });
    setTimeout(() => {
      this.set({ result: "" });
    }, 2000);
  }
}
customElements.define("armory-copy", CopyButton);
