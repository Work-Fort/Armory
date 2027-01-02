// SPDX-License-Identifier: Apache-2.0
// CatalogApp.entry_digest: which published manifest a catalog entry is. The rule is in
// workfort/armory/v1/catalog.proto, and others compute it again, so it can never change.
import { toJson, type JsonObject, type JsonValue } from "@bufbuild/protobuf";
import { CatalogAppSchema, type CatalogApp } from "@workfort/proto";
import { MANIFEST_KEYS } from "./manifest";
import { sha256Hex, WRITE_OPTIONS } from "./wire";

const PUBLISHED: ReadonlySet<string> = new Set(MANIFEST_KEYS.app);

/**
 * RFC 8785 (JCS). JSON.stringify writes strings and numbers as it demands, and
 * sort() compares UTF-16 code units, as it does.
 */
export function jcs(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(jcs).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const members = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${members.map(([key, member]) => `${JSON.stringify(key)}:${jcs(member)}`).join(",")}}`;
}

/**
 * The text that is hashed: the app as the catalog writes it, without what Armory adds
 * to the manifest (icon_url, verification, entry_digest, release_artifacts and security_scan). Empty
 * tags are left out, unlike other empty lists, so an app without tags keeps the digest
 * that it had before there were any.
 */
export function canonicalEntry(app: CatalogApp): string {
  const written = toJson(CatalogAppSchema, app, WRITE_OPTIONS) as JsonObject;
  const isHashed = (key: string) => PUBLISHED.has(key) && (key !== "tags" || app.tags.length > 0);
  return jcs(Object.fromEntries(Object.entries(written).filter(([key]) => isHashed(key))));
}

export const entryDigest = async (app: CatalogApp) => `sha256:${await sha256Hex(canonicalEntry(app))}`;
