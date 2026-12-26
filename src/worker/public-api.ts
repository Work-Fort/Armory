// SPDX-License-Identifier: Apache-2.0
// The public read API: no sign-in, published apps only, readable from any origin.
import {
  create,
  toJsonString,
  type DescMessage,
  type JsonValue,
  type MessageInitShape,
} from "@bufbuild/protobuf";
import {
  CatalogAppSchema,
  CatalogSchema,
  fromWireJson,
  GetAppResponseSchema,
  ListAppsResponseSchema,
  ListCategoriesResponseSchema,
  type CatalogApp,
} from "@workfort/proto";
import { edgeCached, revalidate } from "./edge-cache";
import { APP_NAME, APP_NAME_MAX, CATEGORY, CATEGORY_MAX } from "./manifest";
import { errorResponse, methodNotAllowed, notFound } from "./responses";

/** How long a publish or delist takes to be live everywhere. */
const CACHE_CONTROL = "public, max-age=60, s-maxage=60";
const ICON_CACHE_CONTROL = "public, max-age=31536000, immutable";

/** Part of the catalog's ETag. Raise it when the same data is written differently. */
const CATALOG_FORMAT = 1;

const QUERY_MAX = 100;
const PAGE_MAX = 10_000;
const LIMIT_MAX = 50;
const LIMIT_DEFAULT = 24;

interface AppRow {
  manifest_json: string;
  icon_sha256: string | null;
  icon_ext: string | null;
}

interface ListedAppRow extends AppRow {
  owner_github_login: string;
  created_at: string;
  updated_at: string;
}

const LISTED_COLUMNS =
  "apps.manifest_json, apps.icon_sha256, apps.icon_ext, apps.owner_github_login, apps.created_at, apps.updated_at";

/** Answers a public path, or returns undefined if the path is not one. */
export async function publicApi(
  request: Request,
  env: Cloudflare.Env,
  ctx: ExecutionContext,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const handler = route(url, request, env, ctx);
  if (!handler) return undefined;

  const response =
    request.method === "GET" || request.method === "HEAD"
      ? revalidate(request, await handler())
      : methodNotAllowed();
  // Copied, because the headers of a cached response are immutable. Never add
  // Access-Control-Allow-Credentials.
  const open = new Response(response.body, response);
  open.headers.set("Access-Control-Allow-Origin", "*");
  return open;
}

function route(
  { origin, pathname, searchParams }: URL,
  request: Request,
  env: Cloudflare.Env,
  ctx: ExecutionContext,
): (() => Promise<Response>) | undefined {
  if (pathname === "/catalog.json") {
    return () => edgeCached(ctx, `${origin}/catalog.json`, () => catalog(env, origin));
  }
  if (pathname === "/api/v1/categories") {
    return () => edgeCached(ctx, `${origin}/api/v1/categories`, () => categories(env));
  }
  if (pathname === "/api/v1/apps") {
    return () => listApps(searchParams, origin, request, env, ctx);
  }
  const id = /^\/api\/v1\/apps\/([^/]+)$/.exec(pathname)?.[1];
  if (id !== undefined) {
    return async () =>
      id.length <= APP_NAME_MAX && APP_NAME.test(id)
        ? edgeCached(ctx, `${origin}/api/v1/apps/${id}`, () => appDetail(env, origin, id))
        : notFound();
  }
  const [, sha256, ext] = /^\/icons\/([0-9a-f]{64})\.(png|webp)$/.exec(pathname) ?? [];
  if (sha256 !== undefined && ext !== undefined) {
    return async () => {
      const key = `${origin}/icons/${sha256}.${ext}`;
      const response = await edgeCached(ctx, key, () => icon(env, sha256, ext));
      if (response.status !== 200) return response;
      // Clients keep an icon forever, but the edge only for as long as the rest,
      // so that a delisted app's icon stops being served.
      const lasting = new Response(response.body, response);
      lasting.headers.set("Cache-Control", ICON_CACHE_CONTROL);
      return lasting;
    };
  }
  return undefined;
}

/**
 * Writes a response body. Empty lists and zeros are kept: Scope refuses a
 * catalog without "apps".
 */
async function json<Desc extends DescMessage>(
  schema: Desc,
  message: MessageInitShape<Desc>,
  etag?: string,
): Promise<Response> {
  const body = toJsonString(schema, create(schema, message), {
    useProtoFieldName: true,
    alwaysEmitImplicit: true,
  });
  return new Response(body, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": CACHE_CONTROL,
      ETag: etag ?? `"${await sha256Hex(body)}"`,
    },
  });
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function catalogApp(row: AppRow, origin: string): CatalogApp {
  const app = fromWireJson(CatalogAppSchema, JSON.parse(row.manifest_json) as JsonValue);
  app.iconUrl =
    row.icon_sha256 !== null && row.icon_ext !== null
      ? `${origin}/icons/${row.icon_sha256}.${row.icon_ext}`
      : undefined;
  return app;
}

