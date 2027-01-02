// SPDX-License-Identifier: Apache-2.0
// The gate for everything that gets into the catalog. It is stricter than
// Scope's catalog parser (web/shell/src/lib/app-catalog.ts) and also applies the
// rules of Scope's local installer (src-tauri/src/local/apps.rs), so an app that
// passes here is never dropped by Scope or refused at install.
import { fromJson, type JsonValue } from "@bufbuild/protobuf";
import { CatalogAppSchema, type CatalogApp } from "@workfort/proto";
import { isPrivateHost } from "./private-hosts";
import { isSecretName, secretProblem } from "./secrets";

export interface ManifestError {
  /** Where the problem is, such as "container.volumes[0].name". Empty for the manifest itself. */
  path: string;
  message: string;
}

export type ManifestResult = { ok: true; app: CatalogApp } | { ok: false; errors: ManifestError[] };

export const APP_NAME = /^[a-z0-9][a-z0-9-]*$/;
export const APP_NAME_MAX = 40;
export const CATEGORY = /^[a-z0-9][a-z0-9-]*$/;
export const CATEGORY_MAX = 32;
export const TAGS_MAX = 10;
export const DEFAULT_HEALTH_PATH = "/ui/health";

/** Names only an admin can use. */
export const RESERVED_NAMES: ReadonlySet<string> = new Set([
  "scope", "pylon", "sharkfin", "flow", "hive", "nexus", "combine", "allot", "armory", "voidable",
  "anvil", "adjutant", "workfort", "kazatronics", "admin", "api", "auth", "icons", "health",
  "catalog", "assets", "static",
]);

/**
 * The keys allowed in each object. Written out rather than read from the Proto
 * types, so a key that a later Proto version adds is refused until it is checked
 * below. icon_url, verification, entry_digest, release_artifacts and security_scan are missing on
 * purpose: Armory sets them itself. The keys of `app` are also what entry_digest covers.
 */
export const MANIFEST_KEYS = {
  app: [
    "id", "name", "label", "version", "tagline", "description", "category", "author", "license",
    "repo_url", "docs_url", "min_voidable_ui", "min_scope_version", "commands", "container",
    "tags",
  ],
  author: ["name", "url"],
  command: ["name", "description", "usage"],
  container: ["image", "platforms", "port", "health_path", "volumes", "env"],
  volume: ["name", "mount_path", "kind", "read_only", "required", "description"],
  env: ["name", "required", "default", "secret", "generate", "description"],
} as const;

/**
 * Characters that are invisible or change the reading direction: controls,
 * zero-width and bidi characters, blank "letters", line and paragraph
 * separators and lone surrogates. Not U+FE0F, which many emoji contain.
 */
