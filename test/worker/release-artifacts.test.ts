// SPDX-License-Identifier: Apache-2.0
import { createScheduledController } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { fromJson, type JsonObject, type JsonValue } from "@bufbuild/protobuf";
import { CatalogAppSchema } from "@workfort/proto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { canonicalEntry, entryDigest } from "../../src/worker/entry-digest";
import { artifactKey, artifactPath, PLATFORM_SIZE_MAX } from "../../src/worker/artifact-objects";
import worker from "../../src/worker/index";
import { deleteExpiredObjects, RELEASE_ARTIFACTS_PATH } from "../../src/worker/release-artifacts";
import { sha256Hex } from "../../src/worker/wire";
import { exampleManifest } from "../fixtures/example-app";
import { send, signIn, type SendOptions } from "./client";
import { addScan } from "./scans";
import { publicAnswers, publicDigests } from "./public";

const BASE = "https://artifacts.example.org/v1";
const TOKEN = "publish-token";
const ROOT = 100;
const bindings: Partial<Cloudflare.Env> = {
  ADMIN_GITHUB_IDS: String(ROOT),
  ARTIFACT_PUBLISH_TOKENS: `other, ${TOKEN}`,
};
const MANIFEST_TYPE = "application/vnd.oci.image.manifest.v1+json";
const CONFIG_TYPE = "application/vnd.oci.image.config.v1+json";
const LAYER_TYPE = "application/vnd.oci.image.layer.v1.tar+gzip";
const hex = (char: string) => `sha256:${char.repeat(64)}`;

const bucket = () => {
  if (!env.ARTIFACTS_BUCKET) throw new Error("there is no bucket");
  return env.ARTIFACTS_BUCKET;
};

let root: string;
let publisher: string;
let requests: { mock: { calls: Parameters<typeof fetch>[] } };

beforeEach(async () => {
  requests = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no request may leave Armory"));
  root = await signIn(ROOT, "root");
  publisher = await signIn(1, "alice");
});
afterEach(() => {
  vi.restoreAllMocks();
});

interface Layer { digest: string; media_type: string; size_bytes: number }
interface Platform {
  platform: string;
  platform_manifest_digest: string;
  manifest_media_type: string;
  manifest_size_bytes: number;
  config_digest: string;
  config_media_type: string;
  config_size_bytes: number;
  total_size_bytes: number;
  layers: Layer[];
}
interface Image { index?: string; platforms: Platform[] }

/** Stores an object in the real local bucket. */
async function put(role: "manifest" | "config" | "layer", text: string) {
  const digest = `sha256:${await sha256Hex(text)}`;
  await bucket().put(artifactKey(role, digest), text);
  return { digest, size: new TextEncoder().encode(text).length };
}

/** An image for one platform, with a layer of its own and one that all of them share. */
async function storePlatform(name: string, platform = "linux/amd64"): Promise<Platform> {
  const config = await put("config", JSON.stringify({ name, platform }));
  const layers = [await put("layer", "shared layer"), await put("layer", `layer of ${name} ${platform}`)]
    .map(({ digest, size }) => ({ digest, media_type: LAYER_TYPE, size_bytes: size }));
  const manifest = await put("manifest", JSON.stringify({
    schemaVersion: 2,
    mediaType: MANIFEST_TYPE,
    config: { digest: config.digest, mediaType: CONFIG_TYPE, size: config.size },
    layers: layers.map(({ digest, media_type, size_bytes }) => ({ digest, mediaType: media_type, size: size_bytes })),
  }));
  return {
    platform,
    platform_manifest_digest: manifest.digest,
    manifest_media_type: MANIFEST_TYPE,
    manifest_size_bytes: manifest.size,
    config_digest: config.digest,
    config_media_type: CONFIG_TYPE,
    config_size_bytes: config.size,
    total_size_bytes: manifest.size + config.size + layers.reduce((sum, layer) => sum + layer.size_bytes, 0),
    layers,
  };
}

/** An image for both platforms, sent in the wrong order. */
const storeImage = async (name: string): Promise<Image> => ({
  index: `sha256:${await sha256Hex(`index of ${name}`)}`,
  platforms: [await storePlatform(name, "linux/arm64"), await storePlatform(name)],
});

async function jsonOf<T>(response: Promise<Response>, status: number): Promise<T> {
  const answer = await response;
  const text = await answer.text();
  expect(answer.status, text).toBe(status);
  return (text ? JSON.parse(text) : undefined) as T;
}

interface Problem { code: string; errors?: { location: string; message: string }[] }
async function refused(response: Promise<Response>, status: number, code: string) {
  const problem = await jsonOf<Problem>(response, status);
  expect(problem.code, JSON.stringify(problem)).toBe(code);
  return problem;
}

