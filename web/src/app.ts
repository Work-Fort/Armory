// SPDX-License-Identifier: Apache-2.0
// The frame around every page: the header, and the page that belongs to the path.
import { html, nothing } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { overflowMenu } from "./lib/overflow";
import { navigate, router, startRouter } from "./lib/router";
import { session, takeReturn } from "./lib/session";
import { empty, signInButton, View } from "./lib/view";
import { adminPage } from "./pages/admin";
import "./pages/catalog";
import "./pages/detail";
import "./pages/mine";
import "./pages/submit";

function page(path: string) {
  if (path === "/") return html`<armory-catalog></armory-catalog>`;
  const [, app] = /^\/apps\/([a-z0-9-]+)$/.exec(path) ?? [];
  if (app !== undefined) return html`<armory-detail .app=${app}></armory-detail>`;
  if (path === "/submit") return html`<armory-submit></armory-submit>`;
  if (path === "/my-submissions") return html`<armory-mine></armory-mine>`;
  if (path === "/admin" || path.startsWith("/admin/")) return adminPage(path);
  return html`<void-page width="column">${empty("Page not found", "There is nothing at this address.",
    html`<void-button><a href="/">Browse apps</a></void-button>`)}</void-page>`;
}

/** Where only one link fits beside the name and the menu. The same width as in style.css. */
const NARROW = "(max-width: 40rem)";

export class ArmoryApp extends View<{ signOutError: boolean }> {
  protected state = { signOutError: false };
  private readonly narrow = matchMedia(NARROW);
  private readonly changed = () => { this.requestUpdate(); };

  override connectedCallback(): void {
    super.connectedCallback();
    startRouter();
    router.addEventListener("change", this.changed);
    session.addEventListener("change", this.changed);
    this.narrow.addEventListener("change", this.changed);
    void session.refresh().then(() => {
      const path = session.user && location.pathname === "/" ? takeReturn() : undefined;
      if (path !== undefined) navigate(path, { replace: true });
    });
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    router.removeEventListener("change", this.changed);
    session.removeEventListener("change", this.changed);
    this.narrow.removeEventListener("change", this.changed);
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
    const submit = to("/submit", "Submit");
    // The name, two links and the menu are four controls. A narrow header has room for one link.
    const isShort = user !== undefined && this.narrow.matches;
    const links = [to("/", "Apps", path === "/" || path.startsWith("/apps/")), ...(isShort ? [] : [submit])];
    const more = [
      ...(isShort ? [submit] : []),
      to("/my-submissions", "My submissions"),
      ...(user?.isAdmin ? [to("/admin", "Admin", path === "/admin" || path.startsWith("/admin/"))] : []),
    ];
    // Another page, search or user starts a page afresh. Only the catalog follows its own search.
    const key = [path, path === "/" ? "" : location.search, known, user?.githubUserId, user?.isAdmin, user?.isBlocked].join(" ");
    return html`
      <void-shell>
        <void-nav-bar sticky aria-label="Primary" ?data-one-line=${user !== undefined}>
          <void-brand><a href="/">WorkFort Apps</a></void-brand>
          <void-nav-links>
            ${links.map(({ href, label, current }) => html`<a href=${href} aria-current=${current ? "page" : nothing}>${label}</a>`)}
          </void-nav-links>
          <void-spacer></void-spacer>
          ${!known ? nothing : user
            ? html`<span class="user">${user.githubLogin}</span>
                ${overflowMenu("More actions", more, {
                  label: this.state.signOutError ? "Sign out failed, try again" : "Sign out",
                  run: this.signOut,
                })}`
            : signInButton()}
        </void-nav-bar>
        <main>${keyed(path === "/" ? "/" : key, page(path))}</main>
      </void-shell>`;
  }
}

customElements.define("armory-app", ArmoryApp);
