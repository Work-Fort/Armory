// SPDX-License-Identifier: Apache-2.0
import { toJson } from "@bufbuild/protobuf";
import {
  CatalogAppSchema,
  CatalogAuthorSchema,
  CatalogCommandSchema,
  CatalogContainerSchema,
  CatalogEnvVarSchema,
  CatalogVolumeSchema,
} from "@workfort/proto";
import { describe, expect, it } from "vitest";
import { MANIFEST_KEYS, RESERVED_NAMES, validateManifest } from "../../src/worker/manifest";
import { manifestProblem } from "../../src/worker/responses";
import { DIGEST, exampleManifest } from "../fixtures/example-app";
import { parseCatalog } from "../fixtures/scope-catalog";

/** Sets the value at a path such as "container.volumes.0.name". undefined deletes the key. */
function withValue(path: string, value: unknown): unknown {
  const manifest = exampleManifest();
  const keys = path.split(".");
  const last = keys.pop() ?? "";
  let target = manifest as unknown as Record<string, unknown>;
  for (const key of keys) target = target[key] as Record<string, unknown>;
  if (value === undefined) Reflect.deleteProperty(target, last);
  else Object.defineProperty(target, last, { value, enumerable: true, configurable: true, writable: true });
  return manifest;
}

function errorsOf(manifest: unknown, options?: { allowReserved?: boolean }): string[] {
  const result = validateManifest(manifest, options);
  return result.ok ? [] : result.errors.map(({ path, message }) => `${path}: ${message}`);
}

const errorPaths = (manifest: unknown) => {
  const result = validateManifest(manifest);
  return result.ok ? [] : result.errors.map(({ path }) => path);
};

const catalogOf = (app: unknown) => ({
  schema_version: 1,
  updated_at: "2026-12-26T00:00:00Z",
  apps: [app],
});

const app = (path: string, value: unknown) => [path, value] as const;
const container = (path: string, value: unknown) => [`container.${path}`, value] as const;
const volume = (value: object) =>
  container("volumes", [{ name: "v", mount_path: "/v", kind: "data", description: "d", ...value }]);
const mounts = (...paths: string[]) =>
  container(
    "volumes",
    paths.map((mount_path, i) => ({
      name: `v${String(i)}`, mount_path, kind: "data", description: "d",
    })),
  );
const variable = (value: object) =>
  container("env", [{ name: "V", description: "d", ...value }]);
const commands = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ name: `c${String(i)}`, description: "d" }));
const image = (value: string) => container("image", value);

const ACCEPTED = [
  app("description", "x".repeat(2000)),
  app("label", "x".repeat(64)),
  app("tagline", "x".repeat(140)),
  app("license", "x".repeat(64)),
  app("author", { name: "x".repeat(80) }),
  app("category", "x".repeat(32)),
  app("version", "1.0.0-rc.1+build.5"),
  app("min_scope_version", "0.40.0-beta"),
  ...["repo_url", "docs_url", "min_voidable_ui", "min_scope_version", "commands", "container.health_path",
    "container.volumes", "container.env", "container.volumes.1.required"].map((key) => app(key, undefined)),
  app("commands", []),
  app("commands", commands(16)),
  app("commands", [{ name: "c", description: "x".repeat(120), usage: "x".repeat(120) }]),
  image(`example:1@${DIGEST}`),
  image(`registry.example.com:5000/a/b__c/d-e:v1.0_x@${DIGEST}`),
  image(`ghcr.io/org/app:latest-1@${DIGEST}`),
  container("port", 1),
  container("port", 65535),
  container("platforms", ["linux/arm/v7"]),
  container("health_path", "/"),
  volume({ name: "app_data-2" }),
  volume({ mount_path: "/data/..hidden/" }),
  mounts("/data", "/data/sub"),
  volume({ description: "x".repeat(240) }),
  variable({ default: "" }),
  variable({ default: "$HOME ${WORKFORT_OIDC_AUDIENCE} ${WORKFORT_OIDC_JWKS_URL}" }),
  variable({ secret: false, default: "x" }),
  variable({ secret: true }),
];

