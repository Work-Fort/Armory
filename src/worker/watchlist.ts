// SPDX-License-Identifier: Apache-2.0
// The entries that a user chose to get mail about. Only the user's own session reads or changes
// them: never an admin, and nothing public says who watches an entry or how many do.
import { CatalogEntryKind, ListWatchlistResponseSchema } from "@workfort/proto";
import { Fields } from "./body";
import { APP_NAME, APP_NAME_MAX } from "./manifest";
import { errorResponse, notFound } from "./responses";
import { requireUser } from "./session";
import { APPS, WORKFLOWS, type Kind } from "./submission-rules";
import { JSON_TYPE, messageJson, readPaging } from "./wire";

/** The kinds that Armory publishes, by their names in the contract. */
const KINDS: Readonly<Record<string, Kind>> = {
  CATALOG_ENTRY_KIND_CONTAINER_APP: APPS,
  CATALOG_ENTRY_KIND_WORKFLOW: WORKFLOWS,
};

/** The entry that a request names, or the response that refuses it. `at` is where the request has it. */
function readEntry(kindName: unknown, entryId: unknown, at: string): { kind: Kind; entryId: string } | Response {
  const kind = typeof kindName === "string" && Object.hasOwn(KINDS, kindName) ? KINDS[kindName] : undefined;
  const isId = typeof entryId === "string" && entryId.length <= APP_NAME_MAX && APP_NAME.test(entryId);
  if (kind && isId) return { kind, entryId };
  return errorResponse(422, "invalid_request", "the request is not valid", {
    errors: [
      ...(kind ? [] : [{ location: `${at}.entry_kind`, message: `must be one of ${Object.keys(KINDS).join(", ")}` }]),
      ...(isId ? [] : [{ location: `${at}.entry_id`, message: "must be the ID of an app or a workflow" }]),
    ],
  });
}

/** POST /api/v1/watchlist */
export async function watchEntry(request: Request, env: Cloudflare.Env): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const fields = await Fields.read(request, ["entry_kind", "entry_id"]);
  if (fields instanceof Response) return fields;
  const invalid = fields.refusal();
  if (invalid) return invalid;
  const entry = readEntry(fields.raw("entry_kind"), fields.raw("entry_id"), "body");
  if (entry instanceof Response) return entry;
  const { kind, entryId } = entry;
  // Also a delisted one: what is installed stays, and so do the advisories about it.
  const [, found] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO watchlist (account_id, kind, entry_id, created_at)
       SELECT ?, '${kind.noun}', id, ? FROM ${kind.entries} WHERE id = ? ON CONFLICT DO NOTHING`,
    ).bind(user.id, new Date().toISOString(), entryId),
    env.DB.prepare(`SELECT id FROM ${kind.entries} WHERE id = ?`).bind(entryId),
  ]);
  return found?.results.length ? new Response(null, { status: 204 }) : notFound();
}

/** DELETE /api/v1/watchlist?entry_kind=&entry_id= */
export async function unwatchEntry(request: Request, env: Cloudflare.Env): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const params = new URL(request.url).searchParams;
  const entry = readEntry(params.get("entry_kind"), params.get("entry_id"), "query");
  if (entry instanceof Response) return entry;
  await env.DB.prepare("DELETE FROM watchlist WHERE account_id = ? AND kind = ? AND entry_id = ?")
    .bind(user.id, entry.kind.noun, entry.entryId).run();
  return new Response(null, { status: 204 });
}

/** GET /api/v1/watchlist: newest first. */
export async function listWatchlist(request: Request, env: Cloudflare.Env): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const { page, limit, errors } = readPaging(new URL(request.url).searchParams);
  if (errors.length > 0) {
    return errorResponse(400, "invalid_query", "the query parameters are not valid", { errors });
  }
  const [count, rows] = await env.DB.batch([
    env.DB.prepare("SELECT count(*) AS total FROM watchlist WHERE account_id = ?").bind(user.id),
    env.DB.prepare(
      `SELECT kind, entry_id, created_at FROM watchlist WHERE account_id = ?
       ORDER BY created_at DESC, kind, entry_id LIMIT ? OFFSET ?`,
    ).bind(user.id, limit, (page - 1) * limit),
  ]);
  const body = messageJson(ListWatchlistResponseSchema, {
    items: ((rows?.results ?? []) as { kind: Kind["noun"]; entry_id: string; created_at: string }[]).map((row) => ({
      entryKind: row.kind === "app" ? CatalogEntryKind.CONTAINER_APP : CatalogEntryKind.WORKFLOW,
      entryId: row.entry_id,
      createdAt: row.created_at,
    })),
    total: (count?.results[0] as { total: number } | undefined)?.total ?? 0,
    page,
    limit,
  });
  return new Response(body, { headers: { "Content-Type": JSON_TYPE } });
}