const appOf = (name: string, { index, platforms }: Image, version = "0.1.0") => {
  const app = exampleManifest(name);
  app.version = version;
  app.container.image = `ghcr.io/example-org/${name}:${version}@${index ?? platforms[0]?.platform_manifest_digest ?? ""}`;
  return app;
};

async function submit(name: string, image: Image, version?: string) {
  const answer = send("/api/v1/submissions", { method: "POST", token: publisher, json: { app: appOf(name, image, version) } });
  return (await jsonOf<{ submission: { id: string } }>(answer, 201)).submission.id;
}
const admin = (path: string, json: unknown, more: Partial<Cloudflare.Env> = {}) =>
  send(`/api/v1/admin/${path}`, { method: "POST", token: root, json, bindings: { ...bindings, ...more } });
const approve = async (id: string) => {
  await addScan(id);
  return jsonOf(admin(`submissions/${id}/approve`, { revision: 1 }), 200);
};
const reject = (id: string) => jsonOf(admin(`submissions/${id}/reject`, { revision: 1, reason: "no" }), 200);
const delist = (name: string, more?: Partial<Cloudflare.Env>) =>
  jsonOf(admin(`apps/${name}/delist`, { reason: "unsafe" }, more), 204);

const bodyOf = (id: string, { index, platforms }: Image) => ({
  submission_id: id,
  revision: 1,
  artifact_base_url: BASE,
  ...(index !== undefined && { source_index_digest: index }),
  platforms,
});
const post = (json: unknown, options: SendOptions = {}) =>
  send(RELEASE_ARTIFACTS_PATH, {
    method: "POST", origin: null, json, headers: { Authorization: `Bearer ${TOKEN}` }, bindings, ...options,
  });

interface Binding {
  release_id: string;
  artifact_base_url: string;
  source_index_digest?: string;
  platforms: Record<string, string>[];
}
const register = async (id: string, image: Image, status = 201) =>
  (await jsonOf<{ release_artifacts: Binding }>(post(bodyOf(id, image)), status)).release_artifacts;

async function publish(name: string, image: Image, version?: string) {
  const id = await submit(name, image, version);
  const binding = await register(id, image);
  await approve(id);
  return { id, binding };
}

interface App { id: string; entry_digest: string; release_artifacts?: Binding }
const catalog = async () => {
  await caches.default.delete("https://armory.test/catalog.json");
  const { waitOnExecutionContext, createExecutionContext } = await import("cloudflare:test");
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request<unknown, IncomingRequestCfProperties>("https://armory.test/catalog.json"), env, ctx,
  );
  await waitOnExecutionContext(ctx);
  return (await response.json<{ apps: App[] }>()).apps;
};
/** The app's binding in each public answer. */
async function published(name: string) {
  const [all, list, detail] = (await publicAnswers(name)) as unknown as
    [{ apps: App[] }, { items: { app: App }[] }, { app: { app: App } }];
  return [all.apps, list.items.map(({ app }) => app), [detail.app.app]]
    .map((apps) => apps.find(({ id }) => id === name)?.release_artifacts);
}
const version = () => env.DB.prepare("SELECT version FROM catalog_meta").first<number>("version");
const stored = async (role: "manifest" | "layer", digest = "") =>
  (await bucket().head(artifactKey(role, digest))) !== null;
const releaseOf = (id: string) =>
  env.DB.prepare(
    `SELECT a.status, a.superseded_at, a.delisted_at, a.cleaned_at FROM release_artifacts AS a
     JOIN submission_revisions AS r ON r.id = a.submission_revision_id WHERE r.submission_id = ?`,
  ).bind(id).first<{ status: string; superseded_at: string | null; delisted_at: string | null; cleaned_at: string | null }>();

