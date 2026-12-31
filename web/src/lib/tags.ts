// SPDX-License-Identifier: Apache-2.0
// The tags of the catalog's cards and of an app's page.
import type { JsonValue } from "@bufbuild/protobuf";

/** The tags in the JSON of an app. An app without `tags` has none. */
export function tagsOf(app: unknown): string[] {
  const { tags } = (app ?? {}) as { tags?: unknown };
  return Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === "string" && tag !== "") : [];
}

/**
 * The tags of each app in the JSON of a ListAppsResponse, by the app's ID. They are read from the JSON, because
 * @workfort/proto drops a field that its version doesn't know.
 */
export function tagsById(json: JsonValue): Map<string, string[]> {
  const { items } = (json ?? {}) as { items?: unknown };
  const tags = new Map<string, string[]>();
  for (const item of Array.isArray(items) ? (items as ({ app?: { id?: unknown } | null } | null)[]) : []) {
    const app = item?.app;
    if (typeof app?.id === "string") tags.set(app.id, tagsOf(app));
  }
  return tags;
}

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
