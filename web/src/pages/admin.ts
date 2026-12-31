// SPDX-License-Identifier: Apache-2.0
// The admin console: the frame with its navigation, and its lists. review.ts has
// the page of one submission.
import { create } from "@bufbuild/protobuf";
import { html, nothing, type TemplateResult } from "lit";
import {
  AddAdminRequestSchema, BlockPublisherRequestSchema, DelistAppRequestSchema, ListAdminsResponseSchema,
  ListAdminSubmissionsResponseSchema, ListAppsResponseSchema, ListAuditLogResponseSchema,
  ListBlockedPublishersResponseSchema, ListCandidateRegressionsResponseSchema, toWireJson, TransferAppOwnerRequestSchema,
  type AdminEntry, type AuditLogEntry, type BlockedPublisher, type CatalogApp, type ListAdminsResponse,
  type ListAdminSubmissionsResponse, type ListAppsResponse, type ListAuditLogResponse, type ListBlockedPublishersResponse,
  type ListCandidateRegressionsResponse,
} from "@workfort/proto";
import { call, query, run } from "../lib/api";
import { overflowMenu, pillRow } from "../lib/overflow";
import { session } from "../lib/session";
import { appIcon, comparisonBadge, date, empty, failure, loading, pager, signInButton, statusState, valueOf, View } from "../lib/view";
import { shellResult } from "./review";

const LIMIT = 25;

/** The sections in the row. The others are in the menu at its end. */
const SECTIONS_SHOWN = 3;

const SECTIONS = [
  ["/admin", "Submissions"],
  ["/admin/apps", "Published apps"],
  ["/admin/regressions", "Regressions"],
  ["/admin/admins", "Admins"],
  ["/admin/blocked", "Blocked publishers"],
  ["/admin/audit", "Audit log"],
] as const;

/** Every page under /admin. The server checks each request; this only hides what would be refused. */
export function adminPage(path: string): TemplateResult {
  if (!session.known) return html`<void-page>${loading("your account")}</void-page>`;
  if (!session.user?.isAdmin) {
    return html`<void-page>${empty("Admins only", "This part of Armory is for its admins.", session.user ? html`<void-button><a href="/">Browse apps</a></void-button>` : signInButton())}</void-page>`;
  }
  const [, id] = /^\/admin\/submissions\/([\w-]+)$/.exec(path) ?? [];
  const sections = SECTIONS.map(([href, label]) => ({ href, label, current: href === path || (href === "/admin" && id !== undefined) }));
  return html`
    <void-page width="full">
      <void-page-head>
        <h1>Moderation</h1>
      </void-page-head>
      <nav class="admin-nav" aria-label="Moderation">
        <void-nav-links>
          ${sections.slice(0, SECTIONS_SHOWN).map(({ href, label, current }) => html`<a href=${href} aria-current=${current ? "page" : nothing}>${label}</a>`)}
        </void-nav-links>
        ${overflowMenu("More moderation sections", sections.slice(SECTIONS_SHOWN))}
      </nav>
      ${id !== undefined ? html`<armory-review .submission=${id}></armory-review>` : section(path)}
    </void-page>`;
}

function section(path: string): TemplateResult {
  switch (path) {
    case "/admin":
      return html`<armory-queue></armory-queue>`;
    case "/admin/apps":
      return html`<armory-published></armory-published>`;
    case "/admin/regressions":
      return html`<armory-regressions></armory-regressions>`;
    case "/admin/admins":
      return html`<armory-admins></armory-admins>`;
    case "/admin/blocked":
      return html`<armory-blocked></armory-blocked>`;
    case "/admin/audit":
      return html`<armory-audit></armory-audit>`;
  }
  return empty("Page not found", "Choose one of the sections above.");
}

interface Page {
  total: number;
  page: number;
  limit: number;
}

interface ListState<List> {
  list?: List | undefined;
  error?: string | undefined;
}

