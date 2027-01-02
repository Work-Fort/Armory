// SPDX-License-Identifier: Apache-2.0
// The admin console: the frame with its navigation, and its lists. review.ts has
// the page of one submission.
import { create } from "@bufbuild/protobuf";
import { html, nothing, type TemplateResult } from "lit";
import {
  AddAdminRequestSchema, BlockPublisherRequestSchema, ListAdminsResponseSchema,
  ListAdminSubmissionsResponseSchema, ListAppsResponseSchema, ListAuditLogResponseSchema,
  ListBlockedPublishersResponseSchema, ListCandidateRegressionsResponseSchema, toWireJson,
  type AdminEntry, type AuditLogEntry, type BlockedPublisher, type ListAdminsResponse,
  type ListAdminSubmissionsResponse, type ListAuditLogResponse, type ListBlockedPublishersResponse,
  type ListCandidateRegressionsResponse,
} from "@workfort/proto";
import { isNamed, userFieldsOf, userId, userName, userPath, type NamedUser } from "../lib/account";
import { call, query, run } from "../lib/api";
import { ListView, type ListState, type Page } from "../lib/list-view";
import { LIMIT, PublishedView, statusControl, userFields, warningPills } from "../lib/moderation";
import { overflowMenu } from "../lib/overflow";
import { session } from "../lib/session";
import { appIcon, comparisonBadge, date, empty, failure, loading, signInButton, valueOf } from "../lib/view";
import { shellResult } from "./review";
import "./admin-workflows";


/** The sections in the row. The others are in the menu at its end. */
const SECTIONS_SHOWN = 3;

const SECTIONS = [
  ["/admin", "Submissions"],
  ["/admin/apps", "Published apps"],
  ["/admin/regressions", "Regressions"],
  ["/admin/workflows", "Workflow submissions"],
  ["/admin/published-workflows", "Published workflows"],
  ["/admin/admins", "Admins"],
  ["/admin/blocked", "Blocked publishers"],
  ["/admin/audit", "Audit log"],
] as const;

/** Every page under /admin. The server checks each request; this only hides what would be refused. */
export function adminPage(path: string): TemplateResult {
  if (!session.known) return html`<void-page width="column">${loading("your account")}</void-page>`;
  if (!session.user?.isAdmin) {
    return html`<void-page width="column">${empty("Admins only", "This page is for WorkFort Apps admins.", session.user ? html`<void-button><a href="/">Browse apps</a></void-button>` : signInButton())}</void-page>`;
  }
  const [, kind, id] = /^\/admin\/(submissions|workflows)\/([\w-]+)$/.exec(path) ?? [];
  const current = id === undefined ? path : kind === "workflows" ? "/admin/workflows" : "/admin";
  const sections = SECTIONS.map(([href, label]) => ({ href, label, current: href === current }));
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
      ${id === undefined
        ? section(path)
        : kind === "workflows"
          ? html`<armory-workflow-review .submission=${id}></armory-workflow-review>`
          : html`<armory-review .submission=${id}></armory-review>`}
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
    case "/admin/workflows":
      return html`<armory-workflow-queue></armory-workflow-queue>`;
    case "/admin/published-workflows":
      return html`<armory-published-workflows></armory-published-workflows>`;
    case "/admin/admins":
      return html`<armory-admins></armory-admins>`;
    case "/admin/blocked":
      return html`<armory-blocked></armory-blocked>`;
    case "/admin/audit":
      return html`<armory-audit></armory-audit>`;
  }
  return empty("Page not found", "Choose one of the sections above.");
}

