// SPDX-License-Identifier: Apache-2.0
// Compares two manifests field by field. It walks whatever fields there are, so
// a field that a later contract adds shows up without a change here.
import type { JsonObject, JsonValue } from "@bufbuild/protobuf";
import { CatalogAppSchema, toWireJson, type CatalogApp } from "@workfort/proto";

export type Change = "added" | "removed" | "changed" | "same";

export interface DiffRow {
  /** Such as "container.env.SIGNING_KEY.secret". */
  field: string;
  /** Undefined if the manifest doesn't set the field. */
  before: string | undefined;
  after: string | undefined;
  change: Change;
  /** Changes what runs in a fort: the image, its variables, its volumes or the icon. */
  critical: boolean;
}

/** The order of the fields on the page. Others follow. */
const ORDER = [
  "icon", "container.image", "container.env", "container.volumes", "container.port", "container.health_path",
  "container.platforms", "version", "name", "id", "label", "tagline", "description", "category", "tags", "author",
  "license", "repo_url", "docs_url", "min_scope_version", "min_voidable_ui", "commands",
];
const CRITICAL = ["icon", "container.image", "container.env", "container.volumes"];

const within = (field: string, group: string) => field === group || /^[. ]/.test(field.slice(group.length)) && field.startsWith(group);

function rank(field: string): number {
  const index = ORDER.findIndex((group) => within(field, group));
  return index === -1 ? ORDER.length : index;
}

/** What tells the items of a list apart: their key or their name, if every item has another one. */
function identityOf(items: readonly JsonValue[]): "key" | "name" | undefined {
  return (["key", "name"] as const).find((member) => {
    const values = items.map((item) => (isObject(item) ? item[member] : undefined));
    return values.every((value) => typeof value === "string") && new Set(values).size === items.length;
  });
}

const isObject = (value: JsonValue): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Collects the fields of a value. Items of a list go by their key or name, so that a
 * new one doesn't shift the rest. The list of those shows a changed order too. Other
 * objects in a list go by their place.
 */
function flatten(value: JsonValue, path: string, fields: Map<string, string>): void {
  if (Array.isArray(value)) {
    const items: JsonValue[] = value;
    const identity = items.length > 0 ? identityOf(items) : undefined;
    if (identity !== undefined) {
      const named = (items as JsonObject[]).map(({ [identity]: id, ...item }) => ({ id: id as string, item }));
      fields.set(`${path} (${identity}s)`, named.map(({ id }) => id).join(", "));
      for (const { id, item } of named) flatten(item, `${path}.${id}`, fields);
    } else if (items.length > 0 && items.every(isObject)) {
      items.forEach((item, i) => { flatten(item, `${path}[${String(i)}]`, fields); });
    } else {
      fields.set(path, items.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join(", "));
    }
  } else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) flatten(item, path ? `${path}.${key}` : key, fields);
  } else {
    fields.set(path, String(value));
  }
}

function fieldsOf(app: CatalogApp | undefined): Map<string, string> {
  const fields = new Map<string, string>();
  if (!app) return fields;
  const { icon_url: icon, ...manifest } = toWireJson(CatalogAppSchema, app) as Record<string, JsonValue>;
  // Its file name is its hash. The host in front of it says nothing.
  if (typeof icon === "string") fields.set("icon", icon.slice(icon.lastIndexOf("/") + 1));
  flatten(manifest, "", fields);
  return fields;
}

/** Every field that either manifest sets, the same ones included. */
export const diffApps = (before: CatalogApp | undefined, after: CatalogApp | undefined): DiffRow[] =>
  compare(fieldsOf(before), fieldsOf(after), CRITICAL).sort((a, b) => rank(a.field) - rank(b.field));

/** The same for any JSON, in the order of its fields. `critical` has the start of the fields that matter most. */
export function diffJson(before: JsonObject | undefined, after: JsonObject | undefined, critical: readonly string[]): DiffRow[] {
  const [old, current] = [before, after].map((value) => {
    const fields = new Map<string, string>();
    if (value) flatten(value, "", fields);
    return fields;
  });
  const rows = compare(old ?? new Map<string, string>(), current ?? new Map<string, string>(), critical);
  return rows.sort((a, b) => Number(b.critical) - Number(a.critical));
}

function compare(old: Map<string, string>, current: Map<string, string>, critical: readonly string[]): DiffRow[] {
  return [...new Set([...current.keys(), ...old.keys()])]
    .map((field): DiffRow => {
      const [was, is] = [old.get(field), current.get(field)];
      return {
        field,
        before: was,
        after: is,
        change: was === is ? "same" : was === undefined ? "added" : is === undefined ? "removed" : "changed",
        critical: critical.some((group) => within(field, group)),
      };
    });
}
