// SPDX-License-Identifier: Apache-2.0
// CatalogApp.release_artifacts: where the image of a published release is in the public
// artifact storage. The rules are in ReleaseArtifactBinding of
// workfort/armory/v1/catalog.proto. Armory never passes the bytes on.
import { create, toJson } from "@bufbuild/protobuf";
import {
  ReleaseArtifactBindingSchema, ReleaseArtifactPlatformSchema, type ReleaseArtifactBinding,
} from "@workfort/proto";
import { artifactKey, artifactPath, LAYERS_MAX, MANIFEST_TYPES, PLATFORM_SIZE_MAX, type Role } from "./artifact-objects";
import { audited } from "./audit";
import { refuseBearer } from "./bearer";
import { readAtMost } from "./body";
import { errorResponse, methodNotAllowed, noStore, notFound, type ProblemErrorInit } from "./responses";
import { requireAdmin, type User } from "./session";
import { DIGEST } from "./verification-report";
import { JSON_TYPE, sha256Hex, WRITE_OPTIONS } from "./wire";

export const RELEASE_ARTIFACTS_PATH = "/api/v1/release-artifacts";

const BODY_MAX = 1024 * 1024;
const PLATFORMS_MAX = 16;

const BASE_URL = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*(:[0-9]{1,5})?(\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*$/;
const BASE_URL_MAX = 512;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i;
/** The digest of no bytes, which some tools give for a missing index. */
const EMPTY_DIGEST = "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

// Registration

interface Platform {
  platform: string;
  platform_manifest_digest: string;
  manifest_media_type: string;
  manifest_size_bytes: number;
  config_digest: string;
  config_size_bytes: number;
  total_size_bytes: number;
}

interface ArtifactObject {
  platform: string;
  digest: string;
  role: Role;
  media_type: string;
  size_bytes: number;
}

interface Registration {
  submission_id: string;
  revision: number;
  artifact_base_url: string;
  source_index_digest: string | null;
  platforms: Platform[];
  objects: ArtifactObject[];
}

const BODY_KEYS = ["submission_id", "revision", "artifact_base_url", "source_index_digest", "platforms"];
const PLATFORM_KEYS = [
  "platform", "platform_manifest_digest", "manifest_media_type", "manifest_size_bytes",
  "config_digest", "config_media_type", "config_size_bytes", "total_size_bytes", "layers",
];
const LAYER_KEYS = ["digest", "media_type", "size_bytes"];

type Obj = Record<string, unknown>;

const invalidRequest = (detail: string, errors?: ProblemErrorInit[]) =>
  errorResponse(422, "invalid_request", detail, { errors });

/** Each method returns a usable value even after an error, so use them only without errors. */
class Reader {
  readonly errors: ProblemErrorInit[] = [];

  fail(location: string, message: string): void {
    this.errors.push({ location, message });
  }

  object(value: unknown, at: string, keys: readonly string[]): Obj {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      this.fail(at, "must be an object");
      return {};
    }
    if (Object.keys(value).some((key) => !keys.includes(key))) {
      this.fail(at, `must have no keys other than ${keys.join(", ")}`);
    }
    return value as Obj;
  }

  list(value: unknown, at: string, max: number): unknown[] {
    if (Array.isArray(value) && value.length >= 1 && value.length <= max) return value;
    this.fail(at, `must be a list of 1 to ${String(max)} entries`);
    return [];
  }

  text(value: unknown, at: string, valid: (text: string) => boolean, message: string): string {
    if (typeof value === "string" && valid(value)) return value;
    this.fail(at, message);
    return "";
  }

  digest = (value: unknown, at: string) =>
    this.text(value, at, (text) => DIGEST.test(text), `must match ${DIGEST.source}`);

  mediaType = (value: unknown, at: string) =>
    this.text(value, at, (text) => MEDIA_TYPE.test(text), "must be a media type");

  /** An int64 is a string in Proto's JSON, but readers also accept a number. */
  size(value: unknown, at: string): number {
    const size =
      typeof value === "number" || (typeof value === "string" && /^[1-9]\d{0,15}$/.test(value)) ? Number(value) : 0;
    if (Number.isSafeInteger(size) && size > 0) return size;
    this.fail(at, "must be a positive integer");
    return 0;
  }
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function readPlatform(r: Reader, value: unknown, at: string, sizes: Map<string, number>) {
  const input = r.object(value, at, PLATFORM_KEYS);
  const platform: Platform = {
    platform: r.text(input.platform, `${at}.platform`, (text) => text !== "", "must be a platform of the revision"),
    platform_manifest_digest: r.digest(input.platform_manifest_digest, `${at}.platform_manifest_digest`),
    manifest_media_type: r.text(
      input.manifest_media_type, `${at}.manifest_media_type`,
      (text) => MANIFEST_TYPES.includes(text), `must be ${MANIFEST_TYPES.join(" or ")}`,
    ),
    manifest_size_bytes: r.size(input.manifest_size_bytes, `${at}.manifest_size_bytes`),
    config_digest: r.digest(input.config_digest, `${at}.config_digest`),
    config_size_bytes: r.size(input.config_size_bytes, `${at}.config_size_bytes`),
    total_size_bytes: r.size(input.total_size_bytes, `${at}.total_size_bytes`),
  };
  const objects = new Map<string, ArtifactObject>();
  const counted = new Map<string, number>();
  const add = (role: Role, digest: string, media_type: string, size_bytes: number, where: string) => {
    if (digest === "" || size_bytes === 0) return;
    // The same bytes have one size, in whatever platform they are.
    const known = sizes.get(digest);
    if (known !== undefined && known !== size_bytes) r.fail(where, "has another size than the same digest elsewhere");
    sizes.set(digest, size_bytes);
    counted.set(digest, size_bytes);
    const key = `${role} ${digest}`;
    // An image can have the same layer twice.
    if (!objects.has(key)) objects.set(key, { platform: platform.platform, digest, role, media_type, size_bytes });
  };
  const { platform_manifest_digest: manifest, config_digest: config } = platform;
  add("manifest", manifest, platform.manifest_media_type, platform.manifest_size_bytes, `${at}.manifest_size_bytes`);
  const configType = r.mediaType(input.config_media_type, `${at}.config_media_type`);
  add("config", config, configType, platform.config_size_bytes, `${at}.config_size_bytes`);
  r.list(input.layers, `${at}.layers`, LAYERS_MAX).forEach((entry, i) => {
    const where = `${at}.layers[${String(i)}]`;
    const layer = r.object(entry, where, LAYER_KEYS);
    const digest = r.digest(layer.digest, `${where}.digest`);
    const type = r.mediaType(layer.media_type, `${where}.media_type`);
    add("layer", digest, type, r.size(layer.size_bytes, `${where}.size_bytes`), `${where}.size_bytes`);
  });
  const total = [...counted.values()].reduce((sum, size) => sum + size, 0);
  if (platform.total_size_bytes > PLATFORM_SIZE_MAX || total > PLATFORM_SIZE_MAX) {
    r.fail(`${at}.total_size_bytes`, `must be at most ${String(PLATFORM_SIZE_MAX)}`);
  } else if (platform.total_size_bytes !== total) {
    r.fail(`${at}.total_size_bytes`, "must be the size of the manifest, the config and the layers, each digest once");
  }
  return { platform, objects: [...objects.values()] };
}

async function readRegistration(request: Request): Promise<Registration | Response> {
  const body = await readAtMost(request, BODY_MAX);
  if (!body) return errorResponse(413, "too_large", `the body must be at most ${String(BODY_MAX)} bytes`);
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return invalidRequest("the body must be JSON in UTF-8");
  }
  const r = new Reader();
  const input = r.object(json, "body", BODY_KEYS);
  const submission_id = r.text(input.submission_id, "body.submission_id", (text) => text !== "", "must be a submission's ID");
  const { revision } = input;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
    r.fail("body.revision", "must be a positive integer");
  }
  const artifact_base_url = r.text(
    input.artifact_base_url, "body.artifact_base_url",
    (text) => text.length <= BASE_URL_MAX && BASE_URL.test(text) && URL.canParse(text), `must match ${BASE_URL.source}`,
  );
  const index = input.source_index_digest;
  const source_index_digest = index === undefined ? null : r.digest(index, "body.source_index_digest");
  if (index === EMPTY_DIGEST) r.fail("body.source_index_digest", "is the digest of no bytes");

  const sizes = new Map<string, number>();
  const read = r.list(input.platforms, "body.platforms", PLATFORMS_MAX).map((entry, i) =>
    readPlatform(r, entry, `body.platforms[${String(i)}]`, sizes),
  );
  const platforms = read.map(({ platform }) => platform);
  platforms.forEach(({ platform, platform_manifest_digest: digest }, i) => {
    const at = `body.platforms[${String(i)}]`;
    const before = platforms.slice(0, i);
    if (before.some((other) => other.platform === platform)) r.fail(`${at}.platform`, "is there twice");
    if (digest === "") return;
    if (before.some((other) => other.platform_manifest_digest === digest)) {
      r.fail(`${at}.platform_manifest_digest`, "is also that of another platform");
    }
    if (digest === source_index_digest) {
      r.fail("body.source_index_digest", "is the manifest of a platform: leave it out if the image has no index");
    }
  });
  if (r.errors.length > 0) return invalidRequest("the request is not valid", r.errors);
  return {
    submission_id,
    revision: revision as number,
    artifact_base_url,
    source_index_digest,
    platforms: platforms.sort((a, b) => compare(a.platform, b.platform)),
    objects: read
      .flatMap(({ objects }) => objects)
      .sort((a, b) => compare(`${a.platform} ${a.role} ${a.digest}`, `${b.platform} ${b.role} ${b.digest}`)),
  };
}