export const HIDDEN =
  /(?!\uFE0F)[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

const HOST = String.raw`[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*(?::[0-9]+)?`;
const REPO_PART = String.raw`[a-z0-9]+(?:(?:\.|__?|-+)[a-z0-9]+)*`;
const IMAGE = new RegExp(
  String.raw`^(?:${HOST}/)?${REPO_PART}(?:/${REPO_PART})*:(?!latest@)[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}@sha256:[0-9a-f]{64}$`,
);
const PLATFORM = /^linux\/(?:386|amd64|arm|arm64|ppc64le|riscv64|s390x)(?:\/v[0-9]+)?$/;
/** https://semver.org, without a leading "v". */
export const SEMVER =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
/** The placeholders Scope fills in. It refuses to install an app with any other. */
const PLACEHOLDERS = /\$\{WORKFORT_OIDC_(?:ISSUER|AUDIENCE|JWKS_URL)\}/g;

export type Obj = Record<string, unknown>;

export interface TextRule {
  max: number;
  optional?: boolean;
  /** Allows line feeds. */
  multiline?: boolean;
  /** Returns what is wrong with a value, if anything. */
  check?: (value: string) => string | undefined;
}

export const matches = (pattern: RegExp) => (value: string) =>
  pattern.test(value) ? undefined : `must match ${pattern.source}`;

export const semver = (value: string) =>
  SEMVER.test(value) ? undefined : 'must be a semantic version, such as "0.1.0"';

export function httpsUrl(value: string): string | undefined {
  // The URL parser repairs a lot, such as "https:host" and backslashes, so the
  // text itself is checked too.
  if (!/^https:\/\/[^\s\\/?#][^\s\\]*$/.test(value) || !URL.canParse(value)) {
    return "must be an absolute https:// URL";
  }
  const { username, password, hostname } = new URL(value);
  if (username || password) return "must not contain a user name or password";
  return isPrivateHost(hostname) ? "must not lead to a private or local address" : undefined;
}

/** A scanner and every fort pull the image, so its registry must not be a host inside their network. */
function imageProblem(value: string): string | undefined {
  if (!IMAGE.test(value)) {
    return 'must be pinned as "<repo>:<tag>@sha256:<64 lowercase hex characters>", with a version tag other than "latest"';
  }
  const [first = "", ...path] = value.split("/");
  // Docker's rule for whether the first part is a registry or already the path.
  if (path.length === 0 || !/[.:]|^localhost$/i.test(first)) return undefined;
  const registry = `https://${first}`;
  return !URL.canParse(registry) || isPrivateHost(new URL(registry).hostname)
    ? "must not be in a registry at a private or local address"
    : undefined;
}

function healthPath(value: string): string | undefined {
  if (!value.startsWith("/")) return 'must start with "/"';
  return /\s/.test(value) ? "must not contain spaces" : undefined;
}

/** The path without empty and "." segments, so that "/data" and "//data/." are the same. */
const normalizePath = (path: string) =>
  "/" + path.split("/").filter((part) => part !== "" && part !== ".").join("/");

function mountPath(value: string): string | undefined {
  if (!value.startsWith("/")) return "must be an absolute path";
  if (value.split("/").includes("..")) return 'must not contain ".."';
  if (normalizePath(value) === "/") return 'must not be "/"';
  // Engines read "volume:path:options", so a ":" would smuggle in mount options.
  return value.includes(":") ? 'must not contain ":"' : undefined;
}

/** For messages: shows hidden characters as escapes and cuts long values. */
export const quote = (value: string) =>
  JSON.stringify(value.slice(0, 64)).replace(
    new RegExp(HIDDEN.source, "gu"),
    (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`,
  );

const isObj = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export class Checker {
  readonly errors: ManifestError[] = [];

  fail(path: string, message: string): void {
    this.errors.push({ path, message });
  }

  /** The value if it is an object. Unknown keys in it are errors. */
  object(value: unknown, path: string, keys: readonly string[]): Obj | undefined {
    if (!isObj(value)) {
      this.fail(path, value === undefined ? "is required" : "must be an object");
      return undefined;
    }
    for (const key of Object.keys(value)) {
      if (!keys.includes(key)) this.fail(path, `has an unknown key ${quote(key)}`);
    }
    return value;
  }

  /** The value of a valid text field. */
  text(obj: Obj, key: string, path: string, rule: TextRule): string | undefined {
    const value = obj[key];
    const at = join(path, key);
    if (value === undefined && rule.optional) return undefined;
    const problem =
      value === undefined ? "is required" : (textProblem(value, rule) ?? secretProblem(value as string));
    if (problem !== undefined) {
      this.fail(at, problem);
      return undefined;
    }
    return value as string;
  }

  boolean(obj: Obj, key: string, path: string): void {
    const value = obj[key];
    if (value !== undefined && typeof value !== "boolean") {
      this.fail(join(path, key), "must be true or false");
    }
  }

  /** The items of an optional list, or none after an error. */
  list(obj: Obj, key: string, path: string, max: number): unknown[] {
    const value = obj[key];
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      this.fail(join(path, key), "must be a list");
      return [];
    }
    if (value.length > max) {
      this.fail(join(path, key), `must have at most ${String(max)} entries`);
      return [];
    }
    return value;
  }

  unique(seen: Set<string>, value: string | undefined, path: string): void {
    if (value === undefined) return;
    if (seen.has(value)) this.fail(path, `${quote(value)} is used twice`);
    seen.add(value);
  }
}

export const join = (path: string, key: string) => (path ? `${path}.${key}` : key);

/** What is wrong with a text value, if anything. */
export function textProblem(value: unknown, rule: TextRule): string | undefined {
  if (typeof value !== "string") return "must be a string";
  if (!value.trim()) return "must not be empty";
  if (value.length > rule.max) return `must be at most ${String(rule.max)} characters`;
  if (HIDDEN.test(rule.multiline ? value.replaceAll("\n", "") : value)) {
    return "must not contain control, invisible or text direction characters";
  }
  return rule.check?.(value);
}

/** Tags look like the category, which counts as the first one: no tag repeats it. */
function checkTags(c: Checker, app: Obj): void {
  const seen = new Set<string>(typeof app.category === "string" ? [app.category] : []);
  c.list(app, "tags", "", TAGS_MAX).forEach((tag, i) => {
    const path = `tags[${String(i)}]`;
    const problem = textProblem(tag, { max: CATEGORY_MAX, check: matches(CATEGORY) });
    if (problem === undefined) c.unique(seen, tag as string, path);
    else c.fail(path, problem);
  });
}

function checkCommands(c: Checker, app: Obj): void {
  const names = new Set<string>();
  c.list(app, "commands", "", 16).forEach((entry, i) => {
    const path = `commands[${String(i)}]`;
    const command = c.object(entry, path, MANIFEST_KEYS.command);
    if (!command) return;
    const name = c.text(command, "name", path, { max: 32, check: matches(/^[a-z][a-z0-9-]{0,31}$/) });
    c.unique(names, name, `${path}.name`);
    c.text(command, "description", path, { max: 120 });
    c.text(command, "usage", path, { max: 120, optional: true });
  });
}

function checkVolumes(c: Checker, container: Obj): void {
  const names = new Set<string>();
  const mounts = new Set<string>();
  c.list(container, "volumes", "container", 16).forEach((entry, i) => {
    const path = `container.volumes[${String(i)}]`;
    const volume = c.object(entry, path, MANIFEST_KEYS.volume);
    if (!volume) return;
    const name = c.text(volume, "name", path, { max: 64, check: matches(/^[a-z0-9][a-z0-9_-]*$/) });
    c.unique(names, name, `${path}.name`);
    const mount = c.text(volume, "mount_path", path, { max: 256, check: mountPath });
    c.unique(mounts, mount && normalizePath(mount), `${path}.mount_path`);
    if (volume.kind !== "data" && volume.kind !== "bind") {
      c.fail(`${path}.kind`, 'must be "data" or "bind"');
    }
    c.boolean(volume, "read_only", path);
    c.boolean(volume, "required", path);
    c.text(volume, "description", path, { max: 240 });
  });
}

function checkEnv(c: Checker, container: Obj): void {
  const names = new Set<string>();
  c.list(container, "env", "container", 64).forEach((entry, i) => {
    const path = `container.env[${String(i)}]`;
    const env = c.object(entry, path, MANIFEST_KEYS.env);
    if (!env) return;
    const name = c.text(env, "name", path, { max: 128, check: matches(/^[A-Za-z_][A-Za-z0-9_]*$/) });
    c.unique(names, name, `${path}.name`);
    c.boolean(env, "required", path);
    c.boolean(env, "secret", path);
    if (env.generate !== undefined && env.generate !== "random32") {
      c.fail(`${path}.generate`, 'must be "random32"');
    }
    if (env.secret === true && env.default !== undefined) {
      c.fail(`${path}.default`, "is not allowed on a secret variable");
    } else if (
      name !== undefined && isSecretName(name) && typeof env.default === "string" &&
      env.default.replace(PLACEHOLDERS, "").trim() !== ""
    ) {
      c.fail(`${path}.default`, "is not allowed on a variable that holds a password, key or token");
    } else if (env.default !== "") {
      c.text(env, "default", path, {
        max: 1024,
        optional: true,
        check: (value) =>
          value.replace(PLACEHOLDERS, "").includes("${WORKFORT_")
            ? "has an unknown ${WORKFORT_...} placeholder"
            : undefined,
      });
    }
    c.text(env, "description", path, { max: 240 });
  });
}

function checkContainer(c: Checker, app: Obj): void {
  const container = c.object(app.container, "container", MANIFEST_KEYS.container);
  if (!container) return;
  c.text(container, "image", "container", {
    max: 512,
    check: imageProblem,
  });

  const platforms = c.list(container, "platforms", "container", 16);
  if (container.platforms === undefined || (Array.isArray(container.platforms) && container.platforms.length === 0)) {
    c.fail("container.platforms", "must have at least one entry");
  }
  const seen = new Set<string>();
  platforms.forEach((platform, i) => {
    const path = `container.platforms[${String(i)}]`;
    if (typeof platform === "string" && PLATFORM.test(platform)) c.unique(seen, platform, path);
    else c.fail(path, 'must be a Linux platform, such as "linux/amd64"');
  });

  const { port } = container;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    c.fail("container.port", "must be an integer from 1 to 65535");
  }
  c.text(container, "health_path", "container", { max: 256, optional: true, check: healthPath });
  checkVolumes(c, container);
  checkEnv(c, container);
}

/** Checks what the entries of apps and of workflows both have. `reserved` are the names that are refused. */
export function checkListing(c: Checker, app: Obj, reserved: ReadonlySet<string>): void {
  const name = c.text(app, "name", "", { max: APP_NAME_MAX, check: matches(APP_NAME) });
  if (app.id !== app.name) c.fail("id", "must be the same as name");
  if (name !== undefined && reserved.has(name)) {
    c.fail("name", `${quote(name)} is reserved`);
  }
  c.text(app, "label", "", { max: 64 });
  c.text(app, "version", "", { max: 40, check: semver });
  c.text(app, "tagline", "", { max: 140 });
  c.text(app, "description", "", { max: 2000, multiline: true });
  c.text(app, "category", "", { max: CATEGORY_MAX, check: matches(CATEGORY) });
  checkTags(c, app);
  const author = c.object(app.author, "author", MANIFEST_KEYS.author);
  if (author) {
    c.text(author, "name", "author", { max: 80 });
    c.text(author, "url", "author", { max: 512, optional: true, check: httpsUrl });
  }
  c.text(app, "license", "", { max: 64 });
  c.text(app, "repo_url", "", { max: 512, optional: true, check: httpsUrl });
  c.text(app, "docs_url", "", { max: 512, optional: true, check: httpsUrl });
}

/**
 * Checks a publisher's app manifest and reports every problem in it. The app it
 * returns has no icon_url, no verification, no entry_digest, no
 * release_artifacts and no security_scan.
 */
export function validateManifest(
  input: unknown,
  { allowReserved = false }: { /** For admins only. */ allowReserved?: boolean } = {},
): ManifestResult {
  const c = new Checker();
  const app = c.object(input, "", [...MANIFEST_KEYS.app, "icon_url", "verification", "entry_digest", "release_artifacts", "security_scan"]);
  if (!app) return { ok: false, errors: c.errors };
  if (app.icon_url !== undefined) {
    c.fail("icon_url", "is not accepted: upload an icon instead");
  }
  // Whatever their value: ProtoJSON would read null as absent.
  for (const key of ["verification", "entry_digest", "release_artifacts", "security_scan"]) {
    if (Object.hasOwn(app, key)) c.fail(key, "is not accepted: this field is set automatically");
  }

  checkListing(c, app, allowReserved ? new Set() : RESERVED_NAMES);
  c.text(app, "min_voidable_ui", "", { max: 40, optional: true, check: semver });
  c.text(app, "min_scope_version", "", { max: 40, optional: true, check: semver });
  checkCommands(c, app);
  checkContainer(c, app);
  if (c.errors.length > 0) return { ok: false, errors: c.errors };

  const message = fromJson(CatalogAppSchema, app as JsonValue);
  if (message.container) message.container.healthPath ||= DEFAULT_HEALTH_PATH;
  return { ok: true, app: message };
}
