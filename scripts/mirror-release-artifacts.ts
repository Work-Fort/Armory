// SPDX-License-Identifier: Apache-2.0
// Copies the image of a release to the public artifact storage (R2) and registers it at
// Armory. Meant for a short-lived job with enough disk for the image, never for the
// Worker: see "Release artifacts" in README.md. It imports no packages, so Node runs it as is.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { openAsBlob } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  artifactKey, LAYERS_MAX, MANIFEST_TYPES, PLATFORM_SIZE_MAX, type Role,
} from "../src/worker/artifact-objects.ts";

const INDEX_TYPES: readonly string[] = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
];
const CONFIG_TYPES: readonly string[] = [
  "application/vnd.oci.image.config.v1+json",
  "application/vnd.docker.container.image.v1+json",
];
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const IMAGE = /^([a-z0-9][A-Za-z0-9.:_/-]*):[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}@(sha256:[0-9a-f]{64})$/;
const JSON_MAX = 4 * 1024 * 1024;
const CACHE_CONTROL = "public, immutable";
const REQUEST_MS = 60_000;
const TRANSFER_MS = 20 * 60_000;

export interface Options {
  /** `<repo>:<tag>@sha256:<hex>`, as in the app's manifest. */
  image: string;
  /** All of the app's platforms, such as linux/amd64. */
  platforms: string[];
  submissionId: string;
  revision: number;
  artifactBaseUrl: string;
  armoryUrl: string;
  armoryToken: string;
  r2: { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string };
  registry?: { username: string; password: string };
}

export interface Binding {
  submission_id: string;
  revision: number;
  artifact_base_url: string;
  source_index_digest?: string;
  platforms: {
    platform: string;
    platform_manifest_digest: string;
    manifest_media_type: string;
    manifest_size_bytes: number;
    config_digest: string;
    config_media_type: string;
    config_size_bytes: number;
    total_size_bytes: number;
    layers: { digest: string; media_type: string; size_bytes: number }[];
  }[];
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type Obj = Record<string, unknown>;

interface Descriptor {
  digest: string;
  mediaType: string;
  size: number;
}

/** A verified object. The bytes of a manifest are in memory, those of a blob in a file. */
interface Stored extends Descriptor {
  role: Role;
  body: Uint8Array<ArrayBuffer> | string;
}

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function parseObject(bytes: Uint8Array, what: string): Obj {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error(`${what} is not JSON`);
  }
  check(typeof value === "object" && value !== null && !Array.isArray(value), `${what} is not a JSON object`);
  return value as Obj;
}

function descriptor(value: unknown, what: string): Descriptor {
  const { digest, mediaType, size } = (value ?? {}) as Obj;
  check(typeof digest === "string" && DIGEST.test(digest), `${what} has no SHA-256 digest`);
  check(typeof mediaType === "string" && mediaType !== "", `${what} has no media type`);
  check(typeof size === "number" && Number.isSafeInteger(size) && size > 0, `${what} has no valid size`);
  return { digest, mediaType, size };
}

const chunksOf = (response: Response) => (response.body ?? []) as AsyncIterable<Uint8Array>;

/** An origin that gets a secret. Only this computer may do without TLS. */
function secureOrigin(value: string, what: string): string {
  check(URL.canParse(value), `${what} is not a URL`);
  const { protocol, hostname, origin, pathname } = new URL(value);
  const local = protocol === "http:" && ["localhost", "127.0.0.1"].includes(hostname);
  check((protocol === "https:" || local) && pathname === "/", `${what} must be an https origin`);
  return origin;
}

/** The variant that an architecture has if none is given. */
const DEFAULT_VARIANTS: Partial<Record<string, string>> = { amd64: "v1", arm: "v7", arm64: "v8" };
function platformName(value: unknown): string {
  const { os, architecture, variant } = (value ?? {}) as Obj;
  const arch = String(architecture);
  return [os, arch, variant === undefined || variant === "" ? DEFAULT_VARIANTS[arch] : variant]
    .filter((part) => part !== undefined).map(String).join("/");
}
function normalPlatform(platform: string): string {
  const [os, architecture, variant] = platform.split("/");
  return platformName({ os, architecture, variant });
}