/** A list that is loaded page by page. */
abstract class ListView<List extends Page, State extends ListState<List> = ListState<List>> extends View<State> {
  protected abstract fetchPage(page: number): Promise<List>;
  protected abstract renderList(list: List): TemplateResult;
  private latest = 0;

  override connectedCallback(): void {
    super.connectedCallback();
    void this.load(1);
  }

  protected async load(page = this.state.list?.page ?? 1): Promise<void> {
    const request = ++this.latest;
    await this.attempt(
      async () => {
        const list = await this.fetchPage(page);
        // An action can empty the last page.
        const last = Math.max(1, Math.ceil(list.total / list.limit));
        if (request !== this.latest) return;
        if (page > last) await this.load(last);
        else this.set({ list, error: undefined } as Partial<State>);
      },
      (error) => {
        if (request === this.latest) this.set({ error } as Partial<State>);
      },
    );
  }

  protected renderPage(): TemplateResult {
    const { list, error } = this.state;
    if (error !== undefined) return failure(error, () => void this.load());
    if (!list) return loading("the list");
    return html`${this.renderList(list)}${pager(list, (page) => void this.load(page))}`;
  }
}

const WARNING_LABELS: Record<string, string> = {
  registry_owner_mismatch: "Registry owner",
  previously_delisted: "Was delisted",
  image_changed: "Image",
  env_changed: "Variables",
  volumes_changed: "Volumes",
  icon_changed: "Icon",
  verification_missing: "Not verified",
  verification_failed: "Verification failed",
  verification_inconclusive: "Verification inconclusive",
  candidate_regression: "Candidate regression",
};

/** Warnings about what is wrong, and not only about what changed. */
const SERIOUS = [
  "registry_owner_mismatch", "previously_delisted", "verification_failed", "verification_inconclusive", "candidate_regression",
];

const isSerious = ({ code }: { code: string }) => SERIOUS.includes(code);

/** What is wrong comes first, so that a short row never hides it behind a mere change. */
const warningPills = (warnings: readonly { code: string }[]) =>
  pillRow([...warnings].sort((a, b) => Number(isSerious(b)) - Number(isSerious(a))).map((warning) => html`
    <void-badge size="sm" variant="outline" color=${isSerious(warning) ? "warning" : "default"}>${WARNING_LABELS[warning.code] ?? warning.code}</void-badge>`));

export class QueuePage extends ListView<ListAdminSubmissionsResponse, ListState<ListAdminSubmissionsResponse> & { status: string }> {
  protected state: ListState<ListAdminSubmissionsResponse> & { status: string } = { status: "pending" };

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = "Submissions | Armory moderation";
  }

  protected fetchPage(page: number) {
    const path = `/api/v1/admin/submissions${query({ status: this.state.status, page, limit: LIMIT })}`;
    return call(ListAdminSubmissionsResponseSchema, path, { signal: this.signal });
  }

  protected override render() {
    return html`
      <void-section gap="stack">
        <void-segmented-control aria-label="Status" value=${this.state.status}
          @void-change=${(event: Event) => {
            this.set({ status: valueOf(event), list: undefined });
            void this.load(1);
          }}>
          <void-segmented-control-item value="pending">Pending</void-segmented-control-item>
          <void-segmented-control-item value="approved">Approved</void-segmented-control-item>
          <void-segmented-control-item value="rejected">Rejected</void-segmented-control-item>
        </void-segmented-control>
        ${this.renderPage()}
      </void-section>`;
  }

  protected renderList(list: ListAdminSubmissionsResponse) {
    if (list.total === 0) return empty("Nothing here", `There are no ${this.state.status} submissions.`);
    return html`
      <void-table stack hoverable aria-label="Submissions">
        <table>
          <thead>
            <tr><th data-stack="title">App</th><th>Submitted by</th><th>Kind</th><th>To check</th><th>Waiting since</th></tr>
          </thead>
          <tbody>
            ${list.items.map(({ submission, publishedApp, warnings }) => html`
              <tr>
                <td>
                  <a class="app-link" href=${`/admin/submissions/${submission?.id ?? ""}`}>
                    ${appIcon(submission?.app?.iconUrl)}
                    <span>${submission?.app?.label} <span class="muted">${submission?.app?.version}</span></span>
                  </a>
                </td>
                <td>${submission?.submitterGithubLogin}</td>
                <td class="nowrap">${publishedApp ? "Update" : "New app"}, revision ${submission?.revision}</td>
                <td>
                  ${warnings.length === 0 ? html`<span class="muted">Nothing flagged</span>` : warningPills(warnings)}
                </td>
                <td class="nowrap">${date(submission?.createdAt, { time: true })}</td>
              </tr>`)}
          </tbody>
        </table>
      </void-table>`;
  }
}