it("publisher_cannot_supply_release_artifacts_and_entry_digest_invariant", async () => {
  const image = await storeImage("slate");
  const id = await submit("slate", image);
  for (const value of [null, {}, "x", { release_id: "rel_1", artifact_base_url: BASE, platforms: [] }]) {
    for (const [method, path] of [["POST", "/api/v1/submissions"], ["PUT", `/api/v1/submissions/${id}`]] as const) {
      const answer = send(path, { method, token: publisher, json: { app: { ...appOf("slate", image), release_artifacts: value } } });
      const { errors } = await refused(answer, 422, "invalid_manifest");
      expect(errors?.map(({ location }) => location)).toEqual(["body.app.release_artifacts"]);
    }
  }
  const { results } = await env.DB.prepare("SELECT manifest_json FROM submission_revisions").all<{ manifest_json: string }>();
  expect(results).toHaveLength(1);
  expect(results[0]?.manifest_json).not.toContain("release_artifacts");

  await approve(id);
  const before = await publicDigests("slate");
  expect(await published("slate")).toEqual([undefined, undefined, undefined]);
  const binding = await register(id, image);
  expect(await published("slate")).toEqual([binding, binding, binding]);
  expect(await publicDigests("slate")).toEqual(before);

  // Also when others compute it again from what the catalog says.
  const [entry] = await catalog();
  const message = fromJson(CatalogAppSchema, entry as unknown as JsonValue);
  expect(message.releaseArtifacts?.releaseId).toBe(binding.release_id);
  const without = { ...message, releaseArtifacts: undefined };
  expect(canonicalEntry(message)).toBe(canonicalEntry(without));
  expect([await entryDigest(message), await entryDigest(without)]).toEqual([before[0], before[0]]);
});

it("artifact_digest_and_platform_mismatch_fails_closed", async () => {
  const image = await storeImage("slate");
  const id = await submit("slate", image);
  const good = bodyOf(id, image);
  const [first, second] = image.platforms as [Platform, Platform];
  const withFirst = (change: object) => ({ ...good, platforms: [{ ...first, ...change }, second] });
  const layer = first.layers[0] as Layer;
  const huge = PLATFORM_SIZE_MAX - first.manifest_size_bytes - first.config_size_bytes;

  const invalid: [string, unknown, string][] = [
    ...[
      "http://artifacts.example.org/v1", "https://Artifacts.example.org/v1", "https://artifacts.example.org/v1/",
      "https://artifacts.example.org/a%2Fb", "https://artifacts.example.org/.well-known", "https://artifacts.example.org/a/../b",
      "https://artifacts.example.org//v1", "https://user@artifacts.example.org/v1", "https://artifacts.example.org/v1?x=1",
      "https://artifacts.example.org/v1#x", "https://artifacts.example.org:99999/v1", `${BASE}\n`, "", null, undefined,
    ].map((url): [string, unknown, string] => [`base ${String(url)}`, { ...good, artifact_base_url: url }, "body.artifact_base_url"]),
    ["index is a platform's", { ...good, source_index_digest: first.platform_manifest_digest }, "body.source_index_digest"],
    ["index of no bytes", { ...good, source_index_digest: `sha256:${await sha256Hex("")}` }, "body.source_index_digest"],
    ["empty index", { ...good, source_index_digest: "" }, "body.source_index_digest"],
    ["null index", { ...good, source_index_digest: null }, "body.source_index_digest"],
    ...[hex("A"), hex("a").slice(0, -1), `${hex("a")}0`, "a".repeat(64), `${hex("a")}\n`].flatMap(
      (digest): [string, unknown, string][] => [
        [`manifest ${digest}`, withFirst({ platform_manifest_digest: digest }), "body.platforms[0].platform_manifest_digest"],
        [`config ${digest}`, withFirst({ config_digest: digest }), "body.platforms[0].config_digest"],
        [`layer ${digest}`, withFirst({ layers: [{ ...layer, digest }] }), "body.platforms[0].layers[0].digest"],
      ],
    ),
    ["wrong total", withFirst({ total_size_bytes: first.total_size_bytes + 1 }), "body.platforms[0].total_size_bytes"],
    [
      "over 1 GiB",
      withFirst({ layers: [{ ...layer, digest: hex("a"), size_bytes: huge + 1 }], total_size_bytes: PLATFORM_SIZE_MAX + 1 }),
      "body.platforms[0].total_size_bytes",
    ],
    ["size zero", withFirst({ manifest_size_bytes: 0 }), "body.platforms[0].manifest_size_bytes"],
    ["fraction", withFirst({ config_size_bytes: 1.5 }), "body.platforms[0].config_size_bytes"],
    ["two sizes", withFirst({ layers: [...first.layers, { ...layer, size_bytes: 1 }] }), "body.platforms[0].layers[2].size_bytes"],
    ["index type", withFirst({ manifest_media_type: "application/vnd.oci.image.index.v1+json" }), "body.platforms[0].manifest_media_type"],
    ["same platform twice", { ...good, platforms: [first, { ...second, platform: first.platform }] }, "body.platforms[1].platform"],
    ["same manifest twice", { ...good, platforms: [first, { ...first, platform: second.platform }] }, "body.platforms[1].platform_manifest_digest"],
    ["no platforms", { ...good, platforms: [] }, "body.platforms"],
    ["no layers", withFirst({ layers: [] }), "body.platforms[0].layers"],
    ["unknown key", { ...good, release_id: "rel_1" }, "body"],
    ["unknown platform key", withFirst({ url: "x" }), "body.platforms[0]"],
    ["unknown layer key", withFirst({ layers: [{ ...layer, urls: [] }, first.layers[1]] }), "body.platforms[0].layers[0]"],
    ["revision", { ...good, revision: "1" }, "body.revision"],
    ["not an object", [], "body"],
  ];
  for (const [name, body, location] of invalid) {
    const { errors } = await refused(post(body), 422, "invalid_request");
    expect(errors?.map((error) => error.location), name).toContain(location);
  }

  const mismatched: [string, unknown, string][] = [
    ["wrong platform", withFirst({ platform: "linux/riscv64" }), "body.platforms"],
    ["another index", { ...good, source_index_digest: hex("b") }, "body.source_index_digest"],
    ["no index", { ...good, source_index_digest: undefined }, "body.platforms"],
    ["no index, one platform", { ...good, source_index_digest: undefined, platforms: [first] }, "body.platforms"],
  ];
  for (const [name, body, location] of mismatched) {
    const { errors } = await refused(post(body), 422, "artifact_mismatch");
    expect(errors?.map((error) => error.location), name).toEqual([location]);
  }

  await refused(post({ ...good, submission_id: "sub_none" }), 404, "not_found");
  await refused(post({ ...good, revision: 2 }), 404, "not_found");
  expect(await env.DB.prepare("SELECT count(*) AS n FROM release_artifacts").first("n")).toBe(0);

  // Exactly 1 GiB is allowed.
  const limit = [{ ...layer, digest: hex("a"), size_bytes: huge }];
  await jsonOf(post(withFirst({ layers: limit, total_size_bytes: PLATFORM_SIZE_MAX })), 201);
});