interface RevisionState {
  status: string;
  latest_revision: number;
  revision_id: string;
  manifest_json: string;
  published: number;
  content_digest: string | null;
}

const PUBLISHED = "EXISTS (SELECT 1 FROM apps WHERE published_revision_id = r.id AND status = 'published')";

const selectRevision = (env: Cloudflare.Env, { submission_id, revision }: Registration) =>
  env.DB.prepare(
    `SELECT s.status, s.latest_revision, r.id AS revision_id, r.manifest_json, ${PUBLISHED} AS published, a.content_digest
     FROM submissions AS s
     JOIN submission_revisions AS r ON r.submission_id = s.id
     LEFT JOIN release_artifacts AS a ON a.submission_revision_id = r.id
     WHERE s.id = ? AND r.revision_number = ?`,
  ).bind(submission_id, revision);

/** Why the revision takes no artifacts, if so. */
function refuseRevision(state: RevisionState, { revision }: Registration): Response | undefined {
  if (state.latest_revision !== revision) {
    return errorResponse(409, "stale_revision", `the latest revision is ${String(state.latest_revision)}`);
  }
  if (state.status === "pending" || state.published) return undefined;
  return errorResponse(409, "submission_closed", "the revision is neither pending nor published");
}

/** What doesn't belong to the image that the revision's manifest pins. */
function mismatches(manifestJson: string, { platforms, source_index_digest: index }: Registration): ProblemErrorInit[] {
  const { container } = JSON.parse(manifestJson) as { container?: { image?: string; platforms?: string[] } };
  const pinned = container?.image?.split("@")[1];
  const errors: ProblemErrorInit[] = [];
  platforms.forEach(({ platform }) => {
    if (!container?.platforms?.includes(platform)) {
      errors.push({ location: "body.platforms", message: `${JSON.stringify(platform)} is not a platform of the revision` });
    }
  });
  if (index !== null) {
    if (index !== pinned) {
      errors.push({ location: "body.source_index_digest", message: "is not the digest that the revision's image is pinned to" });
    }
  } else if (platforms.length !== 1 || platforms[0]?.platform_manifest_digest !== pinned) {
    errors.push({
      location: "body.platforms",
      message: "without source_index_digest, must be only the manifest that the revision's image is pinned to",
    });
  }
  return errors;
}