const listedApp = (row: ListedAppRow, origin: string) => ({
  app: catalogApp(row, origin),
  ownerLogin: row.owner_github_login,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

async function catalog(env: Cloudflare.Env, origin: string): Promise<Response> {
  // One batch is one transaction, so the ETag always belongs to these apps.
  const [meta, apps] = await env.DB.batch([
    env.DB.prepare("SELECT updated_at, version FROM catalog_meta WHERE id = 1"),
    env.DB.prepare(
      "SELECT manifest_json, icon_sha256, icon_ext FROM apps WHERE status = 'published' ORDER BY id",
    ),
  ]);
  const current = meta?.results[0] as { updated_at: string; version: number } | undefined;
  if (!current || !apps) throw new Error("catalog_meta has no row");
  return json(
    CatalogSchema,
    {
      schemaVersion: 1,
      updatedAt: current.updated_at,
      apps: (apps.results as AppRow[]).map((row) => catalogApp(row, origin)),
    },
    `"${String(CATALOG_FORMAT)}-${String(current.version)}"`,
  );
}

/** A whole number from 1 to max, the fallback if absent, or undefined if invalid. */
function positiveInt(value: string | null, fallback: number, max: number): number | undefined {
  if (!value) return fallback;
  const parsed = /^[1-9]\d{0,8}$/.test(value) ? Number(value) : Infinity;
  return parsed <= max ? parsed : undefined;
}

/** The words of a search, lowercase. Punctuation only separates words, as in the index. */
const searchWords = (q: string) =>
  q.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? [];

async function listApps(
  params: URLSearchParams,
  origin: string,
  request: Request,
  env: Cloudflare.Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const errors: { location: string; message: string }[] = [];
  const invalid = (name: string, message: string) => {
    errors.push({ location: `query.${name}`, message });
  };
  const q = (params.get("q") ?? "").trim();
  if (q.length > QUERY_MAX) invalid("q", `must be at most ${String(QUERY_MAX)} characters`);
  const category = params.get("category") ?? "";
  if (category && (category.length > CATEGORY_MAX || !CATEGORY.test(category))) {
    invalid("category", "is not a valid category name");
  }
  const page = positiveInt(params.get("page"), 1, PAGE_MAX);
  if (page === undefined) invalid("page", `must be an integer from 1 to ${String(PAGE_MAX)}`);
  const limit = positiveInt(params.get("limit"), LIMIT_DEFAULT, LIMIT_MAX);
  if (limit === undefined) invalid("limit", `must be an integer from 1 to ${String(LIMIT_MAX)}`);
  if (errors.length > 0 || page === undefined || limit === undefined) {
    return errorResponse(400, "invalid_query", "the query parameters are not valid", { errors });
  }

  const words = searchWords(q);
  if (q && words.length === 0) {
    return json(ListAppsResponseSchema, { items: [], total: 0, page, limit });
  }

  const key = new URLSearchParams({
    q: words.join(" "),
    category,
    page: String(page),
    limit: String(limit),
  });
  return edgeCached(ctx, `${origin}/api/v1/apps?${key.toString()}`, async () => {
    // Only requests that reach D1 count, so popular pages never run into it.
    const client = request.headers.get("CF-Connecting-IP") ?? "unknown";
    if (env.SEARCH_RATE_LIMITER && !(await env.SEARCH_RATE_LIMITER.limit({ key: client })).success) {
      return errorResponse(429, "rate_limited", "too many requests", {
        headers: { "Retry-After": "60" },
      });
    }
    return searchApps(env, origin, words, category, page, limit);
  });
}

async function searchApps(
  env: Cloudflare.Env,
  origin: string,
  words: string[],
  category: string,
  page: number,
  limit: number,
): Promise<Response> {
  let from = "apps WHERE apps.status = 'published'";
  let order = "apps.label COLLATE NOCASE, apps.id";
  const values: string[] = [];
  if (words.length > 0) {
    from = "apps_fts JOIN apps ON apps.id = apps_fts.id WHERE apps_fts MATCH ? AND apps.status = 'published'";
    // A match in the name or label counts most. The weights follow the column order.
    order = "bm25(apps_fts, 8, 10, 4, 1, 2), apps.id";
    // Quoted, so no word is read as an FTS5 operator. Each one matches as a prefix.
    values.push(words.map((word) => `"${word}"*`).join(" "));
  }
  if (category) {
    from += " AND apps.category = ?";
    values.push(category);
  }
  const [count, rows] = await env.DB.batch([
    env.DB.prepare(`SELECT count(*) AS total FROM ${from}`).bind(...values),
    env.DB.prepare(`SELECT ${LISTED_COLUMNS} FROM ${from} ORDER BY ${order} LIMIT ? OFFSET ?`).bind(
      ...values,
      limit,
      (page - 1) * limit,
    ),
  ]);
  return json(ListAppsResponseSchema, {
    items: ((rows?.results ?? []) as ListedAppRow[]).map((row) => listedApp(row, origin)),
    total: (count?.results[0] as { total: number } | undefined)?.total ?? 0,
    page,
    limit,
  });
}

async function appDetail(env: Cloudflare.Env, origin: string, id: string): Promise<Response> {
  const row = await env.DB.prepare(
    `SELECT ${LISTED_COLUMNS} FROM apps WHERE id = ? AND status = 'published'`,
  )
    .bind(id)
    .first<ListedAppRow>();
  if (!row) return notFound();
  return json(GetAppResponseSchema, { app: listedApp(row, origin) });
}

async function categories(env: Cloudflare.Env): Promise<Response> {
  const { results } = await env.DB.prepare(
    "SELECT category AS name, count(*) AS count FROM apps WHERE status = 'published' GROUP BY category ORDER BY category",
  ).all<{ name: string; count: number }>();
  return json(ListCategoriesResponseSchema, { categories: results });
}

/** An icon is public only while a published app uses it, so none is served before its review. */
async function icon(env: Cloudflare.Env, sha256: string, ext: string): Promise<Response> {
  // D1 returns a BLOB as a list of numbers.
  const bytes = await env.DB.prepare(
    `SELECT bytes FROM icons WHERE sha256 = ? AND ext = ? AND EXISTS (
       SELECT 1 FROM apps
       WHERE icon_sha256 = icons.sha256 AND icon_ext = icons.ext AND status = 'published')`,
  )
    .bind(sha256, ext)
    .first<number[]>("bytes");
  if (!bytes) return notFound();
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": `image/${ext}`,
      "Cache-Control": CACHE_CONTROL,
      ETag: `"${sha256}"`,
    },
  });
}
