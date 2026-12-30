// SPDX-License-Identifier: Apache-2.0
// Reading and writing the workfort.armory.v1 messages.
import {
  create,
  toJsonString,
  type DescMessage,
  type JsonValue,
  type MessageInitShape,
} from "@bufbuild/protobuf";
import { CatalogAppSchema, fromWireJson, type CatalogApp } from "@workfort/proto";

export const JSON_TYPE = "application/json; charset=utf-8";

const PAGE_MAX = 10_000;
const LIMIT_MAX = 50;
const LIMIT_DEFAULT = 24;

export interface AppRow {
  manifest_json: string;
  icon_sha256: string | null;
  icon_ext: string | null;
}

/**
 * How bodies are written. Empty lists, zeros and false are kept: Scope refuses a
 * catalog without "apps". entry_digest depends on this too.
 */
export const WRITE_OPTIONS = { useProtoFieldName: true, alwaysEmitImplicit: true } as const;

/** Writes a response body. */
export const messageJson = <Desc extends DescMessage>(schema: Desc, message: MessageInitShape<Desc>) =>
  toJsonString(schema, create(schema, message), WRITE_OPTIONS);

/** A stored app, with the icon_url that Armory gives it. */
export function catalogApp(row: AppRow, origin: string): CatalogApp {
  const app = fromWireJson(CatalogAppSchema, JSON.parse(row.manifest_json) as JsonValue);
  app.iconUrl =
    row.icon_sha256 !== null && row.icon_ext !== null
      ? `${origin}/icons/${row.icon_sha256}.${row.icon_ext}`
      : undefined;
  return app;
}

export async function sha256Hex(data: string | Uint8Array<ArrayBuffer>): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Reads the query parameters page and limit. Use them only if there are no errors. */
export function readPaging(params: URLSearchParams) {
  const errors: { location: string; message: string }[] = [];
  const read = (name: string, fallback: number, max: number): number => {
    const value = params.get(name);
    if (!value) return fallback;
    const parsed = /^[1-9]\d{0,8}$/.test(value) ? Number(value) : Infinity;
    if (parsed <= max) return parsed;
    errors.push({ location: `query.${name}`, message: `must be an integer from 1 to ${String(max)}` });
    return fallback;
  };
  return { page: read("page", 1, PAGE_MAX), limit: read("limit", LIMIT_DEFAULT, LIMIT_MAX), errors };
}