/**
 * Supersedes the releases that can't be published any more: those of closed submissions and of
 * replaced revisions, so that their objects are collected. Goes in the transaction that closes
 * or edits the submission, after that change. `scope` is a condition for the submissions `s`.
 */
export const supersedeUnpublished = (env: Cloudflare.Env, now: string, scope: string, values: unknown[]) =>
  env.DB.prepare(
    `UPDATE release_artifacts SET status = 'superseded', superseded_at = ?
     WHERE status = 'active' AND submission_revision_id IN (
       SELECT r.id FROM submissions AS s JOIN submission_revisions AS r ON r.submission_id = s.id
       WHERE ${scope} AND (s.status IN ('rejected', 'withdrawn') OR r.revision_number < s.latest_revision)
         AND NOT EXISTS (SELECT 1 FROM apps WHERE published_revision_id = r.id))`,
  ).bind(now, ...values);

async function register(request: Request, env: Cloudflare.Env, admin: User | undefined): Promise<Response> {
  const input = await readRegistration(request);
  if (input instanceof Response) return input;
  const contentDigest = await sha256Hex(JSON.stringify(input));
  const state = await selectRevision(env, input).first<RevisionState>();
  if (!state) return notFound();
  // A retry gets the same answer, also after the revision was closed.
  if (state.content_digest === null) {
    const refusal = refuseRevision(state, input);
    if (refusal) return refusal;
    const errors = mismatches(state.manifest_json, input);
    if (errors.length > 0) {
      return errorResponse(422, "artifact_mismatch", "the artifacts are not those of the revision", { errors });
    }
  }

  const id = `rel_${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  // Checked again, because the submission can have changed since it was read.
  const allowed = `FROM submissions AS s
    JOIN submission_revisions AS r ON r.submission_id = s.id AND r.revision_number = s.latest_revision
    WHERE r.id = ? AND (s.status = 'pending' OR ${PUBLISHED})
      AND NOT EXISTS (SELECT 1 FROM release_artifacts WHERE submission_revision_id = r.id)`;
  // The later ones only if the release was stored just now.
  const stored = "EXISTS (SELECT 1 FROM release_artifacts WHERE release_id = ?1)";
  const changes = [
    env.DB.prepare(
      `INSERT INTO release_artifacts (release_id, submission_revision_id, artifact_base_url, source_index_digest,
         content_digest, created_at)
       SELECT ?, r.id, ?, ?, ?, ? ${allowed}`,
    ).bind(id, input.artifact_base_url, input.source_index_digest, contentDigest, now, state.revision_id),
    env.DB.prepare(
      `INSERT INTO release_artifact_platforms (release_id, platform, platform_manifest_digest, manifest_media_type,
         manifest_size_bytes, config_digest, config_size_bytes, total_size_bytes)
       SELECT ?1, value ->> 'platform', value ->> 'platform_manifest_digest', value ->> 'manifest_media_type',
         value ->> 'manifest_size_bytes', value ->> 'config_digest', value ->> 'config_size_bytes',
         value ->> 'total_size_bytes'
       FROM json_each(?2) WHERE ${stored}`,
    ).bind(id, JSON.stringify(input.platforms)),
    env.DB.prepare(
      `INSERT INTO release_artifact_objects (release_id, platform, digest, role, media_type, size_bytes)
       SELECT ?1, value ->> 'platform', value ->> 'digest', value ->> 'role', value ->> 'media_type',
         value ->> 'size_bytes'
       FROM json_each(?2) WHERE ${stored}`,
    ).bind(id, JSON.stringify(input.objects)),
    env.DB.prepare(
      `UPDATE catalog_meta SET version = version + 1, updated_at = ?2 WHERE id = 1 AND ${stored}
         AND EXISTS (SELECT 1 FROM apps WHERE published_revision_id = ?3 AND status = 'published')`,
    ).bind(id, now, state.revision_id),
  ];
  const nothing = env.DB.prepare("SELECT 1");
  if (admin) {
    await audited(
      env, admin, now,
      {
        action: "register_release_artifacts",
        targetType: "submission",
        targetId: input.submission_id,
        details: { revision: input.revision, release_id: id, artifact_base_url: input.artifact_base_url },
        when: allowed,
        values: [state.revision_id],
      },
      () => changes,
      nothing,
    );
  } else {
    await env.DB.batch(changes);
  }

  const [current, rows] = await env.DB.batch([
    selectRevision(env, input),
    env.DB.prepare(selectBindings("b.submission_revision_id = ?")).bind(state.revision_id),
  ]);
  const after = current?.results[0] as RevisionState | undefined;
  const binding = releaseBindings((rows?.results ?? []) as BindingRow[]).get(state.revision_id);
  if (!after) return notFound();
  if (!binding) return refuseRevision(after, input) ?? errorResponse(409, "submission_closed", "the submission changed");
  if (after.content_digest !== contentDigest) {
    return errorResponse(409, "conflicting_release", "the revision already has other artifacts");
  }
  const message = toJson(ReleaseArtifactBindingSchema, binding, WRITE_OPTIONS);
  return new Response(JSON.stringify({ release_artifacts: message }), {
    status: binding.releaseId === id ? 201 : 200,
    headers: { "Content-Type": JSON_TYPE },
  });
}

/**
 * Answers RELEASE_ARTIFACTS_PATH, or returns undefined for any other. The caller is a
 * service with a token of ARTIFACT_PUBLISH_TOKENS, or an admin in the browser.
 */
export async function releaseArtifactsApi(request: Request, env: Cloudflare.Env): Promise<Response | undefined> {
  const { origin, pathname } = new URL(request.url);
  if (pathname !== RELEASE_ARTIFACTS_PATH) return undefined;
  if (request.method !== "POST") return methodNotAllowed("POST");
  let admin: User | undefined;
  if (request.headers.has("Authorization")) {
    const refused = await refuseBearer(request, env.ARTIFACT_PUBLISH_TOKENS, "the token may not register artifacts");
    if (refused) return refused;
  } else {
    const user = await requireAdmin(request, env);
    if (user instanceof Response) return user;
    if (request.headers.get("Origin") !== origin) {
      return errorResponse(403, "origin_mismatch", "the Origin header is missing or from another site");
    }
    admin = user;
  }
  return noStore(await register(request, env, admin));
}

// The catalog

export interface BindingRow extends Platform {
  submission_revision_id: string;
  release_id: string;
  artifact_base_url: string;
  source_index_digest: string | null;
}

/** One row for each platform of the releases `b` that a condition finds. */
export const selectBindings = (condition: string) =>
  `SELECT b.submission_revision_id, b.release_id, b.artifact_base_url, b.source_index_digest, p.platform,
     p.platform_manifest_digest, p.manifest_media_type, p.manifest_size_bytes, p.config_digest,
     p.config_size_bytes, p.total_size_bytes
   FROM release_artifacts AS b JOIN release_artifact_platforms AS p ON p.release_id = b.release_id
   WHERE ${condition} ORDER BY b.release_id, p.platform`;

/** The bindings by the ID of their revision. */
export function releaseBindings(rows: readonly BindingRow[]): Map<string, ReleaseArtifactBinding> {
  const bindings = new Map<string, ReleaseArtifactBinding>();
  for (const row of rows) {
    const binding = bindings.get(row.submission_revision_id) ?? create(ReleaseArtifactBindingSchema, {
      releaseId: row.release_id,
      artifactBaseUrl: row.artifact_base_url,
      sourceIndexDigest: row.source_index_digest ?? undefined,
    });
    bindings.set(row.submission_revision_id, binding);
    binding.platforms.push(create(ReleaseArtifactPlatformSchema, {
      platform: row.platform,
      platformManifestDigest: row.platform_manifest_digest,
      manifestMediaType: row.manifest_media_type,
      manifestSizeBytes: BigInt(row.manifest_size_bytes),
      configDigest: row.config_digest,
      configSizeBytes: BigInt(row.config_size_bytes),
      totalSizeBytes: BigInt(row.total_size_bytes),
    }));
  }
  return bindings;
}

// Delisting

const DELETE_MAX = 1000;
const PURGE_MAX = 30;

function chunks<T>(items: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
}

/** Removes files from the edge cache, which would keep them for as long as they are "immutable". */
async function purge(env: Cloudflare.Env, urls: string[]): Promise<void> {
  const { ARTIFACT_PURGE_ZONE_ID: zone, ARTIFACT_PURGE_API_TOKEN: token } = env;
  if (!zone || !token) return;
  for (const files of chunks(urls, PURGE_MAX)) {
    const response = await fetch(`https://api.cloudflare.com/client/v4/zones/${zone}/purge_cache`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ files }),
    });
    if (!response.ok) throw new Error(`the purge of the edge cache was answered with ${String(response.status)}`);
  }
}