/** The fields of a dialog or form that names a GitHub user. */
interface NamedUser {
  id: string;
  login: string;
}

const userFields = (user: NamedUser, change: (user: NamedUser) => void) => html`
  <div class="pair">
    <void-field label="GitHub login" required>
      <void-input data-login autocomplete="off" autocapitalize="none" spellcheck="false" .value=${user.login}
        @void-input=${(event: Event) => { change({ ...user, login: valueOf(event).trim() }); }}></void-input>
    </void-field>
    <void-field label="GitHub user ID" required>
      <void-input data-user-id inputmode="numeric" autocomplete="off" .value=${user.id}
        @void-input=${(event: Event) => { change({ ...user, id: valueOf(event).trim() }); }}></void-input>
      <void-field-helper>The number at api.github.com/users/&lt;login&gt;</void-field-helper>
    </void-field>
  </div>`;

const isNamed = ({ id, login }: NamedUser) => /^[1-9]\d{0,14}$/.test(id) && login !== "";

export const DELIST_NOTICE =
  "Delisting hides this app from the catalog only. Copies already installed in forts keep running, and WorkFort does not warn about delisted apps yet.";

interface PublishedState {
  q: string;
  /** What the admin is about to do. */
  action?: { kind: "delist" | "transfer"; app: CatalogApp } | undefined;
  reason: string;
  user: NamedUser;
  busy: boolean;
  actionError?: string | undefined;
  done: string;
  /** Delisted here. The public list can still have them for a minute. */
  delisted: Set<string>;
}

