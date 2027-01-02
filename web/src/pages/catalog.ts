// SPDX-License-Identifier: Apache-2.0
import { html, nothing } from "lit";
import { ListAppsResponseSchema } from "@workfort/proto";
import { call, query } from "../lib/api";
import { BrowseView } from "../lib/browse";
import { categoryIcon } from "../lib/category-icon";

/** The browse page of the apps. */
export class CatalogPage extends BrowseView {
  protected readonly names = {
    title: "WorkFort Apps", many: "apps", one: "app", home: "/", entry: "/apps/", categories: "/api/v1/categories",
  };
  protected readonly first = html`<void-button><a href="/submit">Submit the first app</a></void-button>`;

  protected async fetchPage(search: string, signal: AbortSignal) {
    const { items, ...page } = await call(ListAppsResponseSchema, `/api/v1/apps${search}`, { signal });
    return { ...page, items: items.map(({ app }) => app) };
  }

  protected override render() {
    const { categories } = this.state;
    const { q, category } = this.filter;
    const all = categories.reduce((sum, { count }) => sum + count, 0);
    const link = (name: string, label: string, count: number) => html`
      <a href=${`/${query({ q, category: name })}`} aria-current=${name === category ? "page" : nothing}>
        ${categoryIcon(name)}<span class="category-name">${label}</span><span class="count">${count}</span>
      </a>`;
    return html`
      <void-page width="full">
        <void-page-head>
          <h1>Apps for your fort</h1>
          <p>Browse reviewed container apps, then install them from Apps in WorkFort.</p>
          <void-actions><void-button><a href="/submit">Submit an app</a></void-button></void-actions>
        </void-page-head>
        <div class="catalog">
          <aside class="catalog-side">
            <void-nav-links orientation="vertical" role="navigation" aria-label="Categories">
              ${link("", "All apps", all)}
              ${categories.map(({ name, count }) => link(name, name, count))}
            </void-nav-links>
          </aside>
          <div class="catalog-main">
            ${this.renderSearch()}
            ${this.renderList()}
          </div>
        </div>
      </void-page>`;
  }
}

customElements.define("armory-catalog", CatalogPage);
