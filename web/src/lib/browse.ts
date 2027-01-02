// SPDX-License-Identifier: Apache-2.0
// The catalog's lists: one of apps and one of workflows. The search, the category and the
// page are in the URL, and the server does the filtering.
import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { ListCategoriesResponseSchema, type CategorySummary } from "@workfort/proto";
import { call, errorText, query } from "./api";
import { tagRow } from "./overflow";
import { navigate, router } from "./router";
import { orderTags } from "./tags";
import { appIcon, empty, failure, loading, pager, valueOf, View } from "./view";

export const PAGE_SIZE = 24;
const SEARCH_MAX = 100;
const SEARCH_DELAY_MS = 250;

/** What a card shows of an app or a workflow. */
export interface Entry {
  id: string;
  label: string;
  tagline: string;
  version: string;
  category: string;
  tags: readonly string[];
  iconUrl?: string;
  author?: { name: string };
}

interface Found {
  items: (Entry | undefined)[];
  total: number;
  page: number;
  limit: number;
}

interface State {
  categories: CategorySummary[];
  list?: Found | undefined;
  error?: string | undefined;
  busy: boolean;
}

export interface Names {
  title: string;
  /** Such as "apps". */
  many: string;
  one: string;
  /** The page of the list. */
  home: string;
  /** The start of the address of an entry. */
  entry: string;
  categories: string;
}

export abstract class BrowseView extends View<State> {
  protected state: State = { categories: [], busy: true };
  protected abstract readonly names: Names;
  /** The link for when nothing is published yet. */
  protected abstract readonly first: TemplateResult;
  /** The icon of an entry. */
  protected icon(entry: Entry): TemplateResult {
    return appIcon(entry.iconUrl);
  }

  protected abstract fetchPage(search: string, signal: AbortSignal): Promise<Found>;
  private request: AbortController | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly reload = () => void this.load();

  override connectedCallback(): void {
    super.connectedCallback();
    document.title = this.names.title;
    router.addEventListener("change", this.reload);
    void this.load();
    // The page works without the list of categories.
    void this.attempt(
      async () => {
        const { categories } = await call(ListCategoriesResponseSchema, this.names.categories, { signal: this.signal });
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

  protected get filter() {
    const params = new URLSearchParams(location.search);
    return {
      q: (params.get("q") ?? "").slice(0, SEARCH_MAX),
      category: params.get("category") ?? "",
      page: Math.max(1, Math.trunc(Number(params.get("page"))) || 1),
    };
  }

  private show(change: Partial<BrowseView["filter"]>, options?: { replace: boolean }): void {
    // Another search or category starts at its first page.
    const { q, category, page } = { ...this.filter, page: 1, ...change };
    navigate(`${this.names.home}${query({ q, category, page: page > 1 ? page : undefined })}`, options);
  }

  private async load(): Promise<void> {
    // The list is still there for a moment after a link to another page.
    if (location.pathname.replace(/(.)\/$/, "$1") !== this.names.home) return;
    // Only the last request counts, whatever order the answers come in.
    this.request?.abort();
    const request = new AbortController();
    this.request = request;
    this.set({ busy: true, error: undefined });
    try {
      const { q, category, page } = this.filter;
      const list = await this.fetchPage(query({ q: q.trim(), category, page, limit: PAGE_SIZE }), request.signal);
      if (!request.signal.aborted) this.set({ list, busy: false });
    } catch (error) {
      if (!request.signal.aborted) this.set({ list: undefined, busy: false, error: errorText(error) });
    }
  }

  private search(q: string): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (q !== this.filter.q) this.show({ q }, { replace: true });
    }, SEARCH_DELAY_MS);
  }

  /** The category's name for people. Publishers of apps choose the names themselves. */
  protected categoryLabel(category: string): string {
    return category;
  }

  protected renderSearch() {
    const { q, category } = this.filter;
    const label = `Search ${this.names.many}`;
    return html`
      <div class="catalog-search">
        <void-input
          type="search"
          aria-label=${label}
          placeholder=${label}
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
            ${this.state.categories.map(
              ({ name, count }) =>
                html`<option value=${name} ?selected=${name === category}>${this.categoryLabel(name)} (${count})</option>`,
            )}
          </select>
        </void-select>
      </div>`;
  }

  protected renderList() {
    const { list, error, busy } = this.state;
    const { q, category } = this.filter;
    const { many, one, entry } = this.names;
    if (error !== undefined) return failure(error, this.reload);
    if (!list) return loading(many);
    if (list.items.length === 0) {
      if (list.total > 0) {
        return empty("Nothing on this page", "The list is shorter than this page number.",
          html`<void-button @click=${() => { this.show({}); }}>Go to the first page</void-button>`);
      }
      return q || category
        ? empty(`No ${many} match`, "Try other words or another category.",
            html`<void-button @click=${() => { this.show({ q: "", category: "" }); }}>Clear the search</void-button>`)
        : empty(`No ${many} yet`, `Published ${many} will be listed here.`, this.first);
    }
    const tags = orderTags(list.items.map((item) => ({ category: item?.category ?? "", tags: item?.tags ?? [] })))
      .map((all, i) => all.map((tag) => (tag === list.items[i]?.category ? this.categoryLabel(tag) : tag)));
    // Without a filter, the count is next to the categories already.
    const count = q.trim() || category
      ? html`<p class="result-count" role="status">${list.total === 1 ? `1 ${one}` : `${list.total.toLocaleString()} ${many}`}</p>`
      : nothing;
    return html`
      ${count}
      <void-card-grid aria-busy=${busy ? "true" : "false"}>
        ${repeat(list.items, (item) => item?.id, (item, i) => item && card(item, this.icon(item), entry, tags[i] ?? []))}
      </void-card-grid>
      ${pager(list, (page) => {
        this.show({ page });
        scrollTo(0, 0);
      })}`;
  }
}

function card(item: Entry, icon: TemplateResult, path: string, tags: readonly string[]) {
  const author = item.author?.name;
  return html`
    <void-card class="app-card">
      <void-card-header>
        ${icon}
        <void-card-title><a href=${`${path}${item.id}`}>${item.label}</a></void-card-title>
        <void-card-description>${item.tagline}</void-card-description>
      </void-card-header>
      <void-card-body>
        <p class="app-card-meta">v${item.version}${author ? ` by ${author}` : nothing}</p>
        ${tagRow(tags)}
      </void-card-body>
    </void-card>`;
}