// The registry

/** Reads one repository of an OCI registry, with a token if the registry asks for one. */
class Registry {
  readonly #fetch: Fetch;
  readonly #base: string;
  readonly #credentials: Options["registry"];
  #authorization: string | undefined;

  constructor(fetch: Fetch, repo: string, credentials: Options["registry"]) {
    this.#fetch = fetch;
    this.#credentials = credentials;
    const [first = "", ...rest] = repo.split("/");
    const named = rest.length > 0 && (/[.:]/.test(first) || first === "localhost");
    const host = named ? first : "docker.io";
    const path = named ? rest.join("/") : rest.length > 0 ? repo : `library/${repo}`;
    this.#base = `https://${host === "docker.io" ? "registry-1.docker.io" : host}/v2/${path}`;
  }

  async get(path: string, accept: string, timeout: number): Promise<Response> {
    const request = () => this.#fetch(`${this.#base}/${path}`, {
      headers: { Accept: accept, ...(this.#authorization !== undefined && { Authorization: this.#authorization }) },
      signal: AbortSignal.timeout(timeout),
    });
    let response = await request();
    if (response.status === 401) {
      await response.body?.cancel();
      this.#authorization = await this.#authorize(response.headers.get("WWW-Authenticate") ?? "");
      response = await request();
    }
    check(response.ok, `the registry answered ${path} with ${String(response.status)}`);
    return response;
  }

  async #authorize(challenge: string): Promise<string> {
    const { username, password } = this.#credentials ?? {};
    const basic = username === undefined ? undefined
      : `Basic ${Buffer.from(`${username}:${password ?? ""}`).toString("base64")}`;
    if (/^basic\b/i.test(challenge) && basic !== undefined) return basic;
    const fields = Object.fromEntries(
      Array.from(challenge.matchAll(/(\w+)="([^"]*)"/g), ([, key = "", value = ""]) => [key.toLowerCase(), value]),
    );
    const { realm = "", service, scope } = fields;
    check(/^bearer\b/i.test(challenge) && /^https:\/\//.test(realm) && URL.canParse(realm), "the registry refuses access");
    const url = new URL(realm);
    if (service !== undefined) url.searchParams.set("service", service);
    if (scope !== undefined) url.searchParams.set("scope", scope);
    const response = await this.#fetch(url.href, {
      headers: basic === undefined ? {} : { Authorization: basic },
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    check(response.ok, `the registry's token service answered with ${String(response.status)}`);
    const { token, access_token: other } = (await response.json()) as Obj;
    const value = token ?? other;
    check(typeof value === "string" && value !== "", "the registry's token service gave no token");
    return `Bearer ${value}`;
  }

  /** A manifest or an index, exactly as stored: its digest is that of these bytes. */
  async manifest(digest: string) {
    const response = await this.get(`manifests/${digest}`, [...MANIFEST_TYPES, ...INDEX_TYPES].join(", "), REQUEST_MS);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of chunksOf(response)) {
      size += chunk.length;
      check(size <= JSON_MAX, `the manifest ${digest} is too large`);
      chunks.push(chunk);
    }
    const bytes = Uint8Array.from(Buffer.concat(chunks));
    check(`sha256:${sha256(bytes)}` === digest, `the manifest ${digest} has another digest`);
    const json = parseObject(bytes, `the manifest ${digest}`);
    check(json.schemaVersion === 2, `the manifest ${digest} doesn't have schema version 2`);
    const type = json.mediaType ?? response.headers.get("Content-Type")?.split(";")[0]?.trim();
    return { bytes, json, mediaType: typeof type === "string" ? type : "" };
  }

  /** Writes a blob to a file while checking it. */
  async blob({ digest, size }: Descriptor, file: string): Promise<void> {
    const response = await this.get(`blobs/${digest}`, "*/*", TRANSFER_MS);
    const hash = createHash("sha256");
    const output = await open(file, "wx");
    let read = 0;
    try {
      for await (const chunk of chunksOf(response)) {
        read += chunk.length;
        check(read <= size, `the blob ${digest} is larger than its manifest says`);
        hash.update(chunk);
        await output.writeFile(chunk);
      }
    } finally {
      await output.close();
    }
    check(read === size, `the blob ${digest} is smaller than its manifest says`);
    check(`sha256:${hash.digest("hex")}` === digest, `the blob ${digest} has another digest`);
  }
}

