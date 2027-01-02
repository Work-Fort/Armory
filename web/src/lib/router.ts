// SPDX-License-Identifier: Apache-2.0
/** Fires "change" after every navigation. */
export const router = new EventTarget();

const changed = () => router.dispatchEvent(new Event("change"));

export function navigate(path: string, { replace = false } = {}): void {
  if (replace) history.replaceState(null, "", path);
  else history.pushState(null, "", path);
  changed();
}

/** Paths the Worker answers. Links to them must leave the web app. */
const SERVER_PATHS = /^\/(?:health$|catalog\.json$|(?:api|auth|icons|assets|workflows\/sha256)\/)/;

/** Follows links within the web app without loading the page again. */
export function startRouter(): void {
  addEventListener("popstate", changed);
  document.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = (event.target as Element).closest("a");
    if (!link?.href || link.target || link.hasAttribute("download")) return;
    const url = new URL(link.href);
    if (url.origin !== location.origin || SERVER_PATHS.test(url.pathname) || url.hash) return;
    event.preventDefault();
    navigate(url.pathname + url.search);
    scrollTo(0, 0);
  });
}