it("artifact_delist_removes_catalog_entry_and_unshared_manifests_only", async () => {
  const shared = await storePlatform("shared");
  const [own, other] = [await storePlatform("slate", "linux/arm64"), await storePlatform("board", "linux/arm64")];
  const slate = await publish("slate", { index: hex("1"), platforms: [shared, own] });
  const board = await publish("board", { index: hex("2"), platforms: [shared, other] });
  expect((await catalog()).map((app) => app.id)).toEqual(["board", "slate"]);

  await delist("slate");
  expect((await catalog()).map((app) => app.id)).toEqual(["board"]);
  expect(await releaseOf(slate.id)).toMatchObject({
    status: "delisted", delisted_at: expect.any(String) as string, cleaned_at: expect.any(String) as string,
  });
  expect(await releaseOf(board.id)).toMatchObject({ status: "active", delisted_at: null });
  expect(await stored("manifest", own.platform_manifest_digest)).toBe(false);
  expect(await stored("manifest", shared.platform_manifest_digest)).toBe(true);
  expect(await stored("manifest", other.platform_manifest_digest)).toBe(true);
  for (const { digest } of [...shared.layers, ...own.layers, ...other.layers]) expect(await stored("layer", digest)).toBe(true);
  expect(await published("board")).toEqual([board.binding, board.binding, board.binding]);

  // The last app that has a manifest takes it along.
  await delist("board");
  expect(await catalog()).toEqual([]);
  expect(await stored("manifest", shared.platform_manifest_digest)).toBe(false);
  expect(await stored("manifest", other.platform_manifest_digest)).toBe(false);
});

it("artifact_delivery_succeeds_with_publisher_registry_offline", async () => {
  await publish("slate", await storeImage("slate"));
  const [app] = await catalog();
  const binding = app?.release_artifacts;
  expect(binding?.platforms.map(({ platform }) => platform)).toEqual(["linux/amd64", "linux/arm64"]);

  /** What the bucket's public domain answers for a URL that an installer made. */
  const download = async (role: "manifest" | "config", digest: string, size: number) => {
    const url = `${binding?.artifact_base_url ?? ""}/${artifactPath(role, digest)}`;
    expect(url).toMatch(/^https:\/\/artifacts\.example\.org\/v1\/(manifests|blobs)\/sha256\/[0-9a-f]{64}$/);
    const object = await bucket().get(new URL(url).pathname.slice(1));
    if (!object) throw new Error(`${url} is missing`);
    const bytes = new Uint8Array(await object.arrayBuffer());
    expect([bytes.length, `sha256:${await sha256Hex(bytes)}`]).toEqual([size, digest]);
    return new TextDecoder().decode(bytes);
  };
  for (const platform of binding?.platforms ?? []) {
    const text = await download("manifest", platform.platform_manifest_digest ?? "", Number(platform.manifest_size_bytes));
    const manifest = JSON.parse(text) as {
      mediaType: string; config: { digest: string; size: number }; layers: { digest: string; size: number }[];
    };
    expect(manifest.mediaType).toBe(platform.manifest_media_type);
    expect([manifest.config.digest, String(manifest.config.size)]).toEqual([platform.config_digest, platform.config_size_bytes]);
    for (const { digest, size } of [manifest.config, ...manifest.layers]) await download("config", digest, size);
    const sizes = [manifest.config, ...manifest.layers].reduce((sum, { size }) => sum + size, Number(platform.manifest_size_bytes));
    expect(String(sizes)).toBe(platform.total_size_bytes);
  }
  // Neither Armory nor the download asked the registry, or anybody else.
  expect(requests.mock.calls).toEqual([]);
});

