// SPDX-License-Identifier: Apache-2.0
// The icon of a workflow: its own one, or the one of its category. The paths are from
// Tabler Icons 3.65.0 (MIT License, Copyright (c) 2020-2026 Paweł Kuna).
import { html, svg } from "lit";
import { appIcon, iconPath } from "./view";

const BAG = svg`<path d="M6.331 8h11.339a2 2 0 0 1 1.977 2.304l-1.255 8.152a3 3 0 0 1 -2.966 2.544h-6.852a3 3 0 0 1 -2.965 -2.544l-1.255 -8.152a2 2 0 0 1 1.977 -2.304" /><path d="M9 11v-5a3 3 0 0 1 6 0v5" />`;
const WARNING = svg`<path d="M12 9v4" /><path d="M10.363 3.591l-8.106 13.534a1.914 1.914 0 0 0 1.636 2.871h16.214a1.914 1.914 0 0 0 1.636 -2.87l-8.106 -13.536a1.914 1.914 0 0 0 -3.274 0" /><path d="M12 16h.01" />`;
const PERSON = svg`<path d="M8 7a4 4 0 1 0 8 0a4 4 0 0 0 -8 0" /><path d="M12.535 21h-5.535c-1.105 0 -2 -.895 -2 -2c0 -2.209 1.791 -4 4 -4h6c.043 0 .086 .001 .129 .002" /><path d="M16 19h6" /><path d="M19 16v6" />`;
const PENCIL = svg`<path d="M4 20h4l10.5 -10.5a2.828 2.828 0 1 0 -4 -4l-10.5 10.5v4" /><path d="M13.5 6.5l4 4" />`;
const ROCKET = svg`<path d="M4 13a8 8 0 0 1 7 7a6 6 0 0 0 3 -5a9 9 0 0 0 6 -8a3 3 0 0 0 -3 -3a9 9 0 0 0 -8 6a6 6 0 0 0 -5 3" /><path d="M7 14a6 6 0 0 0 -3 6a6 6 0 0 0 6 -3" /><path d="M14 9a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" />`;
const BUG = svg`<path d="M9 9v-1a3 3 0 0 1 6 0v1" /><path d="M8 9h8a6 6 0 0 1 1 3v3a5 5 0 0 1 -10 0v-3a6 6 0 0 1 1 -3" /><path d="M3 13l4 0" /><path d="M17 13l4 0" /><path d="M12 20l0 -6" /><path d="M4 19l3.35 -2" /><path d="M20 19l-3.35 -2" /><path d="M4 7l3.75 2.4" /><path d="M20 7l-3.75 2.4" />`;
const BULB = svg`<path d="M3 12h1m8 -9v1m8 8h1m-15.4 -6.4l.7 .7m12.1 -.7l-.7 .7" /><path d="M9 16a5 5 0 1 1 6 0a3.5 3.5 0 0 0 -1 3a2 2 0 0 1 -4 0a3.5 3.5 0 0 0 -1 -3" /><path d="M9.7 17l4.6 0" />`;

/** The categories that have an icon. A workflow in another one gets the generic icon of an app. */
const ICONS = new Map([
  ["finance", BAG], ["operations", WARNING], ["people", PERSON], ["design", PENCIL], ["development", ROCKET], ["support", BUG],
  ["planning", BULB],
]);

export interface Pictured {
  category: string;
  iconUrl?: string;
}

export function workflowIcon(workflow: Pictured | undefined, size: "sm" | "lg" = "sm") {
  const { iconUrl, category = "" } = workflow ?? {};
  const icon = ICONS.get(category);
  return iconPath(iconUrl) !== undefined || icon === undefined
    ? appIcon(iconUrl, size)
    : html`<span class="app-icon" data-size=${size} data-category=${category} aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${icon}</svg>
      </span>`;
}