/** Every value is refused with one error, at the same path or below. */
const REFUSED = [
  // Identity
  app("name", undefined), app("name", "Example"), app("name", "-x"), app("name", "a_b"), app("name", "a\n"),
  app("id", undefined), app("id", "other"),
  // Images: a tag and a digest, both
  image(`ghcr.io/org/app:0.1.0`),
  image(`ghcr.io/org/app@${DIGEST}`),
  image(`ghcr.io/org/app:latest`),
  image(`ghcr.io/org/app:latest@${DIGEST}`),
  image(`ghcr.io/org/app`),
  image(`localhost:5000/app@${DIGEST}`),
  image(`ghcr.io/org/app:0.1.0@${DIGEST.toUpperCase()}`),
  image(`ghcr.io/org/app:0.1.0@${DIGEST.slice(0, -1)}`),
  image(`ghcr.io/org/app:0.1.0@${DIGEST}0`),
  image(`ghcr.io/org/app:0.1.0@${DIGEST}\n`),
  image(`ghcr.io/org/app:0.1 0@${DIGEST}`),
  image(` ghcr.io/org/app:0.1.0@${DIGEST}`),
  image(`ghcr.io/org/app:0.1.0\u0000@${DIGEST}`),
  image(`https://ghcr.io/org/app:0.1.0@${DIGEST}`),
  image(`ghcr.io/Org/app:0.1.0@${DIGEST}`),
  // The cases of Scope 696679e8: each one ends in a valid digest
  image(`:1.0@${DIGEST}`),
  image(`@${DIGEST}`),
  image(DIGEST),
  image(`ghcr.io/:1.0@${DIGEST}`),
  image(`ghcr.io/org/app:bad!tag@${DIGEST}`),
  image(`ghcr.io/org/app:-1@${DIGEST}`),
  image(`ghcr.io/org/app:@${DIGEST}`),
  image(`ghcr.io/org/app:${"1".repeat(129)}@${DIGEST}`),
  image(`ghcr.io/org/app:1.0@${DIGEST}@${DIGEST}`),
  image(`ghcr.io/org/app@${DIGEST}:1.0@${DIGEST}`),
  // Container
  app("container", undefined), app("container", []),
  container("platforms", undefined), container("platforms", []), container("platforms", "linux/amd64"),
  container("platforms", ["amd64"]), container("platforms", ["linux/amd46"]), container("platforms", [1]),
  container("platforms", ["linux/amd64", "linux/amd64"]),
  ...[undefined, 0, 65536, 80.5, -1, "80", null].map((port) => container("port", port)),
  ...["", "ui/health", "/ui health", "/ui/health ", "/ui\thealth", "/ui\u00a0health", "/ui\u0007", null].map(
    (path) => container("health_path", path),
  ),
  // Volumes
  container("volumes", {}), container("volumes", null), container("volumes", ["/data"]),
  ...["data", "/", "//", "/.", "/./", "/data/../etc", "/..", "/data:ro", "/da\nta"].map((mount_path) =>
    volume({ mount_path }),
  ),
  mounts("/data", "/data"), mounts("/data", "/data/"), mounts("/data", "//data/."),
  ...["Data", "-data", "data:rw", "x: {}\nevil", ""].map((name) => volume({ name })),
  volume({ kind: "tmpfs" }), volume({ kind: undefined }), volume({ read_only: "true" }), volume({ required: 1 }),
  volume({ description: "x".repeat(241) }), volume({ description: undefined }),
  container("volumes", ["/a", "/b"].map((mount_path) => ({ name: "v", mount_path, kind: "data", description: "d" }))),
  // Environment
  ...["1BAD", "A-B", "A B", ""].map((name) => variable({ name })),
  variable({ generate: "uuid" }), variable({ generate: null }), variable({ secret: "yes" }),
  variable({ secret: true, default: "hunter2" }), variable({ secret: true, default: "" }),
  variable({ default: 5 }), variable({ default: "${WORKFORT_TOKEN}" }),
  variable({ description: "x".repeat(241) }),
  container("env", [{ name: "V", description: "d" }, { name: "V", description: "d" }]),
  // Commands: an error, where Scope drops the entry
  app("commands", "nope"), app("commands", [null]), app("commands", commands(17)),
  ...["/bad", "a:b", "Bad", "1a", "x".repeat(33), " c"].map((name) => app("commands", [{ name, description: "d" }])),
  app("commands", [{ name: "c" }]),
  app("commands", [{ name: "c", description: " " }]),
  app("commands", [{ name: "c", description: "x".repeat(121) }]),
  app("commands", [{ name: "c", description: "d", usage: "x".repeat(121) }]),
  app("commands", [{ name: "c", description: "d", usage: 5 }]),
  app("commands", [{ name: "c", description: "d" }, { name: "c", description: "d" }]),
  // URLs
  ...["repo_url", "docs_url", "author.url"].flatMap((key) =>
    ["http://example.org", "javascript:alert(1)", "data:text/html,x", "https:example.org", "https://", "//example.org",
      "https:///example.org", "https://exa mple.org", "https://example.org\\@evil.test", "https://github.com@evil.test", " https://example.org",
      "", null].map((url) => app(key, url)),
  ),
  app("icon_url", "https://example.org/icon.png"),
  app("icon_url", null),
  app("entry_digest", DIGEST),
  app("entry_digest", ""),
  app("entry_digest", null),
  // Text
  ...["label", "version", "tagline", "description", "category", "license", "author"].map((key) => app(key, undefined)),
  app("label", "  "), app("label", 5),
  app("label", "x".repeat(65)), app("tagline", "x".repeat(141)), app("description", "x".repeat(2001)),
  app("category", "x".repeat(33)), app("category", "Media"), app("author.name", "x".repeat(81)),
  app("license", "x".repeat(65)), app("version", `1.0.0-${"x".repeat(35)}`),
  ...["1.0", "v1.0.0", "01.0.0", "latest", "1.0.0-"].flatMap((version) =>
    ["version", "min_scope_version", "min_voidable_ui"].map((key) => app(key, version)),
  ),
];

