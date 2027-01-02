// SPDX-License-Identifier: Apache-2.0
import { html, type TemplateResult } from "lit";
import { failure, loading, pager, View } from "./view";

export interface Page {
  total: number;
  page: number;
  limit: number;
}

export interface ListState<List> {
  list?: List | undefined;
  error?: string | undefined;
}

/** A list that is loaded page by page. */
export abstract class ListView<List extends Page, State extends ListState<List> = ListState<List>> extends View<State> {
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
