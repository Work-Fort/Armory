// SPDX-License-Identifier: Apache-2.0
import { html } from "lit";
import { ListCatalogWorkflowsResponseSchema } from "@workfort/proto";
import { call } from "../lib/api";
import { BrowseView, type Entry } from "../lib/browse";
import { workflowCategory } from "../lib/workflow-choices";
import { workflowIcon } from "../lib/workflow-icon";

/** The browse page of the workflows. */
export class WorkflowsPage extends BrowseView {
  protected readonly names = {
    title: "Workflows | WorkFort Apps", many: "workflows", one: "workflow", home: "/workflows", entry: "/workflows/",
    categories: "/api/v1/workflow-categories",
  };
  protected readonly first = html`<void-button><a href="/submit/workflow">Share a workflow</a></void-button>`;

  protected override icon(entry: Entry) {
    return workflowIcon(entry);
  }

  protected override categoryLabel(category: string) {
    return workflowCategory(category);
  }

  protected async fetchPage(search: string, signal: AbortSignal) {
    const { items, ...page } = await call(ListCatalogWorkflowsResponseSchema, `/api/v1/workflows${search}`, { signal });
    return { ...page, items: items.map(({ workflow }) => workflow) };
  }

  protected override render() {
    return html`
      <void-page width="full">
        <void-page-head>
          <h1>Workflows</h1>
          <p>Ready-made workflows from WorkFort and other people</p>
          <void-actions><void-button><a href="/submit/workflow">Share a workflow</a></void-button></void-actions>
        </void-page-head>
        <div class="catalog-main">
          ${this.renderSearch()}
          ${this.renderList()}
        </div>
      </void-page>`;
  }
}

customElements.define("armory-workflows", WorkflowsPage);
