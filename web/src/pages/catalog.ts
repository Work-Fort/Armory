// SPDX-License-Identifier: Apache-2.0
import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import {
  ListAppsResponseSchema,
  ListCategoriesResponseSchema,
  type AppSummary,
  type CategorySummary,
  type ListAppsResponse,
} from "@workfort/proto";
import { call, query } from "../lib/api";
import { navigate, router } from "../lib/router";
import { appIcon, empty, failure, loading, pager, valueOf, View } from "../lib/view";

export const PAGE_SIZE = 24;
const SEARCH_MAX = 100;
const SEARCH_DELAY_MS = 250;
const COMMANDS_SHOWN = 3;

interface State {
  categories: CategorySummary[];
  list?: ListAppsResponse | undefined;
  error?: string | undefined;
  busy: boolean;
}

/** The browse page. Its search, category and page are in the URL, and the server does the filtering. */
export class CatalogPage extends View<State> {
  protected state: State = { categories: [], busy: true };
  private request: AbortController | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly reload = () => void this.load();

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = "WorkFort Armory";
    router.addEventListener("change", this.reload);
    void this.load();
    // The page works without the list of categories.
    void this.attempt(
      async () => {
        const { categories } = await call(ListCategoriesResponseSchema, "/api/v1/categories", { signal: this.signal });
        this.set({ categories });
      },
      () => undefined,
    );
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    router.removeEventListener("change", this.reload);
    clearTimeout(this.timer);
    this.request?.abort();
  }

  private get filter() {
    const params = new URLSearchParams(location.search);
    return {
      q: (params.get("q") ?? "").slice(0, SEARCH_MAX),
      category: params.get("category") ?? "",
      page: Math.max(1, Math.trunc(Number(params.get("page"))) || 1),
    };
  }

  private show(change: Partial<CatalogPage["filter"]>, options?: { replace: boolean }): void {
    // Another search or category starts at its first page.
    const { q, category, page } = { ...this.filter, page: 1, ...change };
    navigate(`/${query({ q, category, page: page > 1 ? page : undefined })}`, options);
  }

  private async load(): Promise<void> {
    // Only the last request counts, whatever order the answers come in.
    this.request?.abort();
    const request = new AbortController();
    this.request = request;
    this.set({ busy: true, error: undefined });
    try {
      const { q, category, page } = this.filter;
      const path = `/api/v1/apps${query({ q: q.trim(), category, page, limit: PAGE_SIZE })}`;
      const list = await call(ListAppsResponseSchema, path, { signal: request.signal });
      if (!request.signal.aborted) this.set({ list, busy: false });
    } catch (error) {
      if (!request.signal.aborted) {
        this.set({ list: undefined, busy: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  private search(q: string): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (q !== this.filter.q) this.show({ q }, { replace: true });
    }, SEARCH_DELAY_MS);
  }

  protected override render() {
    const { categories } = this.state;
    const { q, category } = this.filter;
    const all = categories.reduce((sum, { count }) => sum + count, 0);
    const link = (name: string, label: string, count: number) => html`
      <a href=${`/${query({ q, category: name })}`} aria-current=${name === category ? "page" : nothing}>
        <span>${label}</span><span class="count">${count}</span>
      </a>`;
    return html`
      <void-page width="wide">
        <void-page-head>
          <h1>Apps for your fort</h1>
          <p>Browse reviewed container apps, then install them from the App Store in WorkFort.</p>
        </void-page-head>
        <div class="catalog">
          <aside class="catalog-side">
            <void-nav-links orientation="vertical" role="navigation" aria-label="Categories">
              ${link("", "All apps", all)}
              ${categories.map(({ name, count }) => link(name, name, count))}
            </void-nav-links>
          </aside>
          <div class="catalog-main">
            <div class="catalog-search">
              <void-input
                type="search"
                aria-label="Search apps"
                placeholder="Search apps"
                maxlength=${SEARCH_MAX}
                .value=${q}
                @void-input=${(event: Event) => {
                  this.search(valueOf(event));
                }}
              ></void-input>
              <void-select
                class="catalog-category"
                aria-label="Category"
                @void-change=${(event: Event) => {
                  this.show({ category: valueOf(event) });
                }}
              >
                <select>
                  <option value="" ?selected=${category === ""}>All categories</option>
                  ${categories.map(
                    ({ name, count }) =>
                      html`<option value=${name} ?selected=${name === category}>${name} (${count})</option>`,
                  )}
                </select>
              </void-select>
            </div>
            ${this.renderList()}
          </div>
        </div>
      </void-page>`;
  }

  private renderList() {
    const { list, error, busy } = this.state;
    const { q, category } = this.filter;
    if (error !== undefined) return failure(error, this.reload);
    if (!list) return loading("apps");
    if (list.items.length === 0) {
      if (list.total > 0) {
        return empty("Nothing on this page", "The list is shorter than this page number.",
          html`<void-button @click=${() => { this.show({}); }}>Go to the first page</void-button>`);
      }
      return q || category
        ? empty("No apps match", "Try other words or another category.",
            html`<void-button @click=${() => { this.show({ q: "", category: "" }); }}>Clear the search</void-button>`)
        : empty("No apps yet", "Published apps will be listed here.",
            html`<void-button><a href="/submit">Submit the first app</a></void-button>`);
    }
    return html`
      <p class="result-count" role="status">${list.total === 1 ? "1 app" : `${list.total.toLocaleString()} apps`}</p>
      <void-card-grid aria-busy=${busy ? "true" : "false"}>
        ${repeat(list.items, (item) => item.app?.id, card)}
      </void-card-grid>
      ${pager(list, (page) => {
        this.show({ page });
        scrollTo(0, 0);
      })}`;
  }
}

function card({ app }: AppSummary) {
  if (!app) return nothing;
  const more = app.commands.length - COMMANDS_SHOWN;
  return html`
    <void-card class="app-card">
      <void-card-header>
        ${appIcon(app.iconUrl)}
        <void-card-title><a href=${`/apps/${app.id}`}>${app.label}</a></void-card-title>
        <void-card-description>${app.version} · ${app.license}</void-card-description>
      </void-card-header>
      <void-card-body>
        <p class="app-card-tagline">${app.tagline}</p>
        <div class="pills">
          <void-badge size="sm" variant="outline">${app.category}</void-badge>
          ${app.commands
            .slice(0, COMMANDS_SHOWN)
            .map(({ name }) => html`<void-badge size="sm" variant="outline" class="mono">/${name}</void-badge>`)}
          ${more > 0 ? html`<span class="muted">+${more} more</span>` : nothing}
        </div>
      </void-card-body>
    </void-card>`;
}

customElements.define("armory-catalog", CatalogPage);
