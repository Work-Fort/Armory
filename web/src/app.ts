// SPDX-License-Identifier: Apache-2.0
// The frame around every page: the header, and the page that belongs to the path.
import { html, nothing } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { userName } from "./lib/account";
import { handoff, takeFragment } from "./lib/handoff";
import { overflowMenu } from "./lib/overflow";
import { router, startRouter } from "./lib/router";
import { session } from "./lib/session";
import { empty, signInButton, View } from "./lib/view";
import { adminPage } from "./pages/admin";
import "./pages/catalog";
import "./pages/detail";
import "./pages/mine";
import "./pages/mine-workflows";
import "./pages/sent-workflow";
import "./pages/share-workflow";
import "./pages/submit";
import "./pages/submit-workflow";
import "./pages/workflow";
import "./pages/workflows";

/** The page of a workflow, or one of its lists. */
const WORKFLOW = /^\/workflows\/([a-z0-9-]+)(?:\/(steps|permissions|instructions))?$/;

/** What a publisher sent, or a part of it. */
const SENT = /^\/my-submissions\/workflows\/([\w-]{1,64})(?:\/(sent|screens|steps|permissions|instructions))?$/;
/** Where the Workflows app sends people with their workflow. */
const SHARE = "/submit-workflow";

function page(path: string) {
  if (path === "/") return html`<armory-catalog></armory-catalog>`;
  const [, app] = /^\/apps\/([a-z0-9-]+)$/.exec(path) ?? [];
  if (app !== undefined) return html`<armory-detail .app=${app}></armory-detail>`;
  if (path === "/workflows") return html`<armory-workflows></armory-workflows>`;
  const [, workflow, list = ""] = WORKFLOW.exec(path) ?? [];
  if (workflow !== undefined) return html`<armory-workflow .workflow=${workflow} .list=${list}></armory-workflow>`;
  if (path === "/submit") return html`<armory-submit></armory-submit>`;
  if (path === "/submit/workflow") return html`<armory-submit-workflow></armory-submit-workflow>`;
  if (path === SHARE) return html`<armory-share-workflow .view=${new URLSearchParams(location.search).get("view") ?? ""}></armory-share-workflow>`;
  const [, sent, view = ""] = SENT.exec(path) ?? [];
  if (sent !== undefined) return html`<armory-sent-workflow .submission=${sent} .view=${view}></armory-sent-workflow>`;
  if (path === "/my-submissions") return html`<armory-mine></armory-mine>`;
  if (path === "/my-submissions/workflows") return html`<armory-mine-workflows></armory-mine-workflows>`;
  if (path === "/admin" || path.startsWith("/admin/")) return adminPage(path);
  return html`<void-page width="column">${empty("Page not found", "There is nothing at this address.",
    html`<void-button><a href="/">Browse apps</a></void-button>`)}</void-page>`;
}

export class ArmoryApp extends View<{ signOutError: boolean }> {
  protected state = { signOutError: false };
  private readonly changed = () => { this.requestUpdate(); };

  private readonly fragmentChanged = () => { if (takeFragment(SHARE)) this.changed(); };

  override connectedCallback(): void {
    super.connectedCallback();
    // Before anything else, so that the token is never in the address for longer than it must be.
    takeFragment(SHARE);
    addEventListener("hashchange", this.fragmentChanged);
    startRouter();
    router.addEventListener("change", this.changed);
    session.addEventListener("change", this.changed);
    void session.refresh();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    removeEventListener("hashchange", this.fragmentChanged);
    router.removeEventListener("change", this.changed);
    session.removeEventListener("change", this.changed);
  }

  private readonly signOut = () => {
    session.signOut().then(
      () => { this.set({ signOutError: false }); },
      () => { this.set({ signOutError: true }); },
    );
  };

  protected override render() {
    const path = location.pathname.replace(/(.)\/$/, "$1");
    const { user, known } = session;
    const to = (href: string, label: string, current = path === href) => ({ href, label, current });
    const isUnder = (start: string) => path === start || path.startsWith(`${start}/`);
    // The name, two links and the menu or the button are four controls, so the rest is in the menu.
    const links = [to("/", "Apps", path === "/" || path.startsWith("/apps/")), to("/workflows", "Workflows", isUnder("/workflows") || path === SHARE || SENT.test(path))];
    const more = [
      to("/submit", "Submit", isUnder("/submit")),
      to("/my-submissions", "My submissions", isUnder("/my-submissions") && !SENT.test(path)),
      ...(user?.isAdmin ? [to("/admin", "Admin", isUnder("/admin"))] : []),
    ];
    // Another page, search or user starts a page afresh. Only the lists of the catalog follow their own
    // search, and the lists of a workflow belong to its page.
    const isList = path === "/" || path === "/workflows";
    const place = WORKFLOW.exec(path)?.[1] ?? SENT.exec(path)?.[1] ?? path;
    // The parts of a draft belong to its page, which has what was entered.
    const query = new URLSearchParams(location.search);
    const search = path === SHARE ? [query.get("draft"), query.get("handoff"), handoff.count].join(" ") : location.search;
    const key = [place, isList ? "" : search, known, user?.account?.key?.subject, user?.isAdmin, user?.isBlocked].join(" ");
    return html`
      <void-shell>
        <void-nav-bar sticky aria-label="Primary" ?data-one-line=${user !== undefined}>
          <void-brand><a href="/">WorkFort Apps</a></void-brand>
          <void-nav-links>
            ${links.map(({ href, label, current }) => html`<a href=${href} aria-current=${current ? "page" : nothing}>${label}</a>`)}
          </void-nav-links>
          <void-spacer></void-spacer>
          ${!known ? nothing : user
            ? html`<span class="user">${userName(user.account, user.githubLogin)}</span>
                ${overflowMenu("More actions", more, {
                  label: this.state.signOutError ? "Sign out failed, try again" : "Sign out",
                  run: this.signOut,
                })}`
            : signInButton()}
        </void-nav-bar>
        <main>${keyed(isList ? path : key, page(path))}</main>
      </void-shell>`;
  }
}

customElements.define("armory-app", ArmoryApp);