export class PublishedPage extends ListView<ListAppsResponse, ListState<ListAppsResponse> & PublishedState> {
  protected state: ListState<ListAppsResponse> & PublishedState = {
    q: "", reason: "", user: { id: "", login: "" }, busy: false, done: "", delisted: new Set(),
  };
  private timer: ReturnType<typeof setTimeout> | undefined;

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = "Published apps | Armory moderation";
  }

  protected fetchPage(page: number) {
    const path = `/api/v1/apps${query({ q: this.state.q.trim(), page, limit: LIMIT })}`;
    return call(ListAppsResponseSchema, path, { signal: this.signal });
  }

  private readonly act = async () => {
    const { action, reason, user, delisted } = this.state;
    if (!action) return;
    const { kind, app } = action;
    this.set({ busy: true, actionError: undefined });
    await this.attempt(
      async () => {
        const json =
          kind === "delist"
            ? toWireJson(DelistAppRequestSchema, create(DelistAppRequestSchema, { reason: reason.trim() }))
            : toWireJson(
                TransferAppOwnerRequestSchema,
                create(TransferAppOwnerRequestSchema, { githubUserId: BigInt(user.id), githubLogin: user.login }),
              );
        await run(`/api/v1/admin/apps/${app.id}/${kind === "delist" ? "delist" : "transfer-owner"}`, { method: "POST", json });
        this.set({
          action: undefined,
          busy: false,
          done: kind === "delist" ? `${app.label} is delisted.` : `${app.label} now belongs to ${user.login}.`,
          delisted: kind === "delist" ? new Set([...delisted, app.id]) : delisted,
        });
      },
      (actionError) => { this.set({ busy: false, actionError }); },
    );
  };

  protected override render() {
    const { q, done } = this.state;
    return html`
      <void-section gap="stack">
        <void-input type="search" aria-label="Search published apps" placeholder="Search published apps" maxlength="100" .value=${q}
          @void-input=${(event: Event) => {
            this.set({ q: valueOf(event) });
            clearTimeout(this.timer);
            this.timer = setTimeout(() => void this.load(1), 250);
          }}></void-input>
        ${done
          ? html`<void-alert color="success" data-done><void-alert-description>${done} Public lists can take a minute to follow.</void-alert-description></void-alert>`
          : nothing}
        ${this.renderPage()}
      </void-section>
      ${this.renderDialog()}`;
  }

  protected renderList(list: ListAppsResponse) {
    if (list.items.length === 0) return empty("No apps found", this.state.q ? "Try other words." : "Nothing is published yet.");
    const open = (kind: "delist" | "transfer", app: CatalogApp) => () => {
      this.set({ action: { kind, app }, reason: "", user: { id: "", login: "" }, actionError: undefined });
    };
    return html`
      <void-table stack hoverable aria-label="Published apps">
        <table>
          <thead><tr><th data-stack="title">App</th><th>Owner</th><th>Category</th><th>Updated</th><th data-stack="actions">Actions</th></tr></thead>
          <tbody>
            ${list.items.map(({ app, ownerLogin, updatedAt }) => app === undefined ? nothing : html`
              <tr>
                <td><a class="app-link" href=${`/apps/${app.id}`}>${appIcon(app.iconUrl)}<span>${app.label} <span class="muted">${app.version}</span></span></a></td>
                <td>${ownerLogin}</td>
                <td>${app.category}</td>
                <td class="nowrap">${date(updatedAt)}</td>
                <td>
                  ${this.state.delisted.has(app.id)
                    ? statusState("delisted")
                    : html`<void-actions>
                        <void-button size="sm" variant="ghost" @click=${open("transfer", app)}>Transfer</void-button>
                        <void-button size="sm" color="error" data-delist=${app.id} @click=${open("delist", app)}>Delist</void-button>
                      </void-actions>`}
                </td>
              </tr>`)}
          </tbody>
        </table>
      </void-table>`;
  }

  private renderDialog() {
    const { action, reason, user, busy, actionError } = this.state;
    const close = () => { this.set({ action: undefined }); };
    const delist = action?.kind !== "transfer";
    const ready = delist ? reason.trim() !== "" : isNamed(user);
    return html`
      <void-dialog ?open=${action !== undefined} @void-close=${close}>
        <void-dialog-title>${delist ? "Delist" : "Transfer"} ${action?.app.label}</void-dialog-title>
        <void-dialog-description>
          ${delist ? DELIST_NOTICE : "The new owner can submit updates from then on. Pending submissions of the old owner are rejected."}
        </void-dialog-description>
        <void-dialog-body>
          <void-stack gap="inside">
            ${delist
              ? html`<void-field label="Reason" required>
                  <void-textarea rows="3" maxlength="1000" data-reason .value=${reason}
                    @void-input=${(event: Event) => { this.set({ reason: valueOf(event) }); }}></void-textarea>
                  <void-field-helper>Recorded in the audit log</void-field-helper>
                </void-field>`
              : userFields(user, (next) => { this.set({ user: next }); })}
            ${actionError === undefined ? nothing : failure(actionError)}
          </void-stack>
        </void-dialog-body>
        <void-dialog-actions>
          <void-button @click=${close}>Cancel</void-button>
          <void-button variant="filled" color=${delist ? "error" : "default"} data-confirm ?disabled=${!ready || busy} @click=${this.act}>
            ${delist ? "Delist app" : "Transfer app"}
          </void-button>
        </void-dialog-actions>
      </void-dialog>`;
  }
}

interface UserListState {
  user: NamedUser;
  reason: string;
  busy: boolean;
  actionError?: string | undefined;
}