describe("validateManifest", () => {
  it("accepts a full manifest and keeps every field", () => {
    const result = validateManifest(exampleManifest());
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(toJson(CatalogAppSchema, result.app, { useProtoFieldName: true })).toEqual(exampleManifest());
  });

  it("manifest_accepts_valid_optional_tags_and_rejects_invalid_or_duplicate_tags", () => {
    const ten = Array.from({ length: 10 }, (_, i) => `tag-${String(i)}`);
    for (const tags of [undefined, [], ["chat"], ["self-hosted", "3d", "x".repeat(32)], ten]) {
      const result = validateManifest(withValue("tags", tags));
      // In the order that the publisher chose.
      expect(result.ok && result.app.tags).toEqual(tags ?? []);
    }
    for (const [tags, path] of [
      ["chat", "tags"], [null, "tags"], [{}, "tags"], [[...ten, "one-more"], "tags"],
      ...["Chat", "two words", "-chat", "a_b", "chat\n", "", " ", "x".repeat(33), "café", 1, null].map((tag) => [["ok", tag], "tags[1]"]),
      [["chat", "agents", "chat"], "tags[2]"],
      // The category is shown as the first tag already.
      [["chat", exampleManifest().category], "tags[1]"],
    ] as const) {
      expect(errorPaths(withValue("tags", tags)), JSON.stringify(tags)).toEqual([path]);
    }
  });

  it("fills in the default health_path", () => {
    const result = validateManifest(withValue("container.health_path", undefined));
    expect(result.ok && result.app.container?.healthPath).toBe("/ui/health");
  });

  it.each(ACCEPTED)("accepts %s = %j, and so does Scope", (path, value) => {
    const manifest = withValue(path, value);
    expect(errorsOf(manifest)).toEqual([]);
    const { catalog, warnings } = parseCatalog(catalogOf(manifest));
    expect(warnings).toEqual([]);
    const sent = (manifest as ReturnType<typeof exampleManifest>).commands as unknown[] | undefined;
    expect(catalog.apps[0]?.commands ?? []).toEqual(sent ?? []);
  });

  it.each(REFUSED)("refuses %s = %j", (path, value) => {
    const paths = errorPaths(withValue(path, value));
    // A wrong name also differs from the id.
    const own = paths.filter((at) => !(path === "name" && at === "id"));
    expect(own).toHaveLength(1);
    expect(own[0]?.replaceAll(/\[(\d+)\]/g, ".$1").startsWith(path)).toBe(true);
  });

  it("limits names to 40 characters", () => {
    expect(errorsOf(exampleManifest("a".repeat(40)))).toEqual([]);
    expect(errorsOf(exampleManifest("a".repeat(41)))).toEqual(["name: must be at most 40 characters"]);
  });

  it("keeps reserved names for admins", () => {
    expect(RESERVED_NAMES.size).toBe(22);
    for (const name of RESERVED_NAMES) {
      expect(errorsOf(exampleManifest(name))).toEqual([`name: "${name}" is reserved`]);
      expect(errorsOf(exampleManifest(name), { allowReserved: true })).toEqual([]);
    }
  });

  it("refuses unknown keys in every object", () => {
    for (const path of ["", "author.", "container.", "container.volumes.0.", "container.env.0.", "commands.0."]) {
      expect(errorPaths(withValue(`${path}readOnly`, true)), path).toHaveLength(1);
      expect(errorPaths(withValue(`${path}__proto__`, {})), path).toHaveLength(1);
    }
    expect(errorsOf(withValue("container.volumes.0.readOnly", true))).toEqual([
      'container.volumes[0]: has an unknown key "readOnly"',
    ]);
    // The Proto reader would take this spelling.
    expect(errorPaths(withValue("repoUrl", "http://example.org"))).toEqual([""]);
    expect(errorsOf(withValue("a\u202eb", 1))).toEqual([': has an unknown key "a\\u{202e}b"']);
  });

  it("knows every key of the Proto types", () => {
    const names = (schema: { fields: { name: string }[] }) => schema.fields.map(({ name }) => name).sort();
    expect([...MANIFEST_KEYS.app, "icon_url", "verification", "entry_digest", "release_artifacts", "security_scan"].sort()).toEqual(names(CatalogAppSchema));
    expect([...MANIFEST_KEYS.author].sort()).toEqual(names(CatalogAuthorSchema));
    expect([...MANIFEST_KEYS.command].sort()).toEqual(names(CatalogCommandSchema));
    expect([...MANIFEST_KEYS.container].sort()).toEqual(names(CatalogContainerSchema));
    expect([...MANIFEST_KEYS.volume].sort()).toEqual(names(CatalogVolumeSchema));
    expect([...MANIFEST_KEYS.env].sort()).toEqual(names(CatalogEnvVarSchema));
  });

  it("refuses hidden characters in every text field", () => {
    const fields = [
      "label", "tagline", "description", "license", "author.name", "commands.0.description", "commands.0.usage",
      "container.volumes.0.description", "container.env.0.description", "container.env.0.default",
      "container.volumes.0.mount_path", "docs_url",
    ];
    for (const field of fields) {
      const text = field.endsWith("_path") ? "/a" : field.endsWith("_url") ? "https://a.test/" : "a";
      expect(errorPaths(withValue(field, `${text}\u202eb`)), field).toHaveLength(1);
      if (field !== "description") expect(errorPaths(withValue(field, `${text}\nb`)), field).toHaveLength(1);
    }
    const ranges = [
      [0x00, 0x09], [0x0b, 0x1f], [0x7f, 0x9f], [0x200b, 0x200f], [0x202a, 0x202e], [0x2066, 0x2069],
      [0xfeff, 0xfeff], [0x2028, 0x2029], [0x061c, 0x061c], [0x3164, 0x3164], [0xe0041, 0xe0041], [0xd800, 0xd800],
    ] as const;
    for (const [first, last] of ranges) {
      for (let code = first; code <= last; code++) {
        const text = `a${String.fromCodePoint(code)}b`;
        expect(errorPaths(withValue("description", text)), code.toString(16)).toEqual(["description"]);
      }
    }
    expect(errorsOf(withValue("label", "Café 日本語 العربية ❤️ 🎉"))).toEqual([]);
  });

  it("reports every problem at once", () => {
    const manifest = { ...exampleManifest(), label: "", version: "x", container: { port: 0 } };
    expect(errorPaths(manifest)).toEqual([
      "label", "version", "container.image", "container.platforms", "container.port",
    ]);
  });

  it.each([null, undefined, [], "x", 1])("refuses %j as a manifest", (manifest) => {
    expect(errorPaths(manifest)).toEqual([""]);
  });
});

