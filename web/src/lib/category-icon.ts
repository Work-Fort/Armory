// SPDX-License-Identifier: Apache-2.0
// The icons beside the names of the categories. Publishers choose the names, so any other name gets a tag.
import { html, svg, type TemplateResult } from "lit";

const ALL = svg`<rect x="4" y="4" width="6.5" height="6.5" rx="1" /><rect x="13.5" y="4" width="6.5" height="6.5" rx="1" /><rect x="4" y="13.5" width="6.5" height="6.5" rx="1" /><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1" />`;
const TAG = svg`<path d="M4 4h7.5l8.5 8.5-7.5 7.5L4 11.5V4Z" /><path d="M8 8h.01" />`;

const AI = svg`<path d="m11 4 1.9 5.1L18 11l-5.1 1.9L11 18l-1.9-5.1L4 11l5.1-1.9L11 4ZM18.5 16v4M16.5 18h4" />`;
const CHART = svg`<path d="M4 4v16h16M8.5 16v-4M13 16V7M17.5 16v-6" />`;
const CHAT = svg`<path d="M4 5h16v11h-9l-4 4v-4H4V5Z" />`;
const CHECK = svg`<rect x="4" y="4" width="16" height="16" rx="2" /><path d="m8 12 3 3 5-6" />`;
const CODE = svg`<path d="m8 7-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14" />`;
const DATABASE = svg`<ellipse cx="12" cy="6" rx="7.5" ry="2.5" /><path d="M4.5 6v12c0 1.4 3.4 2.5 7.5 2.5s7.5-1.1 7.5-2.5V6M4.5 12c0 1.4 3.4 2.5 7.5 2.5s7.5-1.1 7.5-2.5" />`;
const IMAGE = svg`<rect x="3.5" y="5" width="17" height="14" rx="2" /><path d="m4 17 5-5 4 4 2.5-2.5 4.5 4.5M15.5 9h.01" />`;
const PEN = svg`<path d="m4 20 1-5L16 4l4 4L9 19l-5 1ZM13.5 6.5l4 4" />`;
const PLAY = svg`<rect x="3.5" y="5" width="17" height="14" rx="2" /><path d="m10 9 5 3-5 3V9Z" />`;
const PULSE = svg`<path d="M3 12h4l3-7 4 14 3-7h4" />`;
const SHIELD = svg`<path d="M12 3.5 5 6v5.5c0 4.2 2.8 7.3 7 9 4.2-1.7 7-4.8 7-9V6l-7-2.5Z" />`;
const TOOL = svg`<path d="M4 7h9M17 7h3M4 17h3M11 17h9" /><circle cx="15" cy="7" r="2" /><circle cx="9" cy="17" r="2" />`;

const ICONS = new Map([
  ["ai", AI],
  ["analytics", CHART],
  ["automation", TOOL],
  ["chat", CHAT],
  ["communication", CHAT],
  ["data", DATABASE],
  ["database", DATABASE],
  ["design", PEN],
  ["developer-tools", CODE],
  ["development", CODE],
  ["finance", CHART],
  ["images", IMAGE],
  ["media", PLAY],
  ["monitoring", PULSE],
  ["observability", PULSE],
  ["productivity", CHECK],
  ["security", SHIELD],
  ["storage", DATABASE],
  ["utilities", TOOL],
  ["writing", PEN],
]);

/** `data-icon` says which icon it is: "all", the category's name, or "other" for one without its own. */
export function categoryIcon(category: string): TemplateResult {
  const icon = category === "" ? ALL : ICONS.get(category);
  const name = category === "" ? "all" : icon ? category : "other";
  return html`<svg class="category-icon" data-icon=${name} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icon ?? TAG}</svg>`;
}