/** A list of GitHub users that an admin can add to and remove from. */
abstract class UserListView<List extends Page, State extends ListState<List> & UserListState> extends ListView<List, State> {
  protected async change(work: () => Promise<void>): Promise<void> {
    const set = (state: Partial<UserListState>) => { this.set(state as Partial<State>); };
    set({ busy: true, actionError: undefined });
    await this.attempt(
      async () => {
        await work();
        set({ busy: false });
        await this.load();
      },
      (actionError) => { set({ busy: false, actionError }); },
    );
  }

  protected renderActionError() {
    return this.state.actionError === undefined ? nothing : failure(this.state.actionError);
  }
}

export class AdminsPage extends UserListView<ListAdminsResponse, ListState<ListAdminsResponse> & UserListState & { bootstrap: boolean }> {
  protected state: ListState<ListAdminsResponse> & UserListState & { bootstrap: boolean } = {
    user: { id: "", login: "" }, reason: "", busy: false, bootstrap: false,
  };

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = "Admins | Armory moderation";
  }

  protected async fetchPage(page: number) {
    const list = await call(ListAdminsResponseSchema, `/api/v1/admin/admins${query({ page, limit: LIMIT })}`, { signal: this.signal });
    // The configured admins come first, so the first page tells what the caller is.
    const own = list.items.find(({ githubUserId }) => githubUserId === session.user?.githubUserId);
    if (own) this.set({ bootstrap: own.isBootstrap });
    return list;
  }

  private readonly add = (event: Event) => {
    event.preventDefault();
    const { user } = this.state;
    if (!isNamed(user)) return;
    void this.change(async () => {
      const json = toWireJson(AddAdminRequestSchema, create(AddAdminRequestSchema, { githubUserId: BigInt(user.id), githubLogin: user.login }));
      await run("/api/v1/admin/admins", { method: "POST", json });
      this.set({ user: { id: "", login: "" } });
    });
  };

  protected override render() {
    const { user, busy, bootstrap, list } = this.state;
    return html`
      <void-section gap="stack">
        ${!list ? nothing : bootstrap
          ? html`
            <form class="add-user" data-add-admin @submit=${this.add}>
              ${userFields(user, (next) => { this.set({ user: next }); })}
              <void-button type="submit" variant="filled" ?disabled=${busy || !isNamed(user)}>Add admin</void-button>
            </form>`
          : html`<void-alert data-read-only><void-alert-description>
              Only admins from Armory's configuration can add or remove admins. You can see the list.
            </void-alert-description></void-alert>`}
        ${this.renderActionError()}
        ${this.renderPage()}
      </void-section>`;
  }

  protected renderList(list: ListAdminsResponse) {
    const { bootstrap, busy } = this.state;
    const remove = ({ githubUserId }: AdminEntry) => () =>
      void this.change(() => run(`/api/v1/admin/admins/${String(githubUserId)}`, { method: "DELETE" }));
    return html`
      <void-table stack aria-label="Admins">
        <table>
          <thead><tr><th data-stack="title">GitHub login</th><th>User ID</th><th>Added</th><th data-stack="actions">${bootstrap ? "Actions" : "Source"}</th></tr></thead>
          <tbody>
            ${list.items.map((item) => html`
              <tr>
                <td>${item.githubLogin ?? html`<span class="muted">Not recorded</span>`}</td>
                <td class="mono">${String(item.githubUserId)}</td>
                <td>${item.isBootstrap ? "From the configuration" : date(item.createdAt)}</td>
                <td>${item.isBootstrap
                  ? html`<void-badge size="sm" variant="outline">Configured</void-badge>`
                  : bootstrap
                    ? html`<void-button size="sm" color="error" data-remove ?disabled=${busy} @click=${remove(item)}>Remove</void-button>`
                    : html`<void-badge size="sm">Added</void-badge>`}</td>
              </tr>`)}
          </tbody>
        </table>
      </void-table>`;
  }
}