// Verification

interface PlatformImage {
  platform: string;
  manifest: Stored;
  config: Descriptor;
  layers: Descriptor[];
  total: number;
}

function readManifest(platform: string, bytes: Uint8Array<ArrayBuffer>, json: Obj, target: Descriptor): PlatformImage {
  const { digest, mediaType } = target;
  check(MANIFEST_TYPES.includes(mediaType), `${platform} has a manifest of the type ${mediaType}`);
  check(bytes.length === target.size, `the manifest of ${platform} has another size than the index says`);
  const config = descriptor(json.config, `the config of ${platform}`);
  check(CONFIG_TYPES.includes(config.mediaType), `${platform} is not a container image`);
  const { layers: list } = json;
  check(
    Array.isArray(list) && list.length >= 1 && list.length <= LAYERS_MAX,
    `${platform} must have 1 to ${String(LAYERS_MAX)} layers`,
  );
  const layers = list.map((layer, i) => descriptor(layer, `layer ${String(i)} of ${platform}`));
  const sizes = new Map([[digest, bytes.length]]);
  for (const blob of [config, ...layers]) {
    check((sizes.get(blob.digest) ?? blob.size) === blob.size, `${platform} has two sizes for ${blob.digest}`);
    sizes.set(blob.digest, blob.size);
  }
  const total = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  check(total <= PLATFORM_SIZE_MAX, `${platform} is larger than 1 GiB`);
  return { platform, manifest: { ...target, role: "manifest", body: bytes }, config, layers, total };
}

/** The manifests of all platforms. `index` only if the pinned digest is that of an index. */
async function resolve(registry: Registry, pinned: string, platforms: readonly string[]) {
  const top = await registry.manifest(pinned);
  if (!INDEX_TYPES.includes(top.mediaType)) {
    const [platform] = platforms;
    check(platform !== undefined && platforms.length === 1, "an image without an index has only one platform");
    const target = { digest: pinned, mediaType: top.mediaType, size: top.bytes.length };
    return { index: undefined, images: [readManifest(platform, top.bytes, top.json, target)] };
  }
  const entries = Array.isArray(top.json.manifests) ? (top.json.manifests as unknown[]) : [];
  const images: PlatformImage[] = [];
  for (const platform of platforms) {
    const found = entries.filter((entry) => platformName((entry as Obj | null)?.platform) === normalPlatform(platform));
    check(found.length === 1, `the index has ${String(found.length)} manifests for ${platform} instead of one`);
    const target = descriptor(found[0], `the manifest of ${platform}`);
    const { bytes, json, mediaType } = await registry.manifest(target.digest);
    check(mediaType === target.mediaType, `the manifest of ${platform} has another type than the index says`);
    images.push(readManifest(platform, bytes, json, target));
  }
  check(new Set(images.map(({ manifest }) => manifest.digest)).size === images.length, "two platforms have the same manifest");
  return { index: pinned, images };
}

/** Downloads and checks every blob. Those of a manifest come before it. */
async function download(registry: Registry, images: readonly PlatformImage[], directory: string): Promise<Stored[]> {
  const blobs = new Map<string, Stored>();
  const fetchBlob = async (role: Role, blob: Descriptor) => {
    const known = blobs.get(blob.digest);
    check(known === undefined || known.size === blob.size, `the image has two sizes for ${blob.digest}`);
    if (known) return known;
    const body = join(directory, blob.digest.replace(":", "-"));
    await registry.blob(blob, body);
    const stored = { ...blob, role, body };
    blobs.set(blob.digest, stored);
    return stored;
  };
  // The configs of all platforms first: they are small, and can show that an image is wrong.
  for (const { platform, config } of images) {
    check(config.size <= JSON_MAX, `the config of ${platform} is too large`);
    const { body } = await fetchBlob("config", config);
    const blob = await openAsBlob(body as string);
    const actual = platformName(parseObject(new Uint8Array(await blob.arrayBuffer()), `the config of ${platform}`));
    check(actual === normalPlatform(platform), `the config of ${platform} is for ${actual}`);
  }
  for (const { layers } of images) for (const layer of layers) await fetchBlob("layer", layer);
  return [...blobs.values(), ...images.map(({ manifest }) => manifest)];
}