interface DelistedManifest {
  release_id: string;
  artifact_base_url: string;
  digest: string;
  published: number;
  pending: number;
}

/**
 * Deletes the manifests of delisted releases that no published release has. Blobs stay.
 * A manifest that a pending submission has stays too, or its approval would publish a
 * release that can't be installed. Such a release is looked at again by the cron
 * trigger, as is one where something failed.
 */
export async function deleteDelistedManifests(env: Cloudflare.Env, appId?: string): Promise<void> {
  const bucket = env.ARTIFACTS_BUCKET;
  if (!bucket) return;
  const used = (condition: string) => `EXISTS (
    SELECT 1 FROM release_artifact_objects AS u
    JOIN release_artifacts AS b ON b.release_id = u.release_id
    JOIN submission_revisions AS r ON r.id = b.submission_revision_id
    JOIN submissions AS s ON s.id = r.submission_id
    WHERE u.digest = o.digest AND u.role = 'manifest' AND b.status = 'active' AND ${condition})`;
  const { results } = await env.DB.prepare(
    `SELECT d.release_id, d.artifact_base_url, o.digest, ${used(PUBLISHED)} AS published,
       ${used("s.status = 'pending' AND r.revision_number = s.latest_revision")} AS pending
     FROM release_artifacts AS d
     JOIN release_artifact_objects AS o ON o.release_id = d.release_id AND o.role = 'manifest'
     JOIN submission_revisions AS dr ON dr.id = d.submission_revision_id
     JOIN submissions AS ds ON ds.id = dr.submission_id
     WHERE d.status = 'delisted' AND d.cleaned_at IS NULL AND (?1 IS NULL OR ds.app_id = ?1)`,
  )
    .bind(appId ?? null)
    .all<DelistedManifest>();
  if (results.length === 0) return;

  const unused = results.filter((row) => !row.published && !row.pending);
  for (const keys of chunks([...new Set(unused.map(({ digest }) => artifactKey("manifest", digest)))], DELETE_MAX)) {
    await bucket.delete(keys);
  }
  await purge(env, [
    ...new Set(unused.map((row) => `${row.artifact_base_url}/${artifactPath("manifest", row.digest)}`)),
  ]);
  const waiting = new Set(results.filter((row) => !row.published && row.pending).map((row) => row.release_id));
  const cleaned = [...new Set(results.map((row) => row.release_id))].filter((id) => !waiting.has(id));
  await env.DB.prepare(
    "UPDATE release_artifacts SET cleaned_at = ? WHERE release_id IN (SELECT value FROM json_each(?))",
  )
    .bind(new Date().toISOString(), JSON.stringify(cleaned))
    .run();
}

