// SPDX-License-Identifier: Apache-2.0
// The manifest while a publisher edits it: the JSON of a CatalogApp, whose
// values may still be missing or wrong.
import type { JsonValue } from "@bufbuild/protobuf";
import { CatalogAppSchema, toWireJson, type CatalogApp } from "@workfort/proto";
import { MANIFEST_KEYS, validateManifest } from "../../../src/worker/manifest";
import { imageOwner } from "../../../src/worker/review";

export type Item = Record<string, string | boolean | undefined>;

export interface Draft {
  /** The text fields by their path, such as "author.name". The tags are one text, with commas between them. */
  text: Record<string, string>;
  platforms: string[];
  commands: Item[];
  volumes: Item[];
  env: Item[];
}

export type ItemList = "commands" | "volumes" | "env";

/** The text fields, in the order of the JSON. */
const APP_TEXT = [
  "name", "label", "version", "tagline", "description", "category", "license", "repo_url", "docs_url",
  "min_voidable_ui", "min_scope_version",
] as const;
const FLAGS = new Set(["read_only", "required", "secret"]);

export const COMMON_PLATFORMS = ["linux/amd64", "linux/arm64"];

export const emptyDraft = (): Draft => ({
  text: { version: "0.1.0", "container.port": "8080", "container.health_path": "/ui/health" },
  platforms: ["linux/amd64"],
  commands: [],
  volumes: [],
  env: [],
});

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const objectOf = (value: unknown) => (isObject(value) ? value : {});
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function itemsOf(value: unknown, keys: readonly string[]): Item[] {
  return listOf(value).filter(isObject).map((item) =>
    Object.fromEntries(
      keys.flatMap((key) => {
        const field = item[key];
        return typeof field === (FLAGS.has(key) ? "boolean" : "string") ? [[key, field as string | boolean]] : [];
      }),
    ),
  );
}

/** Reads any JSON into the editor. What the editor has no field for is left out. */
export function draftFrom(json: unknown): Draft {
  const app = objectOf(json);
  const [author, container] = [objectOf(app.author), objectOf(app.container)];
  const text: Record<string, string> = {};
  const read = (path: string, value: unknown) => {
    if (typeof value === "string" || typeof value === "number") text[path] = String(value);
  };
  for (const key of APP_TEXT) read(key, app[key]);
  for (const key of MANIFEST_KEYS.author) read(`author.${key}`, author[key]);
  for (const key of ["image", "port", "health_path"]) read(`container.${key}`, container[key]);
  const tags = listOf(app.tags).filter((item) => typeof item === "string");
  if (tags.length > 0) text.tags = tags.join(", ");
  return {
    text,
    platforms: listOf(container.platforms).filter((item) => typeof item === "string"),
    commands: itemsOf(app.commands, MANIFEST_KEYS.command),
    volumes: itemsOf(container.volumes, MANIFEST_KEYS.volume),
    env: itemsOf(container.env, MANIFEST_KEYS.env),
  };
}

export const draftFromApp = (app: CatalogApp) => draftFrom(toWireJson(CatalogAppSchema, app));

/** The manifest to send. Empty fields are left out, and the ID always follows the name. */
export function manifestOf({ text, platforms, commands, volumes, env }: Draft): Record<string, JsonValue> {
  const set = (path: string) => {
    const value = text[path]?.trim();
    return value ? { [path.slice(path.lastIndexOf(".") + 1)]: value } : {};
  };
  const items = (list: Item[], keep: string[] = []) =>
    list.map(
      (item) =>
        Object.fromEntries(
          Object.entries(item).filter(([key, value]) => value !== undefined && (value !== "" || keep.includes(key))),
        ) as Record<string, string | boolean>,
    );
  const tags = (text.tags ?? "").split(",").map((tag) => tag.trim()).filter((tag) => tag !== "");
  const port = text["container.port"]?.trim() ?? "";
  return {
    ...(text.name?.trim() ? { id: text.name.trim() } : {}),
    ...Object.assign({}, ...APP_TEXT.map(set)) as Record<string, string>,
    ...(tags.length > 0 ? { tags } : {}),
    author: { ...set("author.name"), ...set("author.url") },
    ...(commands.length > 0 ? { commands: items(commands) } : {}),
    container: {
      ...set("container.image"),
      platforms,
      ...(port ? { port: /^\d+$/.test(port) ? Number(port) : port } : {}),
      ...set("container.health_path"),
      volumes: items(volumes),
      // An empty default is a value: the variable is set, but empty.
      env: items(env, ["default"]),
    },
  };
}

/** The server's own checks. The messages by the path of their field. */
export function draftProblems(draft: Draft, options: { allowReserved: boolean }): Map<string, string> {
  const result = validateManifest(manifestOf(draft), options);
  return result.ok ? new Map<string, string>() : problemsByPath(result.errors);
}

export function problemsByPath(errors: readonly { path: string; message: string }[]): Map<string, string> {
  const problems = new Map<string, string>();
  // The ID follows the name, so the name's own problem says it all.
  for (const { path, message } of errors) if (path !== "id" && !problems.has(path)) problems.set(path, message);
  return problems;
}

export type Imported =
  | { ok: false; message: string }
  | { ok: true; draft: Draft; label: string; problems: Map<string, string>; droppedIcon: boolean };

/** Reads a pasted or chosen manifest file. */
export function importManifest(source: string, options: { allowReserved: boolean }): Imported {
  let json: unknown;
  try {
    json = JSON.parse(source);
  } catch (error) {
    return { ok: false, message: `This is not valid JSON: ${error instanceof Error ? error.message : "unknown error"}` };
  }
  if (!isObject(json)) return { ok: false, message: "The manifest must be a JSON object." };
  if (Array.isArray(json.apps)) return { ok: false, message: "This is a whole catalog. Paste one of its apps." };
  // Published apps have the icon's URL, but a submission names the uploaded icon. They
  // also have a digest, and maybe release artifacts and a security scan, which only Armory writes.
  const { icon_url: icon, ...manifest } = json;
  delete manifest.entry_digest;
  delete manifest.release_artifacts;
  delete manifest.security_scan;
  const result = validateManifest(manifest, options);
  return {
    ok: true,
    draft: draftFrom(manifest),
    label: typeof json.label === "string" ? json.label : "",
    problems: result.ok ? new Map<string, string>() : problemsByPath(result.errors),
    droppedIcon: icon !== undefined,
  };
}

/** Explains what an image reference still lacks, or whose it seems to be. */
export function imageAdvice(image: string, login: string): { ok: boolean; text: string } | undefined {
  if (!image) return undefined;
  const [reference = "", digest] = image.split("@");
  const tag = /:([^/:]+)$/.exec(reference)?.[1];
  if (tag === undefined) return { ok: false, text: "Add a version tag, such as :1.0.0" };
  if (tag === "latest") return { ok: false, text: 'Use a version tag. "latest" can change at any time' };
  if (digest === undefined) {
    return { ok: false, text: `Add the digest. This command shows it: docker buildx imagetools inspect ${reference}` };
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    return { ok: false, text: "The digest must be sha256: and 64 lowercase hex characters" };
  }
  const owner = imageOwner(image);
  // Without a GitHub name there is nothing to compare with.
  if (login && owner?.toLowerCase() !== login.toLowerCase()) {
    return {
      ok: false,
      text: `The image is not under your GitHub name, ${login}.`,
    };
  }
  return { ok: true, text: "Pinned to a tag and a digest" };
}
