// SPDX-License-Identifier: Apache-2.0
// The public read API: no sign-in, published apps and workflows only, readable from any origin.
import {
  CatalogSchema,
  GetAppResponseSchema,
  ListAppsResponseSchema,
} from "@workfort/proto";
import { accountColumn, ownerNames, readAccount } from "./accounts";
import { advisoryFeed } from "./advisories";
import { edgeCached, revalidate } from "./edge-cache";
import { entryDigest } from "./entry-digest";
import { CACHE_CONTROL, categoriesOf, json, listPublished, searchLimited } from "./listing";
import { APP_NAME, APP_NAME_MAX } from "./manifest";
import { releaseBindings, selectBindings, type BindingRow } from "./release-artifacts";
import { methodNotAllowed, noStore, notFound } from "./responses";
import { readPublicScan, scanColumn, type ScanRow } from "./security-records";
import { publicVerifications, selectPublic, type PublicRow } from "./verification-records";
import { catalogApp, type AppRow } from "./wire";
import {
  listWorkflows, publicBundle, publishedWorkflow, selectPublishedWorkflows, workflowDetail, type PublishedWorkflowRow,
} from "./workflow-catalog";

/** For what has its digest in its address. */
const FOREVER = "public, max-age=31536000, immutable";

/** Part of the catalog's ETag. Raise it when the same data is written differently. */
const CATALOG_FORMAT = 8;

interface PublishedRow extends AppRow, ScanRow {
  published_revision_id: string;
}

interface ListedAppRow extends PublishedRow {
  /** For `readAccount`. */
  owner: string | null;
  created_at: string;
  updated_at: string;
}

const publishedColumns = (env: Cloudflare.Env) =>
  `apps.manifest_json, apps.published_revision_id, apps.icon_sha256, apps.icon_ext,
   ${scanColumn("apps.published_revision_id", env)} AS security_scan`;
const listedColumns = (env: Cloudflare.Env) =>
  `${publishedColumns(env)}, ${accountColumn("apps.owner_account")} AS owner, apps.created_at, apps.updated_at`;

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
  url: URL,
  request: Request,
  env: Cloudflare.Env,
  ctx: ExecutionContext,
): (() => Promise<Response>) | undefined {
  const { origin, pathname } = url;
  switch (pathname) {
    case "/catalog.json":
      return () => edgeCached(ctx, `${origin}/catalog.json`, () => catalog(env, origin));
    case "/advisories.json":
      return () => edgeCached(ctx, `${origin}/advisories.json`, () => advisoryFeed(env));
    case "/api/v1/categories":
      return () => edgeCached(ctx, `${origin}/api/v1/categories`, () => categoriesOf(env, "apps"));
    case "/api/v1/workflow-categories":
      return () => edgeCached(ctx, `${origin}/api/v1/workflow-categories`, () => categoriesOf(env, "workflows"));
    case "/api/v1/apps":
      return () => listApps(url, request, env, ctx);
    case "/api/v1/workflows":
      return () => listWorkflows(url, request, env, ctx);
  }
  const [, list, id] = /^\/api\/v1\/(apps|workflows)\/([^/]+)$/.exec(pathname) ?? [];
  if (list !== undefined && id !== undefined) {
    const detail = list === "apps" ? appDetail : workflowDetail;
    // Never from a cache: an installer asks here, right before it installs, whether the entry is
    // still published and whether new installs are paused.
    return async () =>
      id.length <= APP_NAME_MAX && APP_NAME.test(id) ? ((await searchLimited(request, env)) ?? detail(env, origin, id)) : notFound();
  }
  const [, sha256, ext] = /^\/icons\/([0-9a-f]{64})\.(png|webp)$/.exec(pathname) ?? [];
  if (sha256 !== undefined && ext !== undefined) {
    return () => lasting(ctx, `${origin}/icons/${sha256}.${ext}`, () => icon(env, sha256, ext));
  }
  const bundle = /^\/workflows\/sha256\/([0-9a-f]{64})\.json$/.exec(pathname)?.[1];
  if (bundle !== undefined) {
    return () => lasting(ctx, `${origin}/workflows/sha256/${bundle}.json`, () => publicBundle(env, bundle));
  }
  return undefined;
}

/**
 * Clients keep it forever, but the edge only for as long as the rest, so that what
 * a delisted app or workflow has stops being served.
 */
async function lasting(ctx: ExecutionContext, key: string, build: () => Promise<Response>): Promise<Response> {
  const response = await edgeCached(ctx, key, build);
  if (response.status !== 200) return response;
  const kept = new Response(response.body, response);
  kept.headers.set("Cache-Control", FOREVER);
  return kept;
}

/** What Armory adds to apps, by the ID of the published revision that it belongs to. */
interface Additions {
  verifications: ReturnType<typeof publicVerifications>;
  releases: ReturnType<typeof releaseBindings>;
}