// The storage

const hmac = (key: string | Buffer, text: string) => createHmac("sha256", key).update(text).digest();

/** Signs a request to R2 with AWS Signature Version 4. All of `headers` are signed. */
function signedHeaders(
  { accessKeyId, secretAccessKey }: Options["r2"], method: string, url: URL, payload: string, headers: Record<string, string>,
): Record<string, string> {
  const time = new Date().toISOString().replace(/[:-]|\.\d+/g, "");
  const all: Record<string, string> = { ...headers, "x-amz-content-sha256": payload, "x-amz-date": time };
  const signed = Object.entries({ ...all, host: url.host }).sort(([a], [b]) => (a < b ? -1 : 1));
  const names = signed.map(([name]) => name).join(";");
  const lines = signed.map(([name, value]) => `${name}:${value}\n`).join("");
  const scope = `${time.slice(0, 8)}/auto/s3/aws4_request`;
  const canonical = [method, url.pathname, "", lines, names, payload].join("\n");
  const key = scope.split("/").reduce<string | Buffer>(hmac, `AWS4${secretAccessKey}`);
  const signature = hmac(key, ["AWS4-HMAC-SHA256", time, scope, sha256(canonical)].join("\n")).toString("hex");
  all.Authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names}, Signature=${signature}`;
  return all;
}

/** Uploads an object unless it is there. Returns whether it did. */
async function store(fetch: Fetch, r2: Options["r2"], object: Stored): Promise<boolean> {
  const { role, digest, mediaType, size, body } = object;
  const key = artifactKey(role, digest);
  const url = new URL(`${r2.endpoint}/${r2.bucket}/${key}`);
  const head = await fetch(url.href, {
    method: "HEAD", redirect: "error", signal: AbortSignal.timeout(REQUEST_MS),
    // Compression would hide the size.
    headers: { ...signedHeaders(r2, "HEAD", url, sha256(""), {}), "Accept-Encoding": "identity" },
  });
  if (head.ok && head.headers.get("Content-Length") === String(size)) return false;
  check(head.ok || head.status === 404, `the storage answered the check of ${key} with ${String(head.status)}`);
  const response = await fetch(url.href, {
    method: "PUT", redirect: "error", signal: AbortSignal.timeout(TRANSFER_MS),
    // A blob has a known length, which R2 needs, and is read from the disk bit by bit.
    body: typeof body === "string" ? await openAsBlob(body) : body,
    // The digest is part of the signature, so R2 refuses other bytes.
    headers: signedHeaders(r2, "PUT", url, digest.slice("sha256:".length), {
      "cache-control": CACHE_CONTROL,
      "content-type": role === "manifest" ? mediaType : "application/octet-stream",
    }),
  });
  await response.body?.cancel();
  check(response.ok, `the storage answered the upload of ${key} with ${String(response.status)}`);
  return true;
}

// All of it

async function register(fetch: Fetch, options: Options, binding: Binding): Promise<unknown> {
  const response = await fetch(`${options.armoryUrl}/api/v1/release-artifacts`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(REQUEST_MS),
    headers: { Authorization: `Bearer ${options.armoryToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(binding),
  });
  const text = await response.text();
  check(response.ok, `Armory answered with ${String(response.status)}: ${text.slice(0, 2000)}`);
  return JSON.parse(text);
}

/**
 * Nothing is uploaded before all of the image is verified, and nothing is registered
 * before all of it is uploaded. Running it again after a failure is safe.
 */