it("takes artifacts only from a publish token or an admin", async () => {
  const image = await storeImage("slate");
  const body = bodyOf(await submit("slate", image), image);
  await refused(post(body, { headers: {} }), 401, "unauthenticated");
  await refused(post(body, { headers: { Authorization: "Basic eDp5" } }), 401, "unauthenticated");
  await refused(post(body, { headers: { Authorization: "Bearer wrong" } }), 403, "forbidden");
  await refused(post(body, { bindings: { ARTIFACT_PUBLISH_TOKENS: undefined } }), 403, "forbidden");
  await refused(post(body, { bindings: { VERIFICATION_INGEST_TOKENS: TOKEN } }), 403, "forbidden");
  await refused(post(body, { headers: {}, token: publisher, origin: "https://armory.test" }), 403, "not_admin");
  // A wrong token isn't saved by a session.
  await refused(post(body, { headers: { Authorization: "Bearer wrong" }, token: root }), 403, "forbidden");
  await refused(post(body, { headers: {}, token: root }), 403, "origin_mismatch");
  await refused(post(body, { headers: {}, token: root, origin: "https://evil.test" }), 403, "origin_mismatch");
  await refused(send(RELEASE_ARTIFACTS_PATH), 405, "method_not_allowed");

  const session = { headers: {}, token: root, origin: "https://armory.test" };
  const { release_artifacts: binding } = await jsonOf<{ release_artifacts: Binding }>(post(body, session), 201);
  await jsonOf(post(body, session), 200);
  const { results } = await env.DB.prepare("SELECT action, target_id, details_json FROM audit_log").all<JsonObject>();
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({ action: "register_release_artifacts", target_id: body.submission_id });
  expect(results[0]?.details_json).toContain(binding.release_id);
});

it("registers a single manifest without an index, and sizes as strings", async () => {
  const platform = await storePlatform("slate");
  const image = { platforms: [platform] };
  const id = await submit("slate", image);
  const strings = { ...platform, manifest_size_bytes: String(platform.manifest_size_bytes), total_size_bytes: String(platform.total_size_bytes) };
  const { release_artifacts: binding } = await jsonOf<{ release_artifacts: Binding }>(
    post({ ...bodyOf(id, image), platforms: [strings] }), 201,
  );
  expect(binding).not.toHaveProperty("source_index_digest");
  expect(await register(id, image, 200)).toEqual(binding);
});

it("never changes a binding, and changes the catalog only for a published revision", async () => {
  const image = await storeImage("slate");
  const id = await submit("slate", image);
  const start = await version();
  const binding = await register(id, image);
  expect(await version()).toBe(start);
  const own = await jsonOf<{ submission: { app: object } }>(send(`/api/v1/submissions/${id}`, { token: publisher }), 200);
  expect(own.submission.app).not.toHaveProperty("release_artifacts");

  expect(await register(id, { ...image, platforms: [...image.platforms].reverse() }, 200)).toEqual(binding);
  await refused(post({ ...bodyOf(id, image), artifact_base_url: `${BASE}/other` }), 409, "conflicting_release");
  await refused(post(bodyOf(id, { ...image, platforms: image.platforms.slice(1) })), 409, "conflicting_release");
  for (const sql of [
    "UPDATE release_artifacts SET artifact_base_url = 'x'", "DELETE FROM release_artifacts",
    "UPDATE release_artifact_platforms SET platform = 'x'", "DELETE FROM release_artifact_platforms",
    "UPDATE release_artifact_objects SET digest = 'x'", "DELETE FROM release_artifact_objects",
  ]) await expect(env.DB.exec(sql), sql).rejects.toThrow(/immutable/);

  // Registered after the publication, an update gets its binding with a new version.
  await approve(id);
  const next = await storeImage("slate 2");
  const update = await submit("slate", next, "0.2.0");
  await approve(update);
  expect(await releaseOf(id)).toMatchObject({ status: "superseded", superseded_at: expect.any(String) as string });
  expect(await published("slate")).toEqual([undefined, undefined, undefined]);
  const before = (await version()) ?? 0;
  const second = await register(update, next);
  expect(await version()).toBe(before + 1);
  expect(await published("slate")).toEqual([second, second, second]);
  expect(second.release_id).not.toBe(binding.release_id);
  const seen = await jsonOf<{ review: { published_app: object } }>(
    send(`/api/v1/admin/submissions/${update}`, { token: root, bindings }), 200,
  );
  expect(seen.review.published_app).not.toHaveProperty("release_artifacts");

  // An older release goes with its app.
  await delist("slate");
  for (const { platform_manifest_digest: digest } of [...image.platforms, ...next.platforms]) {
    expect(await stored("manifest", digest)).toBe(false);
  }
  expect(await releaseOf(id)).toMatchObject({ status: "delisted" });
});

