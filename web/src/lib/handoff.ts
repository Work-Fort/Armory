// SPDX-License-Identifier: Apache-2.0
// The token with which the Workflows app hands a workflow over. It is in the part of the address
// that no server sees, and stays in the memory of this page only until the server takes it.

export const handoff: { token: string | undefined; /** How many came, so that each starts the page afresh. */ count: number } = {
  token: undefined,
  count: 0,
};

/** Takes "#handoff=<token>" out of the address of the page at `path`, and out of the history. Returns whether there was one. */
export function takeFragment(path: string): boolean {
  const { pathname, hash } = location;
  if (pathname.replace(/\/$/, "") !== path || !hash.startsWith("#handoff=")) return false;
  history.replaceState(null, "", path);
  handoff.token = hash.slice("#handoff=".length);
  handoff.count += 1;
  return true;
}