export class QueuePage extends ListView<ListAdminSubmissionsResponse, ListState<ListAdminSubmissionsResponse> & { status: string }> {
  protected state: ListState<ListAdminSubmissionsResponse> & { status: string } = { status: "pending" };

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = "Submissions | WorkFort Apps moderation";
  }

  protected fetchPage(page: number) {
    const path = `/api/v1/admin/submissions${query({ status: this.state.status, page, limit: LIMIT })}`;
    return call(ListAdminSubmissionsResponseSchema, path, { signal: this.signal });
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
                <td>${userName(submission?.submitterAccount, submission?.submitterGithubLogin)}</td>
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

export const DELIST_NOTICE =
  "Delisting hides this app from the catalog only. Copies already installed in forts keep running, and WorkFort does not warn about delisted apps yet.";

export class PublishedPage extends PublishedView {
  protected readonly names = { one: "app", many: "apps", notice: DELIST_NOTICE };

  protected async search(search: string) {
    const { items, ...page } = await call(ListAppsResponseSchema, `/api/v1/apps${search}`, { signal: this.signal });
    return { ...page, items: items.map(({ app, ...item }) => ({ entry: app, ...item })) };
  }
}

interface UserListState {
  user: NamedUser;
  reason: string;
  busy: boolean;
  actionError?: string | undefined;
}

/** A list of users that an admin can add to and remove from. */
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

export class AdminsPage extends UserListView<ListAdminsResponse, ListState<ListAdminsResponse> & UserListState> {
  protected state: ListState<ListAdminsResponse> & UserListState = {
    user: { id: "" }, reason: "", busy: false,
  };

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = "Admins | WorkFort Apps moderation";
  }

  protected fetchPage(page: number) {
    return call(ListAdminsResponseSchema, `/api/v1/admin/admins${query({ page, limit: LIMIT })}`, { signal: this.signal });
  }

  private readonly add = (event: Event) => {
    event.preventDefault();
    const { user } = this.state;
    if (!isNamed(user)) return;
    void this.change(async () => {
      const json = toWireJson(AddAdminRequestSchema, create(AddAdminRequestSchema, userFieldsOf(user)));
      await run("/api/v1/admin/admins", { method: "POST", json });
      this.set({ user: { id: "" } });
    });
  };

  protected override render() {
    const { user, busy } = this.state;
    return html`
      <void-section gap="stack">
        <form class="add-user" data-add-admin @submit=${this.add}>
          ${userFields(user, (next) => { this.set({ user: next }); })}
          <void-button type="submit" variant="filled" ?disabled=${busy || !isNamed(user)}>Add admin</void-button>
        </form>
        ${this.renderActionError()}
        ${this.renderPage()}
      </void-section>`;
  }

  protected renderList(list: ListAdminsResponse) {
    const { busy } = this.state;
    const remove = ({ account, githubUserId }: AdminEntry) => () =>
      void this.change(() => run(`/api/v1/admin/admins${userPath(account, githubUserId)}`, { method: "DELETE" }));
    return html`
      <void-table stack aria-label="Admins">
        <table>
          <thead><tr><th data-stack="title">Name</th><th>User ID</th><th>Added</th><th data-stack="actions">Actions</th></tr></thead>
          <tbody>
            ${list.items.map((item) => html`
              <tr>
                <td>${(item.account?.handle ?? item.account?.displayName ?? item.githubLogin) || html`<span class="muted">Not recorded</span>`}</td>
                <td class="mono">${userId(item.account, item.githubUserId)}</td>
                <td>${item.isBootstrap ? "From the configuration" : date(item.createdAt)}</td>
                <td>${item.isBootstrap
                  ? html`<void-badge size="sm" variant="outline">Configured</void-badge>`
                  : html`<void-button size="sm" color="error" data-remove ?disabled=${busy} @click=${remove(item)}>Remove</void-button>`}</td>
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
      login: new URLSearchParams(location.search).get("login") ?? undefined,
    },
    reason: "",
    busy: false,
  };

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = "Blocked publishers | WorkFort Apps moderation";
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
        create(BlockPublisherRequestSchema, { ...userFieldsOf(user), reason: reason.trim() }),
      );
      await run("/api/v1/admin/blocked-publishers", { method: "POST", json });
      this.set({ user: { id: "" }, reason: "" });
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
    const unblock = ({ account, githubUserId }: BlockedPublisher) => () =>
      void this.change(() => run(`/api/v1/admin/blocked-publishers${userPath(account, githubUserId)}`, { method: "DELETE" }));
    return html`
      <void-table stack aria-label="Blocked publishers">
        <table>
          <thead><tr><th data-stack="title">Name</th><th>User ID</th><th>Reason</th><th>Blocked</th><th data-stack="actions">Actions</th></tr></thead>
          <tbody>
            ${list.items.map((item) => html`
              <tr>
                <td>${userName(item.account, item.githubLogin)}</td>
                <td class="mono">${userId(item.account, item.githubUserId)}</td>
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
    document.title = "Regressions | WorkFort Apps moderation";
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
    document.title = "Audit log | WorkFort Apps moderation";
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
                <td>${userName(item.actorAccount, item.actorGithubLogin)}</td>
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