it("refuses a revision that is closed or not the latest", async () => {
  const image = await storeImage("slate");
  const id = await submit("slate", image);
  await jsonOf(send(`/api/v1/submissions/${id}`, { method: "PUT", token: publisher, json: { app: appOf("slate", image, "0.1.1") } }), 200);
  await refused(post(bodyOf(id, image)), 409, "stale_revision");
  await jsonOf(send(`/api/v1/submissions/${id}/withdraw`, { method: "POST", token: publisher }), 200);
  await refused(post({ ...bodyOf(id, image), revision: 2 }), 409, "submission_closed");
});

it("keeps the manifests of a pending submission until it is closed", async () => {
  const platform = await storePlatform("shared");
  const image = { platforms: [platform] };
  const slate = await publish("slate", image);
  const pending = await submit("board", image);
  await register(pending, image);
  await delist("slate");
  expect(await stored("manifest", platform.platform_manifest_digest)).toBe(true);
  expect(await releaseOf(slate.id)).toMatchObject({ status: "delisted", cleaned_at: null });

  await reject(pending);
  await worker.scheduled(createScheduledController(), env);
  expect(await stored("manifest", platform.platform_manifest_digest)).toBe(false);
  expect(await releaseOf(slate.id)).toMatchObject({ cleaned_at: expect.any(String) as string });
});

it("purges the edge cache, and tries again later if that fails", async () => {
  const platform = await storePlatform("slate");
  const { id } = await publish("slate", { platforms: [platform] });
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const purging = { ARTIFACT_PURGE_ZONE_ID: "zone", ARTIFACT_PURGE_API_TOKEN: "purge-token" };
  await delist("slate", purging);
  expect(log).toHaveBeenCalledOnce();
  expect(await catalog()).toEqual([]);
  expect(await releaseOf(id)).toMatchObject({ status: "delisted", cleaned_at: null });

  const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(() => Promise.resolve(Response.json({ success: true })));
  fetched.mockClear();
  await worker.scheduled(createScheduledController(), { ...env, ...purging });
  expect(fetched).toHaveBeenCalledOnce();
  const [url, init] = fetched.mock.calls[0] ?? [];
  expect(url).toBe("https://api.cloudflare.com/client/v4/zones/zone/purge_cache");
  expect(JSON.parse(init?.body as string)).toEqual({
    files: [`${BASE}/${artifactPath("manifest", platform.platform_manifest_digest)}`],
  });
  expect(await releaseOf(id)).toMatchObject({ cleaned_at: expect.any(String) as string });
});

const collect = () => worker.scheduled(createScheduledController(), env);
/** As if the release had been superseded or delisted that many days ago. */
const age = (id: string, days: number) =>
  env.DB.prepare(
    `UPDATE release_artifacts SET superseded_at = iif(superseded_at IS NULL, NULL, ?1),
       delisted_at = iif(delisted_at IS NULL, NULL, ?1)
     WHERE submission_revision_id = (SELECT id FROM submission_revisions WHERE submission_id = ?2)`,
  ).bind(new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString(), id).run();
const links = (id: string) =>
  env.DB.prepare(
    `SELECT count(*) AS n FROM release_artifact_objects AS o JOIN release_artifacts AS a ON a.release_id = o.release_id
     JOIN submission_revisions AS r ON r.id = a.submission_revision_id WHERE r.submission_id = ?`,
  ).bind(id).first<number>("n");
/** Which objects of an image are stored: manifest, config, shared layer, own layer. */
const kept = (platform: Platform) =>
  Promise.all([
    stored("manifest", platform.platform_manifest_digest),
    ...[platform.config_digest, ...platform.layers.map(({ digest }) => digest)].map((digest) => stored("layer", digest)),
  ]);

