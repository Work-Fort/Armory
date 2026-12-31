// SPDX-License-Identifier: Apache-2.0
// Keeps a row short: at most four controls on a line, at most three pills, and at most two tags.
import { html, nothing, type TemplateResult } from "lit";

export interface MenuLink {
  href: string;
  label: string;
  current: boolean;
}

/** What the last item does. The menu stays open, so that its label can tell how that went. */
export interface MenuAction {
  label: string;
  run: () => void;
}

const dots = html`
  <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
    <circle cx="5" cy="12" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="19" cy="12" r="2" />
  </svg>`;

/** The menu fires the click of a key on the item, and not on the link in it. */
const follow = (event: Event) => {
  if (event.target === event.currentTarget) (event.currentTarget as Element).querySelector("a")?.click();
};

/** A three-dot button with the links that don't fit in a row. `last` comes after them, set apart. */
export const overflowMenu = (label: string, links: readonly MenuLink[], last?: MenuAction) => html`
  <void-dropdown-menu align="end" class="overflow-menu">
    <void-dropdown-menu-trigger>
      <void-button size="sm" variant="ghost" aria-label=${label} aria-current=${links.some(({ current }) => current) ? "true" : nothing}>
        ${dots}
      </void-button>
    </void-dropdown-menu-trigger>
    <void-dropdown-menu-content>
      ${links.map(({ href, label: text, current }) => html`
        <void-dropdown-menu-item aria-current=${current ? "page" : nothing} @click=${follow}><a href=${href} tabindex="-1">${text}</a></void-dropdown-menu-item>`)}
      ${last === undefined ? nothing : html`
        <void-dropdown-menu-separator></void-dropdown-menu-separator>
        <void-dropdown-menu-item keep-open @click=${last.run}><span aria-live="polite">${last.label}</span></void-dropdown-menu-item>`}
    </void-dropdown-menu-content>
  </void-dropdown-menu>`;

export const PILLS_SHOWN = 3;

/** The first pills of a row, and how many more there are. */
export const pillRow = (pills: readonly TemplateResult[]) => html`
  <span class="pills">
    ${pills.slice(0, PILLS_SHOWN)}
    ${pills.length > PILLS_SHOWN ? html`<span class="muted nowrap">+${pills.length - PILLS_SHOWN} more</span>` : nothing}
  </span>`;

export const TAGS_SHOWN = 2;

export const tagBadge = (tag: string) => html`<void-badge size="sm" variant="outline" color="success">${tag}</void-badge>`;

/** The first tags of an app. If there are more, a three-dot button at the end of the row opens the list of all of them. */
export const tagRow = (tags: readonly string[]) => html`
  <div class="pills">
    ${tags.slice(0, TAGS_SHOWN).map(tagBadge)}
    ${tags.length > TAGS_SHOWN ? html`
      <void-popover align="end" class="more-tags">
        <void-popover-trigger><void-button size="sm" aria-label="More tags">${dots}</void-button></void-popover-trigger>
        <void-popover-content>
          <ul class="pills">${tags.map((tag) => html`<li>${tagBadge(tag)}</li>`)}</ul>
        </void-popover-content>
      </void-popover>` : nothing}
  </div>`;