/** A published app with its digest, its artifacts and what the tests and the scan of exactly its published revision found. */
async function publishedApp(row: PublishedRow, origin: string, { verifications, releases }: Additions) {
  const app = catalogApp(row, origin);
  const verification = verifications.get(row.published_revision_id);
  const releaseArtifacts = releases.get(row.published_revision_id);
  const securityScan = readPublicScan(row);
  return {
    ...app,
    entryDigest: await entryDigest(app),
    ...(verification && { verification }),
    ...(releaseArtifacts && { releaseArtifacts }),
    ...(securityScan && { securityScan }),
  };
}

/** The two queries for the revisions that some SQL lists, which `additions` reads. */
const selectAdditions = (revisions: string) => [
  selectPublic(`l.submission_revision_id IN (${revisions})`),
  selectBindings(`b.status = 'active' AND b.submission_revision_id IN (${revisions})`),
];

const additions = (env: Cloudflare.Env, verified?: D1Result, released?: D1Result): Additions => ({
  verifications: publicVerifications((verified?.results ?? []) as PublicRow[], env),
  releases: releaseBindings((released?.results ?? []) as BindingRow[]),
});

async function additionsOf(env: Cloudflare.Env, rows: readonly PublishedRow[]) {
  const revisions = JSON.stringify(rows.map((row) => row.published_revision_id));
  const [verified, released] = await env.DB.batch(
    selectAdditions("SELECT value FROM json_each(?)").map((sql) => env.DB.prepare(sql).bind(revisions)),
  );
  return additions(env, verified, released);
}

const listedApp = async (row: ListedAppRow, origin: string, added: Additions) => ({
  app: await publishedApp(row, origin, added),
  ...ownerNames(readAccount(row.owner)),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

async function catalog(env: Cloudflare.Env, origin: string): Promise<Response> {
  // One batch is one transaction, so the ETag always belongs to these entries.
  const [meta, apps, workflows, verified, released] = await env.DB.batch([
    env.DB.prepare("SELECT updated_at, version FROM catalog_meta WHERE id = 1"),
    env.DB.prepare(
      `SELECT ${publishedColumns(env)} FROM apps WHERE status = 'published' ORDER BY id`,
    ),
    env.DB.prepare(selectPublishedWorkflows(env)),
    ...selectAdditions("SELECT published_revision_id FROM apps WHERE status = 'published'").map((sql) => env.DB.prepare(sql)),
  ]);
  const current = meta?.results[0] as { updated_at: string; version: number } | undefined;
  if (!current || !apps || !workflows) throw new Error("catalog_meta has no row");
  const added = additions(env, verified, released);
  return json(
    CatalogSchema,
    {
      schemaVersion: 1,
      updatedAt: current.updated_at,
      apps: await Promise.all((apps.results as PublishedRow[]).map((row) => publishedApp(row, origin, added))),
      workflows: await Promise.all((workflows.results as PublishedWorkflowRow[]).map((row) => publishedWorkflow(row, origin))),
    },
    `"${String(CATALOG_FORMAT)}-${String(current.version)}"`,
  );
}

const listApps = (url: URL, request: Request, env: Cloudflare.Env, ctx: ExecutionContext) =>
  listPublished<ListedAppRow>("apps", listedColumns(env), url, request, env, ctx, async ({ rows, ...page }) => {
    const added = await additionsOf(env, rows);
    return json(ListAppsResponseSchema, {
      ...page,
      items: await Promise.all(rows.map((row) => listedApp(row, url.origin, added))),
    });
  });

async function appDetail(env: Cloudflare.Env, origin: string, id: string): Promise<Response> {
  const row = await env.DB.prepare(
    `SELECT ${listedColumns(env)} FROM apps WHERE id = ? AND status = 'published'`,
  )
    .bind(id)
    .first<ListedAppRow>();
  if (!row) return notFound();
  return noStore(await json(GetAppResponseSchema, { app: await listedApp(row, origin, await additionsOf(env, [row])) }));
}

/**
 * An icon or picture is public only while a published app or workflow uses it, so none is
 * served before its review.
 */
async function icon(env: Cloudflare.Env, sha256: string, ext: string): Promise<Response> {
  // D1 returns a BLOB as a list of numbers.
  const bytes = await env.DB.prepare(
    `SELECT bytes FROM icons WHERE sha256 = ? AND ext = ? AND (EXISTS (
       SELECT 1 FROM apps
       WHERE icon_sha256 = icons.sha256 AND icon_ext = icons.ext AND status = 'published')
     OR EXISTS (
       SELECT 1 FROM workflows
       WHERE icon_sha256 = icons.sha256 AND icon_ext = icons.ext AND status = 'published')
     OR EXISTS (
       SELECT 1 FROM workflow_pictures AS p JOIN workflows AS w ON w.published_revision_id = p.revision_id
       WHERE p.sha256 = icons.sha256 AND w.status = 'published'))`,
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