it("artifact_gc_retains_shared_layers_across_live_releases", async () => {
  const [first, second, board] = [await storePlatform("slate"), await storePlatform("slate 2"), await storePlatform("board")];
  const old = await publish("slate", { platforms: [first] });
  await publish("slate", { platforms: [second] }, "0.2.0");
  const other = await publish("board", { platforms: [board] });
  const all = [true, true, true, true];

  // Superseded, but within its 30 days.
  await age(old.id, 29);
  await collect();
  expect(await kept(first)).toEqual(all);
  expect(await links(old.id)).toBe(4);

  // Expired: only what no other release has goes. The link to the shared layer stays.
  await age(old.id, 31);
  await collect();
  expect(await kept(first)).toEqual([false, false, true, false]);
  expect(await links(old.id)).toBe(1);
  expect(await kept(second)).toEqual(all);
  expect(await kept(board)).toEqual(all);

  // A delisted release loses its manifest at once, and its blobs after 30 days.
  await delist("board");
  await age(other.id, 29);
  await collect();
  expect(await kept(board)).toEqual([false, true, true, true]);
  await age(other.id, 31);
  await collect();
  expect(await kept(board)).toEqual([false, false, true, false]);
  expect(await kept(second)).toEqual(all);

  // A release within its 30 days keeps the shared layer. After the last one, it goes too.
  await delist("slate");
  await age(old.id, 31);
  await collect();
  expect(await kept(second)).toEqual([false, true, true, true]);
  await env.DB.exec("UPDATE release_artifacts SET delisted_at = '2026-01-01T00:00:00.000Z'");
  await collect();
  expect(await kept(second)).toEqual([false, false, false, false]);
  expect((await bucket().list()).objects).toEqual([]);
  expect(await env.DB.prepare("SELECT count(*) AS n FROM release_artifact_objects").first("n")).toBe(0);
});

it("rejected_submission_artifacts_are_superseded_and_collected", async () => {
  const [platform, sibling, live] = [await storePlatform("slate"), await storePlatform("slate 2"), await storePlatform("slate 3")];
  const id = await submit("slate", { platforms: [platform] });
  await register(id, { platforms: [platform] });
  // A refused rejection changes nothing.
  await refused(admin(`submissions/${id}/reject`, { revision: 2, reason: "no" }), 409, "stale_revision");
  expect(await releaseOf(id)).toMatchObject({ status: "active", superseded_at: null });
  await reject(id);
  expect(await releaseOf(id)).toMatchObject({ status: "superseded", superseded_at: expect.any(String) as string });
  await age(id, 29);
  await collect();
  expect(await kept(platform)).toEqual([true, true, true, true]);
  await age(id, 31);
  await collect();
  expect(await kept(platform)).toEqual([false, false, false, false]);
  expect(await links(id)).toBe(0);

  // Also when it is rejected because another submission for the app is approved.
  await bucket().put(artifactKey("layer", live.layers[0]?.digest ?? ""), "shared layer");
  const other = await submit("slate", { platforms: [sibling] });
  await register(other, { platforms: [sibling] });
  const approved = await jsonOf<{ submission: { id: string } }>(send("/api/v1/submissions", {
    method: "POST", token: await signIn(2, "bob"), json: { app: appOf("slate", { platforms: [live] }) },
  }), 201);
  await register(approved.submission.id, { platforms: [live] });
  await approve(approved.submission.id);
  expect(await releaseOf(other)).toMatchObject({ status: "superseded" });
  expect(await releaseOf(approved.submission.id)).toMatchObject({ status: "active", superseded_at: null });
  await age(other, 31);
  await collect();
  expect(await kept(sibling)).toEqual([false, false, true, false]);
  expect(await kept(live)).toEqual([true, true, true, true]);
});

it("transferred_app_supersedes_the_artifacts_of_its_rejected_submission", async () => {
  const [live, platform] = [await storePlatform("slate"), await storePlatform("slate 2")];
  const { id: publishedId } = await publish("slate", { platforms: [live] });
  const id = await submit("slate", { platforms: [platform] }, "0.2.0");
  await register(id, { platforms: [platform] });
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ id: 2, login: "bob", type: "User" }));
  await jsonOf(admin("apps/slate/transfer-owner", { github_user_id: "2", github_login: "bob" }), 204);
  expect(await releaseOf(id)).toMatchObject({ status: "superseded", superseded_at: expect.any(String) as string });
  expect(await releaseOf(publishedId)).toMatchObject({ status: "active", superseded_at: null });
});