describe("manifestProblem", () => {
  const problemOf = async (manifest: unknown, prefix?: string) => {
    const result = validateManifest(manifest);
    if (result.ok) throw new Error("the manifest is valid");
    const response = manifestProblem(result.errors, prefix);
    expect(response.status).toBe(422);
    expect(response.headers.get("Content-Type")).toBe("application/problem+json; charset=utf-8");
    return response.json();
  };

  it("points at each invalid field", async () => {
    expect(await problemOf(withValue("container.port", 0))).toEqual({
      title: "Unprocessable Content",
      status: 422,
      detail: "the app manifest is not valid",
      code: "invalid_manifest",
      errors: [{ location: "body.app.container.port", message: "must be an integer from 1 to 65535" }],
    });
    expect(await problemOf(withValue("container.volumes.0.kind", "x"), "body.manifest")).toMatchObject({
      errors: [{ location: "body.manifest.container.volumes[0].kind" }],
    });
  });

  it("leaves out the location of an error in the manifest itself", async () => {
    expect(await problemOf(withValue("extra", 1))).toMatchObject({
      errors: [{ message: 'the manifest has an unknown key "extra"' }],
    });
    expect(await problemOf(null)).toHaveProperty("errors", [{ message: "the manifest must be an object" }]);
    expect(await problemOf(withValue("extra", 1))).not.toHaveProperty("errors[0].location");
  });
});