export class BlockedPage extends UserListView<ListBlockedPublishersResponse, ListState<ListBlockedPublishersResponse> & UserListState> {
  protected state: ListState<ListBlockedPublishersResponse> & UserListState = {
    user: {
      // The review page links here with the submitter filled in.
      id: new URLSearchParams(location.search).get("id") ?? "",
      login: new URLSearchParams(location.search).get("login") ?? "",
    },
    reason: "",
    busy: false,
  };

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = "Blocked publishers | Armory moderation";
  }

  protected fetchPage(page: number) {
    const path = `/api/v1/admin/blocked-publishers${query({ page, limit: LIMIT })}`;
    return call(ListBlockedPublishersResponseSchema, path, { signal: this.signal });
  }

  private readonly block = (event: Event) => {
    event.preventDefault();
    const { user, reason } = this.state;
    if (!isNamed(user) || !reason.trim()) return;
    void this.change(async () => {
      const json = toWireJson(
        BlockPublisherRequestSchema,
        create(BlockPublisherRequestSchema, { githubUserId: BigInt(user.id), githubLogin: user.login, reason: reason.trim() }),
      );
      await run("/api/v1/admin/blocked-publishers", { method: "POST", json });
      this.set({ user: { id: "", login: "" }, reason: "" });
    });
  };

  protected override render() {
    const { user, reason, busy } = this.state;
    return html`
      <void-section gap="stack">
        <form class="add-user" @submit=${this.block}>
          ${userFields(user, (next) => { this.set({ user: next }); })}
          <void-field label="Reason" required>
            <void-input maxlength="1000" data-reason .value=${reason} @void-input=${(event: Event) => { this.set({ reason: valueOf(event) }); }}></void-input>
            <void-field-helper>Only admins see it</void-field-helper>
          </void-field>
          <void-button type="submit" variant="filled" color="error" ?disabled=${busy || !isNamed(user) || !reason.trim()}>Block publisher</void-button>
        </form>
        <p class="muted">A blocked publisher can't submit, edit or withdraw. Their published apps stay listed until you delist them.</p>
        ${this.renderActionError()}
        ${this.renderPage()}
      </void-section>`;
  }

  protected renderList(list: ListBlockedPublishersResponse) {
    if (list.total === 0) return empty("Nobody is blocked", "Blocked publishers are listed here.");
    const unblock = ({ githubUserId }: BlockedPublisher) => () =>
      void this.change(() => run(`/api/v1/admin/blocked-publishers/${String(githubUserId)}`, { method: "DELETE" }));
    return html`
      <void-table stack aria-label="Blocked publishers">
        <table>
          <thead><tr><th data-stack="title">GitHub login</th><th>User ID</th><th>Reason</th><th>Blocked</th><th data-stack="actions">Actions</th></tr></thead>
          <tbody>
            ${list.items.map((item) => html`
              <tr>
                <td>${item.githubLogin}</td>
                <td class="mono">${String(item.githubUserId)}</td>
                <td class="prewrap">${item.reason}</td>
                <td>${date(item.createdAt)}</td>
                <td><void-button size="sm" ?disabled=${this.state.busy} @click=${unblock(item)}>Unblock</void-button></td>
              </tr>`)}
          </tbody>
        </table>
      </void-table>`;
  }
}

type RegressionsState = ListState<ListCandidateRegressionsResponse> & { version: string };