export async function mirror(input: Options, fetch: Fetch = globalThis.fetch) {
  const options = {
    ...input,
    armoryUrl: secureOrigin(input.armoryUrl, "the URL of Armory"),
    r2: { ...input.r2, endpoint: secureOrigin(input.r2.endpoint, "the endpoint of the storage") },
  };
  const { r2 } = options;
  check(/^[a-z0-9][a-z0-9-]*$/.test(r2.bucket), "the bucket's name is not valid");
  const [, repo, pinned] = IMAGE.exec(options.image) ?? [];
  check(repo !== undefined && pinned !== undefined, "the image must be <repo>:<tag>@sha256:<hex>");
  const names = new Set(options.platforms.map(normalPlatform));
  check(names.size > 0 && names.size === options.platforms.length, "the platforms must be given, each once");

  const registry = new Registry(fetch, repo, options.registry);
  const { index, images } = await resolve(registry, pinned, options.platforms);
  const directory = await mkdtemp(join(tmpdir(), `armory-mirror-${randomUUID()}-`));
  try {
    const objects = await download(registry, images, directory);
    const binding: Binding = {
      submission_id: options.submissionId,
      revision: options.revision,
      artifact_base_url: options.artifactBaseUrl,
      ...(index !== undefined && { source_index_digest: index }),
      platforms: images.map(({ platform, manifest, config, layers, total }) => ({
        platform,
        platform_manifest_digest: manifest.digest,
        manifest_media_type: manifest.mediaType,
        manifest_size_bytes: manifest.size,
        config_digest: config.digest,
        config_media_type: config.mediaType,
        config_size_bytes: config.size,
        total_size_bytes: total,
        layers: layers.map(({ digest, mediaType, size }) => ({ digest, media_type: mediaType, size_bytes: size })),
      })),
    };
    let uploaded = 0;
    for (const object of objects) if (await store(fetch, r2, object)) uploaded++;
    const answer = await register(fetch, options, binding);
    // Until it was registered, Armory could delete an object that was there already but
    // that only an expired release had. From now on it doesn't, so look once more.
    for (const object of objects) if (await store(fetch, r2, object)) uploaded++;
    return { binding, answer, uploaded, objects: objects.length };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const USAGE = `Usage: node scripts/mirror-release-artifacts.ts --image <repo>:<tag>@sha256:<hex>
  --platform linux/amd64 [--platform linux/arm64 ...] --submission <ID> --revision <number>
  --artifact-base-url <URL> [--armory-url https://apps.workfort.dev]
Environment: ARTIFACT_PUBLISH_TOKEN, R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY,
  and for a private registry REGISTRY_USERNAME and REGISTRY_PASSWORD`;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      image: { type: "string" },
      platform: { type: "string", multiple: true },
      submission: { type: "string" },
      revision: { type: "string" },
      "artifact-base-url": { type: "string" },
      "armory-url": { type: "string", default: "https://apps.workfort.dev" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const need = (value: string | undefined, name: string) => {
    check(value !== undefined && value !== "", `${name} is missing\n${USAGE}`);
    return value;
  };
  const variable = (name: string) => need(process.env[name], name);
  const revision = Number(need(values.revision, "--revision"));
  check(Number.isSafeInteger(revision) && revision > 0, "--revision must be a positive integer");
  const { REGISTRY_USERNAME: username, REGISTRY_PASSWORD: password } = process.env;
  const result = await mirror({
    image: need(values.image, "--image"),
    platforms: values.platform ?? [],
    submissionId: need(values.submission, "--submission"),
    revision,
    artifactBaseUrl: need(values["artifact-base-url"], "--artifact-base-url"),
    armoryUrl: values["armory-url"],
    armoryToken: variable("ARTIFACT_PUBLISH_TOKEN"),
    r2: {
      endpoint: variable("R2_ENDPOINT"),
      bucket: variable("R2_BUCKET"),
      accessKeyId: variable("R2_ACCESS_KEY_ID"),
      secretAccessKey: variable("R2_SECRET_ACCESS_KEY"),
    },
    ...(username && password && { registry: { username, password } }),
  });
  console.log(JSON.stringify(result, null, 2));
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