// Garbage collection

/** How long the objects of a superseded or delisted release stay. The trigger in migration 0008 has it too. */
const RETENTION = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')";
/** Objects for each run, which is one request to the bucket. */
const COLLECT_MAX = 500;

/**
 * Whether the object `o` of the release `b` is no longer needed by it. Never NULL, because
 * its negation decides what stays. The manifest of a delisted release is left to
 * deleteDelistedManifests until that is done, which also purges it from the edge cache.
 */
const expired = (b: string, o: string) =>
  `(${b}.status IN ('superseded', 'delisted')
    AND coalesce(${b}.delisted_at, ${b}.superseded_at, '9999') < ${RETENTION}
    AND (${o}.role <> 'manifest' OR ${b}.status <> 'delisted' OR ${b}.cleaned_at IS NOT NULL))`;

/**
 * Deletes objects that only expired releases have, and the rows that link them to those.
 * An object that any other release has stays, and so do its rows. At most `max` objects:
 * the cron trigger does the rest in its next runs.
 */
export async function deleteExpiredObjects(env: Cloudflare.Env, max = COLLECT_MAX): Promise<void> {
  const bucket = env.ARTIFACTS_BUCKET;
  if (!bucket) return;
  // A config and a layer with the same digest are the same stored object. A manifest isn't.
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT o.digest, o.role = 'manifest' AS manifest
     FROM release_artifacts AS b JOIN release_artifact_objects AS o ON o.release_id = b.release_id
     WHERE ${expired("b", "o")} AND NOT EXISTS (
       SELECT 1 FROM release_artifact_objects AS u JOIN release_artifacts AS k ON k.release_id = u.release_id
       WHERE u.digest = o.digest AND (u.role = 'manifest') = (o.role = 'manifest') AND NOT ${expired("k", "u")})
     LIMIT ?`,
  )
    .bind(max)
    .all<{ digest: string; manifest: number }>();
  if (results.length === 0) return;
  // First the objects: without their rows, a failure here could never be made up for.
  await bucket.delete(results.map(({ digest, manifest }) => artifactKey(manifest ? "manifest" : "layer", digest)));
  await env.DB.prepare(
    `DELETE FROM release_artifact_objects WHERE rowid IN (
       SELECT o.rowid FROM json_each(?) AS j
       JOIN release_artifact_objects AS o
         ON o.digest = j.value ->> 'digest' AND (o.role = 'manifest') = (j.value ->> 'manifest')
       JOIN release_artifacts AS b ON b.release_id = o.release_id
       WHERE ${expired("b", "o")})`,
  )
    .bind(JSON.stringify(results))
    .run();
}
