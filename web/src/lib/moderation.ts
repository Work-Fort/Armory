// SPDX-License-Identifier: Apache-2.0
// What the moderation of apps and of workflows have in common.
import { create } from "@bufbuild/protobuf";
import { html, nothing } from "lit";
import { DelistAppRequestSchema, toWireJson, TransferAppOwnerRequestSchema } from "@workfort/proto";
import { query, run } from "./api";
import { ListView, type ListState, type Page } from "./list-view";
import { pillRow } from "./overflow";
import { appIcon, date, empty, failure, statusState, valueOf } from "./view";

export const LIMIT = 25;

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
  security_scan_failed: "Problem found",
  security_installs_paused: "Problem found",
  security_scan_inconclusive: "Check did not finish",
};

/** Warnings about what is wrong, and not only about what changed. */
const SERIOUS = [
  "registry_owner_mismatch", "previously_delisted", "verification_failed", "verification_inconclusive", "candidate_regression",
  "security_scan_failed", "security_installs_paused", "security_scan_inconclusive",
];

const isSerious = ({ code }: { code: string }) => SERIOUS.includes(code);

/** What is wrong comes first, so that a short row never hides it behind a mere change. */
export const warningPills = (warnings: readonly { code: string }[]) =>
  pillRow([...warnings].sort((a, b) => Number(isSerious(b)) - Number(isSerious(a))).map((warning) => html`
    <void-badge size="sm" variant="outline" color=${isSerious(warning) ? "warning" : "default"}>${WARNING_LABELS[warning.code] ?? warning.code}</void-badge>`));

/** Which submissions a queue shows. */
export const statusControl = (status: string, change: (status: string) => void) => html`
    <void-segmented-control aria-label="Status" value=${status}
      @void-change=${(event: Event) => { change(valueOf(event)); }}>
      <void-segmented-control-item value="pending">Pending</void-segmented-control-item>
      <void-segmented-control-item value="approved">Approved</void-segmented-control-item>
      <void-segmented-control-item value="rejected">Rejected</void-segmented-control-item>
    </void-segmented-control>`;

/** The fields of a dialog or form that names a GitHub user. */
export interface NamedUser {
  id: string;
  login: string;
}

export const userFields = (user: NamedUser, change: (user: NamedUser) => void) => html`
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

export const isNamed = ({ id, login }: NamedUser) => /^[1-9]\d{0,14}$/.test(id) && login !== "";

/** What the list shows of a published app or workflow. */
export interface Published {
  id: string;
  label: string;
  version: string;
  category: string;
  iconUrl?: string;
}

interface PublishedList extends Page {
  items: { entry: Published | undefined; ownerLogin: string; updatedAt: string }[];
}

interface PublishedState {
  q: string;
  /** What the admin is about to do. */
  action?: { kind: "delist" | "transfer"; entry: Published } | undefined;
  reason: string;
  user: NamedUser;
  busy: boolean;
  actionError?: string | undefined;
  done: string;
  /** Delisted here. The public list can still have them for a minute. */
  delisted: Set<string>;
}

/** The published apps or workflows, to delist them or to give them to another owner. */
export abstract class PublishedView extends ListView<PublishedList, ListState<PublishedList> & PublishedState> {
  protected abstract readonly names: { one: string; many: string; notice: string };
  /** The list of the public API. */
  protected icon(entry: Published) {
    return appIcon(entry.iconUrl);
  }

  protected abstract search(query: string): Promise<PublishedList>;
  protected state: ListState<PublishedList> & PublishedState = {
    q: "", reason: "", user: { id: "", login: "" }, busy: false, done: "", delisted: new Set(),
  };
  private timer: ReturnType<typeof setTimeout> | undefined;

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = `Published ${this.names.many} | WorkFort Apps moderation`;
  }

  protected fetchPage(page: number) {
    return this.search(query({ q: this.state.q.trim(), page, limit: LIMIT }));
  }

  private readonly act = async () => {
    const { action, reason, user, delisted } = this.state;
    if (!action) return;
    const { kind, entry } = action;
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
        await run(`/api/v1/admin/${this.names.many}/${entry.id}/${kind === "delist" ? "delist" : "transfer-owner"}`, { method: "POST", json });
        this.set({
          action: undefined,
          busy: false,
          done: kind === "delist" ? `${entry.label} is delisted.` : `${entry.label} now belongs to ${user.login}.`,
          delisted: kind === "delist" ? new Set([...delisted, entry.id]) : delisted,
        });
      },
      (actionError) => { this.set({ busy: false, actionError }); },
    );
  };

  protected override render() {
    const { q, done } = this.state;
    return html`
      <void-section gap="stack">
        <void-input type="search" aria-label=${`Search published ${this.names.many}`} placeholder=${`Search published ${this.names.many}`} maxlength="100" .value=${q}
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

  protected renderList(list: PublishedList) {
    if (list.items.length === 0) return empty(`No ${this.names.many} found`, this.state.q ? "Try other words." : "Nothing is published yet.");
    const open = (kind: "delist" | "transfer", entry: Published) => () => {
      this.set({ action: { kind, entry }, reason: "", user: { id: "", login: "" }, actionError: undefined });
    };
    return html`
      <void-table stack hoverable aria-label=${`Published ${this.names.many}`}>
        <table>
          <thead><tr><th data-stack="title">${this.names.one === "app" ? "App" : "Workflow"}</th><th>Owner</th><th>Category</th><th>Updated</th><th data-stack="actions">Actions</th></tr></thead>
          <tbody>
            ${list.items.map(({ entry, ownerLogin, updatedAt }) => entry === undefined ? nothing : html`
              <tr>
                <td><a class="app-link" href=${`/${this.names.many}/${entry.id}`}>${this.icon(entry)}<span>${entry.label} <span class="muted">${entry.version}</span></span></a></td>
                <td>${ownerLogin}</td>
                <td>${entry.category}</td>
                <td class="nowrap">${date(updatedAt)}</td>
                <td>
                  ${this.state.delisted.has(entry.id)
                    ? statusState("delisted")
                    : html`<void-actions>
                        <void-button size="sm" @click=${open("transfer", entry)}>Transfer</void-button>
                        <void-button size="sm" color="error" data-delist=${entry.id} @click=${open("delist", entry)}>Delist</void-button>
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
        <void-dialog-title>${delist ? "Delist" : "Transfer"} ${action?.entry.label}</void-dialog-title>
        <void-dialog-description>
          ${delist ? this.names.notice : "The new owner can submit updates from then on. Pending submissions of the old owner are rejected."}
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
            ${delist ? `Delist ${this.names.one}` : `Transfer ${this.names.one}`}
          </void-button>
        </void-dialog-actions>
      </void-dialog>`;
  }
}
