// SPDX-License-Identifier: Apache-2.0
// Compares two manifests field by field. It walks whatever fields there are, so
// a field that a later contract adds shows up without a change here.
import type { JsonValue } from "@bufbuild/protobuf";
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

const isNamed = (value: JsonValue): value is { name: string } =>
  typeof value === "object" && value !== null && !Array.isArray(value) && typeof value.name === "string";

/**
 * Collects the fields of a value. Items of a list go by their name, so that a
 * new one doesn't shift the rest. The list of names shows a changed order too.
 */
function flatten(value: JsonValue, path: string, fields: Map<string, string>): void {
  if (Array.isArray(value)) {
    const items: JsonValue[] = value;
    if (items.length > 0 && items.every(isNamed)) {
      fields.set(`${path} (names)`, items.map(({ name }) => name).join(", "));
      for (const { name, ...item } of items) flatten(item, `${path}.${name}`, fields);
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
export function diffApps(before: CatalogApp | undefined, after: CatalogApp | undefined): DiffRow[] {
  const [old, current] = [fieldsOf(before), fieldsOf(after)];
  return [...new Set([...current.keys(), ...old.keys()])]
    .map((field): DiffRow => {
      const [was, is] = [old.get(field), current.get(field)];
      return {
        field,
        before: was,
        after: is,
        change: was === is ? "same" : was === undefined ? "added" : is === undefined ? "removed" : "changed",
        critical: CRITICAL.some((group) => within(field, group)),
      };
    })
    .sort((a, b) => rank(a.field) - rank(b.field));
}
