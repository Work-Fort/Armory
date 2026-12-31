// SPDX-License-Identifier: Apache-2.0
// The tags of the catalog's cards and of an app's page.

/**
 * All tags of each app: its category, and then the others, those that most of these apps have first. Tags that
 * are equally common keep the order that the publisher gave them.
 */
export function orderTags(apps: readonly { category: string; tags: readonly string[] }[]): string[][] {
  const all = apps.map(({ category, tags }) => [...new Set([category, ...tags])].filter((tag) => tag !== ""));
  const counts = new Map<string, number>();
  for (const tag of all.flat()) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  const count = (tag: string) => counts.get(tag) ?? 0;
  return all.map((tags, i) => tags.toSorted((a, b) =>
    Number(b === apps[i]?.category) - Number(a === apps[i]?.category) || count(b) - count(a)));
}
