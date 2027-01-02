// SPDX-License-Identifier: Apache-2.0
// What the public lists of apps and of workflows have in common.
import type { DescMessage, MessageInitShape } from "@bufbuild/protobuf";
import { ListCategoriesResponseSchema } from "@workfort/proto";
import { edgeCached } from "./edge-cache";
import { CATEGORY, CATEGORY_MAX } from "./manifest";
import { errorResponse } from "./responses";
import { JSON_TYPE, messageJson, readPaging, sha256Hex } from "./wire";

/** How long a publish or delist takes to be live everywhere. */
export const CACHE_CONTROL = "public, max-age=60, s-maxage=60";

const QUERY_MAX = 100;

export interface PageOf<Row> {
  rows: Row[];
  total: number;
  page: number;
  limit: number;
}

/** A table of published entries, with its index in the table <table>_fts. */
export type Listed = "apps" | "workflows";

/** A cacheable response. */
export async function json<Desc extends DescMessage>(
  schema: Desc,
  message: MessageInitShape<Desc>,
  etag?: string,
): Promise<Response> {
  const body = messageJson(schema, message);
  return new Response(body, {
    headers: {
      "Content-Type": JSON_TYPE,
      "Cache-Control": CACHE_CONTROL,
      ETag: etag ?? `"${await sha256Hex(body)}"`,
    },
  });
}

/** The words of a search, lowercase. Punctuation only separates words, as in the index. */
const searchWords = (q: string) =>
  q.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? [];

/** The refusal of a client that asks D1 too often, if so. */
export async function searchLimited(request: Request, env: Cloudflare.Env): Promise<Response | undefined> {
  const key = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!env.SEARCH_RATE_LIMITER || (await env.SEARCH_RATE_LIMITER.limit({ key })).success) return undefined;
  return errorResponse(429, "rate_limited", "too many requests", { headers: { "Retry-After": "60" } });
}

/** GET /api/v1/<table>?q&category&page&limit. `write` makes the response from a page of rows. */
export async function listPublished<Row>(
  table: Listed,
  columns: string,
  { origin, searchParams: params }: URL,
  request: Request,
  env: Cloudflare.Env,
  ctx: ExecutionContext,
  write: (page: PageOf<Row>) => Promise<Response>,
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
  const paging = readPaging(params);
  errors.push(...paging.errors);
  if (errors.length > 0) {
    return errorResponse(400, "invalid_query", "the query parameters are not valid", { errors });
  }
  const { page, limit } = paging;

  const words = searchWords(q);
  if (q && words.length === 0) return write({ rows: [], total: 0, page, limit });

  const key = new URLSearchParams({
    q: words.join(" "),
    category,
    page: String(page),
    limit: String(limit),
  });
  return edgeCached(ctx, `${origin}/api/v1/${table}?${key.toString()}`, async () => {
    // Only requests that reach D1 count, so popular pages never run into it.
    const limited = await searchLimited(request, env);
    if (limited) return limited;
    return write({ ...(await search<Row>(env, table, columns, words, category, page, limit)), page, limit });
  });
}

async function search<Row>(
  env: Cloudflare.Env,
  table: Listed,
  columns: string,
  words: string[],
  category: string,
  page: number,
  limit: number,
): Promise<{ rows: Row[]; total: number }> {
  let from = `${table} WHERE ${table}.status = 'published'`;
  let order = `${table}.label COLLATE NOCASE, ${table}.id`;
  const values: string[] = [];
  if (words.length > 0) {
    from = `${table}_fts JOIN ${table} ON ${table}.id = ${table}_fts.id
      WHERE ${table}_fts MATCH ? AND ${table}.status = 'published'`;
    // A match in the name or label counts most. The weights follow the column order.
    order = `bm25(${table}_fts, 8, 10, 4, 1, 2, 2), ${table}.id`;
    // Quoted, so no word is read as an FTS5 operator. Each one matches as a prefix.
    values.push(words.map((word) => `"${word}"*`).join(" "));
  }
  if (category) {
    from += ` AND ${table}.category = ?`;
    values.push(category);
  }
  const [count, rows] = await env.DB.batch([
    env.DB.prepare(`SELECT count(*) AS total FROM ${from}`).bind(...values),
    env.DB.prepare(`SELECT ${columns} FROM ${from} ORDER BY ${order} LIMIT ? OFFSET ?`).bind(
      ...values,
      limit,
      (page - 1) * limit,
    ),
  ]);
  return {
    rows: (rows?.results ?? []) as Row[],
    total: (count?.results[0] as { total: number } | undefined)?.total ?? 0,
  };
}

/** The categories that have published entries. */
export async function categoriesOf(env: Cloudflare.Env, table: Listed): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT category AS name, count(*) AS count FROM ${table} WHERE status = 'published' GROUP BY category ORDER BY category`,
  ).all<{ name: string; count: number }>();
  return json(ListCategoriesResponseSchema, { categories: results });
}