/** The published apps that got worse in a candidate shell. */
export class RegressionsPage extends ListView<ListCandidateRegressionsResponse, RegressionsState> {
  protected state: RegressionsState = { version: "" };
  private timer: ReturnType<typeof setTimeout> | undefined;

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = "Regressions | Armory moderation";
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    clearTimeout(this.timer);
  }

  protected fetchPage(page: number) {
    const path = `/api/v1/admin/verifications/regressions${query({ shell_version: this.state.version.trim(), page, limit: LIMIT })}`;
    return call(ListCandidateRegressionsResponseSchema, path, { signal: this.signal });
  }

  protected override render() {
    return html`
      <void-section gap="stack">
        <void-field label="WorkFort version">
          <void-input placeholder="Filter by WorkFort version" autocomplete="off" autocapitalize="none" spellcheck="false" data-version
            .value=${this.state.version}
            @void-input=${(event: Event) => {
              this.set({ version: valueOf(event) });
              clearTimeout(this.timer);
              this.timer = setTimeout(() => void this.load(1), 250);
            }}></void-input>
        </void-field>
        ${this.renderPage()}
      </void-section>`;
  }

  protected renderList(list: ListCandidateRegressionsResponse) {
    const n = list.notCompared;
    // An empty list says nothing about the builds that were not compared.
    return html`
      ${n > 0 ? html`<void-alert color="caution" data-not-compared><void-alert-description>${n === 1
        ? "1 published platform build had a candidate run with no matching stable baseline."
        : `${String(n)} published platform builds had candidate runs with no matching stable baseline.`}</void-alert-description></void-alert>` : nothing}
      ${list.items.length === 0
        ? empty("No regressions found", "Published apps that fail on a candidate WorkFort release appear here.")
        : html`
          <void-table stack hoverable aria-label="Candidate regressions">
            <table>
              <thead><tr><th data-stack="title">App</th><th>Platform</th><th>Candidate</th><th>Stable baseline</th><th>Change</th><th>Recorded</th></tr></thead>
              <tbody>
                ${list.items.map(({ appId, submissionId, comparison }) => html`
                  <tr>
                    <td><a href=${`/admin/submissions/${submissionId}`}>${appId}</a></td>
                    <td>${comparison?.candidate?.platform}</td>
                    <td>${shellResult(comparison?.candidate)}</td>
                    <td>${shellResult(comparison?.baseline)}</td>
                    <td>${comparisonBadge(comparison?.result ?? "")}</td>
                    <td>${date(comparison?.candidate?.createdAt, { time: true })}</td>
                  </tr>`)}
              </tbody>
            </table>
          </void-table>`}`;
  }
}

/** The details of an action as "name: value" lines. */
export const auditDetails = ({ details }: AuditLogEntry) =>
  Object.entries(details ?? {})
    .filter(([, value]) => value !== null && !(Array.isArray(value) && value.length === 0))
    .map(([name, value]) => `${name.replaceAll("_", " ")}: ${typeof value === "string" ? value : JSON.stringify(value)}`);

export class AuditPage extends ListView<ListAuditLogResponse> {
  protected state: ListState<ListAuditLogResponse> = {};

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = "Audit log | Armory moderation";
  }

  protected fetchPage(page: number) {
    return call(ListAuditLogResponseSchema, `/api/v1/admin/audit-log${query({ page, limit: LIMIT })}`, { signal: this.signal });
  }

  protected override render() {
    return html`<void-section gap="stack">${this.renderPage()}</void-section>`;
  }

  protected renderList(list: ListAuditLogResponse) {
    if (list.total === 0) return empty("No actions yet", "Every change an admin makes is recorded here.");
    return html`
      <void-table stack aria-label="Audit log">
        <table>
          <thead><tr><th>When</th><th data-stack="title">Action</th><th>Admin</th><th>Target</th><th>Details</th></tr></thead>
          <tbody>
            ${list.items.map((item) => html`
              <tr>
                <td class="nowrap">${date(item.createdAt, { time: true })}</td>
                <td>${item.action.replaceAll("_", " ")}</td>
                <td>${item.actorGithubLogin}</td>
                <td class="mono break">${item.targetType} ${item.targetId}</td>
                <td class="audit-details">${auditDetails(item).map((line) => html`<div>${line}</div>`)}</td>
              </tr>`)}
          </tbody>
        </table>
      </void-table>`;
  }
}

customElements.define("armory-queue", QueuePage);
customElements.define("armory-published", PublishedPage);
customElements.define("armory-regressions", RegressionsPage);
customElements.define("armory-admins", AdminsPage);
customElements.define("armory-blocked", BlockedPage);
customElements.define("armory-audit", AuditPage);
