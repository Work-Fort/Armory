// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it } from "vitest";
import { mirror, type Binding, type Options } from "../../scripts/mirror-release-artifacts.ts";
import { artifactKey, PLATFORM_SIZE_MAX } from "../../src/worker/artifact-objects.ts";

const MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const INDEX = "application/vnd.oci.image.index.v1+json";
const CONFIG = "application/vnd.oci.image.config.v1+json";
const LAYER = "application/vnd.oci.image.layer.v1.tar+gzip";
const digestOf = (data: string | Buffer) => `sha256:${createHash("sha256").update(data).digest("hex")}`;

interface Put { key: string; headers: IncomingHttpHeaders }

// The registry, its token service, R2 and Armory, each with its own host name but all on one local server.
let server: Server;
let registry: Map<string, { type: string; data: string }>;
let bucket: Map<string, Buffer>;
let puts: Put[];
let registered: { authorization?: string; body: unknown; stored: string[] }[];
let armoryStatus: number;
let onRegister: () => void;

beforeEach(async () => {
  registry = new Map();
  bucket = new Map();
  puts = [];
  registered = [];
  armoryStatus = 201;
  onRegister = () => undefined;
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const { method, headers } = request;
      const [, host = "", ...path] = (request.url ?? "").split("/");
      const answer = (status: number, data: string | Buffer = "", more: Record<string, string> = {}) =>
        response.writeHead(status, more).end(data);
      if (host === "auth.example.org") {
        return answer(200, JSON.stringify({ token: "pull" }));
      }
      if (host === "registry.example.org") {
        if (headers.authorization !== "Bearer pull") {
          return answer(401, "", {
            "WWW-Authenticate": 'Bearer realm="https://auth.example.org/token",service="registry",scope="repository:org/slate:pull"',
          });
        }
        const found = registry.get(path.slice(3).join("/"));
        return found ? answer(200, found.data, { "Content-Type": found.type }) : answer(404);
      }
      if (host === "r2.example.org") {
        const key = path.slice(1).join("/");
        if (path[0] !== "artifacts" || !headers.authorization?.startsWith("AWS4-HMAC-SHA256 Credential=key/")) return answer(403);
        const object = bucket.get(key);
        if (method === "HEAD") return object ? answer(200, "", { "Content-Length": String(object.length) }) : answer(404);
        // As in R2: a length is needed, and the bytes must be those that were signed.
        if (headers["content-length"] !== String(body.length)) return answer(411);
        if (digestOf(body) !== `sha256:${String(headers["x-amz-content-sha256"])}`) return answer(400);
        bucket.set(key, body);
        puts.push({ key, headers });
        return answer(200);
      }
      registered.push({
        authorization: headers.authorization, body: JSON.parse(body.toString()), stored: [...bucket.keys()].sort(),
      });
      onRegister();
      return answer(armoryStatus, JSON.stringify({ release_artifacts: {} }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const local = (url: string, init: RequestInit) => {
  const { host, pathname, search } = new URL(url);
  return fetch(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/${host}${pathname}${search}`, init);
};

const blob = (data: string, mediaType: string) => {
  const digest = digestOf(data);
  registry.set(`blobs/${digest}`, { type: "application/octet-stream", data });
  return { mediaType, digest, size: Buffer.byteLength(data) };
};
const manifest = (json: object, mediaType = MANIFEST) => {
  const data = JSON.stringify({ schemaVersion: 2, mediaType, ...json }, null, 1);
  const digest = digestOf(data);
  registry.set(`manifests/${digest}`, { type: mediaType, data });
  return { mediaType, digest, size: Buffer.byteLength(data) };
};

/** An image for one platform in the registry, and the binding that is expected for it. */
function image(architecture: string, { variant, configArchitecture = architecture, extra = [] }: {
  variant?: string; configArchitecture?: string; extra?: ReturnType<typeof blob>[];
} = {}) {
  const config = blob(JSON.stringify({ os: "linux", architecture: configArchitecture, variant }), CONFIG);
  const layers = [blob("shared layer", LAYER), blob(`layer for ${architecture}`, LAYER), blob("shared layer", LAYER), ...extra];
  const target = manifest({ config, layers });
  const counted = new Map([target, config, ...layers].map(({ digest, size }) => [digest, size]));
  const expected: Binding["platforms"][number] = {
    platform: `linux/${architecture}`,
    platform_manifest_digest: target.digest,
    manifest_media_type: MANIFEST,
    manifest_size_bytes: target.size,
    config_digest: config.digest,
    config_media_type: CONFIG,
    config_size_bytes: config.size,
    total_size_bytes: [...counted.values()].reduce((sum, size) => sum + size, 0),
    layers: layers.map(({ digest, mediaType, size }) => ({ digest, media_type: mediaType, size_bytes: size })),
  };
  const keys = [
    artifactKey("manifest", target.digest), artifactKey("config", config.digest),
    ...layers.map(({ digest }) => artifactKey("layer", digest)),
  ];
  return { target, entry: { ...target, platform: { os: "linux", architecture, variant } }, expected, keys, layers };
}
const index = (entries: object[]) => manifest({ manifests: entries }, INDEX);

const run = (digest: string, platforms: string[], more: Partial<Options> = {}) =>
  mirror({
    image: `registry.example.org/org/slate:1.0.0@${digest}`,
    platforms,
    submissionId: "sub_1",
    revision: 1,
    artifactBaseUrl: "https://artifacts.example.org/v1",
    armoryUrl: "https://armory.example.org",
    armoryToken: "publish",
    r2: { endpoint: "https://r2.example.org", bucket: "artifacts", accessKeyId: "key", secretAccessKey: "secret" },
    ...more,
  }, local);
const BOTH = ["linux/amd64", "linux/arm64"];
const common = { submission_id: "sub_1", revision: 1, artifact_base_url: "https://artifacts.example.org/v1" };

it("mirror_script_verifies_digests_platforms_and_size_cap_before_upload", async () => {
  const refuse = async (name: string, digest: string, platforms: string[], message: RegExp) => {
    await expect(run(digest, platforms), name).rejects.toThrow(message);
    expect([puts, registered], name).toEqual([[], []]);
  };
  const [amd64, arm64] = [image("amd64"), image("arm64", { variant: "v8" })];
  const attestation = { ...manifest({ config: {} }), platform: { os: "unknown", architecture: "unknown" } };
  const good = index([amd64.entry, arm64.entry, attestation]);
  /** Has the registry serve other bytes for a path for as long as `test` runs. */
  const tampered = async (path: string, data: string, test: () => Promise<void>) => {
    const original = registry.get(path);
    if (!original) throw new Error(`${path} is missing`);
    registry.set(path, { ...original, data });
    await test();
    registry.set(path, original);
  };

  // Digests and sizes, of the index, a manifest, a config and a layer.
  await tampered(`manifests/${good.digest}`, `${registry.get(`manifests/${good.digest}`)?.data ?? ""} `, () =>
    refuse("index", good.digest, BOTH, /has another digest/));
  await tampered(`manifests/${arm64.target.digest}`, JSON.stringify({ schemaVersion: 2 }), () =>
    refuse("manifest", good.digest, BOTH, /has another digest/));
  const config = `blobs/${arm64.expected.config_digest}`;
  await tampered(config, (registry.get(config)?.data ?? "").replace("arm64", "ARM64"), () =>
    refuse("config", good.digest, BOTH, /has another digest/));
  const layer = `blobs/${arm64.layers[1]?.digest ?? ""}`;
  await tampered(layer, "LAYER for arm64", () => refuse("layer", good.digest, BOTH, /has another digest/));
  await tampered(layer, "layer for arm64, and more", () => refuse("longer layer", good.digest, BOTH, /is larger/));
  await tampered(layer, "layer", () => refuse("shorter layer", good.digest, BOTH, /is smaller/));
  const wrongSize = index([{ ...amd64.entry, size: amd64.entry.size + 1 }]);
  await refuse("size in the index", wrongSize.digest, ["linux/amd64"], /another size/);

  // Platforms.
  await refuse("missing", good.digest, [...BOTH, "linux/riscv64"], /0 manifests for linux\/riscv64/);
  await refuse("twice", index([amd64.entry, arm64.entry, amd64.entry]).digest, BOTH, /2 manifests for linux\/amd64/);
  await refuse("single manifest", amd64.target.digest, ["linux/arm64"], /is for linux\/amd64/);
  await refuse("single manifest for two", amd64.target.digest, BOTH, /only one platform/);
  const lying = image("arm64", { configArchitecture: "amd64" });
  await refuse("config of another platform", index([amd64.entry, lying.entry]).digest, BOTH, /is for linux\/amd64/);

  // One byte over 1 GiB is refused before any layer is downloaded. Exactly 1 GiB isn't, so
  // that gets as far as the layer, which this registry doesn't have.
  const padded = (size: number) => image("amd64", { extra: [{ mediaType: LAYER, digest: digestOf("huge"), size }] });
  const room = 2 * PLATFORM_SIZE_MAX - padded(PLATFORM_SIZE_MAX).expected.total_size_bytes;
  const [limit, over] = [padded(room), padded(room + 1)];
  expect([limit, over].map(({ expected }) => expected.total_size_bytes)).toEqual([PLATFORM_SIZE_MAX, PLATFORM_SIZE_MAX + 1]);
  await refuse("over 1 GiB", over.target.digest, ["linux/amd64"], /larger than 1 GiB/);
  await refuse("exactly 1 GiB", limit.target.digest, ["linux/amd64"], /answered blobs\/.* with 404/);

  // The valid multi-arch image.
  const { binding } = await run(good.digest, BOTH);
  expect(binding).toEqual({ ...common, source_index_digest: good.digest, platforms: [amd64.expected, arm64.expected] });
  const keys = [...new Set([...amd64.keys, ...arm64.keys])].sort();
  // All was stored when Armory was told, each object once, and as the exact bytes.
  expect(registered).toEqual([{ authorization: "Bearer publish", body: binding, stored: keys }]);
  expect(puts.map(({ key }) => key).sort()).toEqual(keys);
  for (const [key, data] of bucket) expect(digestOf(data)).toBe(`sha256:${key.split("/").at(-1) ?? ""}`);
  for (const { key, headers } of puts) {
    expect(headers["cache-control"], key).toBe("public, immutable");
    expect(headers["content-type"], key).toBe(key.startsWith("v1/manifests/") ? MANIFEST : "application/octet-stream");
  }

  // The valid image without an index, whose objects are all there already.
  puts = [];
  const single = await run(amd64.target.digest, ["linux/amd64"]);
  expect(single.binding).toEqual({ ...common, platforms: [amd64.expected] });
  expect(single.binding).not.toHaveProperty("source_index_digest");
  expect([single.uploaded, puts]).toEqual([0, []]);
});

it("stores an object again that was deleted until the registration", async () => {
  const { target, keys } = image("amd64");
  await run(target.digest, ["linux/amd64"]);
  const [first = ""] = keys;
  onRegister = () => bucket.delete(first);
  expect((await run(target.digest, ["linux/amd64"])).uploaded).toBe(1);
  expect([...bucket.keys()].sort()).toEqual([...new Set(keys)].sort());
});

it("fails if Armory refuses the artifacts, or would get the token without TLS", async () => {
  const { target } = image("amd64");
  armoryStatus = 422;
  await expect(run(target.digest, ["linux/amd64"])).rejects.toThrow(/Armory answered with 422/);
  registered = [];
  await expect(run(target.digest, ["linux/amd64"], { armoryUrl: "http://armory.example.org" })).rejects.toThrow(/https/);
  expect(registered).toEqual([]);
});