it("withdrawn_submission_artifacts_are_superseded_and_collected_except_published_blobs", async () => {
  const [live, platform] = [await storePlatform("board"), await storePlatform("slate")];
  const board = await publish("board", { platforms: [live] });
  const id = await submit("slate", { platforms: [platform] });
  await register(id, { platforms: [platform] });
  const withdraw = (token: string) => send(`/api/v1/submissions/${id}/withdraw`, { method: "POST", token });
  await jsonOf(withdraw(await signIn(2, "bob")), 404);
  expect(await releaseOf(id)).toMatchObject({ status: "active", superseded_at: null });
  await jsonOf(withdraw(publisher), 200);
  expect(await releaseOf(id)).toMatchObject({ status: "superseded", superseded_at: expect.any(String) as string });
  await age(id, 29);
  await collect();
  expect(await kept(platform)).toEqual([true, true, true, true]);
  await age(id, 31);
  await collect();
  expect(await kept(platform)).toEqual([false, false, true, false]);
  expect(await kept(live)).toEqual([true, true, true, true]);
  expect(await releaseOf(board.id)).toMatchObject({ status: "active", superseded_at: null });
});

it("replaced_pending_revision_artifacts_are_superseded_without_affecting_the_published_release", async () => {
  const [live, first, second] = [await storePlatform("slate"), await storePlatform("slate 2"), await storePlatform("slate 3")];
  const { id: publishedId, binding } = await publish("slate", { platforms: [live] });
  const id = await submit("slate", { platforms: [first] }, "0.2.0");
  const replaced = await register(id, { platforms: [first] });
  const edit = (expected: number) => send(`/api/v1/submissions/${id}`, {
    method: "PUT", token: publisher, json: { app: appOf("slate", { platforms: [second] }, "0.2.1"), expected_revision: expected },
  });
  const states = async () => (await env.DB.prepare(
    `SELECT a.release_id, a.status, a.superseded_at IS NOT NULL AS dated FROM release_artifacts AS a
     JOIN submission_revisions AS r ON r.id = a.submission_revision_id WHERE r.submission_id = ? ORDER BY r.revision_number`,
  ).bind(id).all()).results;
  await refused(edit(2), 409, "stale_revision");
  expect(await states()).toEqual([{ release_id: replaced.release_id, status: "active", dated: 0 }]);

  await jsonOf(edit(1), 200);
  const next = await jsonOf<{ release_artifacts: Binding }>(
    post({ ...bodyOf(id, { platforms: [second] }), revision: 2 }), 201,
  );
  expect(await states()).toEqual([
    { release_id: replaced.release_id, status: "superseded", dated: 1 },
    { release_id: next.release_artifacts.release_id, status: "active", dated: 0 },
  ]);
  expect(await releaseOf(publishedId)).toMatchObject({ status: "active", superseded_at: null });
  expect(await published("slate")).toEqual([binding, binding, binding]);

  await env.DB.prepare("UPDATE release_artifacts SET superseded_at = '2026-01-01T00:00:00.000Z' WHERE release_id = ?")
    .bind(replaced.release_id).run();
  await collect();
  expect(await kept(first)).toEqual([false, false, true, false]);
  expect(await kept(second)).toEqual([true, true, true, true]);
  expect(await kept(live)).toEqual([true, true, true, true]);
});

it("deletes a limited number of expired objects at a time", async () => {
  const { id } = await publish("slate", await storeImage("slate"));
  await publish("slate", { platforms: [await storePlatform("slate 2")] }, "0.2.0");
  await age(id, 31);
  // Two platforms with a manifest, a config and a layer of their own, and the shared layer twice.
  expect(await links(id)).toBe(8);
  await deleteExpiredObjects(env, 4);
  expect(await links(id)).toBe(4);
  await deleteExpiredObjects(env, 4);
  expect(await links(id)).toBe(2);
  await deleteExpiredObjects(env, 4);
  expect(await links(id)).toBe(2);
});

it("keeps the rows of expired objects while the bucket fails or is missing", async () => {
  const first = await storePlatform("slate");
  const { id } = await publish("slate", { platforms: [first] });
  await publish("slate", { platforms: [await storePlatform("slate 2")] }, "0.2.0");
  await age(id, 31);
  await deleteExpiredObjects({ ...env, ARTIFACTS_BUCKET: undefined });
  const failing = { delete: () => Promise.reject(new Error("R2 is down")) } as unknown as R2Bucket;
  await expect(deleteExpiredObjects({ ...env, ARTIFACTS_BUCKET: failing })).rejects.toThrow("R2 is down");
  expect(await links(id)).toBe(4);
  await collect();
  expect(await kept(first)).toEqual([false, false, true, false]);
});
