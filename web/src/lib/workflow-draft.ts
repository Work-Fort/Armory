// SPDX-License-Identifier: Apache-2.0
// The entry of a workflow while a publisher edits it, and its bundle.
import type { JsonObject, JsonValue } from "@bufbuild/protobuf";
import { CatalogWorkflowSchema, toWireJson, type CatalogWorkflow, type WorkflowBundle } from "@workfort/proto";
import { readBundle } from "../../../src/worker/workflow-bundle";
import { validateWorkflow } from "../../../src/worker/workflow-manifest";
import { problemsByPath } from "./draft";

export interface WorkflowDraft {
  /** The text fields by their path, such as "author.name". The tags are one text, with commas between them. */
  text: Record<string, string>;
  /** The form has no field for the pictures, so an edit keeps those that there are. */
  pictures: JsonValue[];
  /** The exact text of the file. */
  bundle?: string;
}

const TEXT = [
  "name", "label", "version", "tagline", "description", "category", "license", "repo_url", "docs_url", "min_flow_version",
] as const;
const AUTHOR = ["name", "url"] as const;

export const emptyWorkflow = (): WorkflowDraft => ({ text: { version: "0.1.0" }, pictures: [] });

/** The draft of a submitted workflow. */
export function draftFromWorkflow(submitted: CatalogWorkflow, bundle: string | undefined): WorkflowDraft {
  const workflow = toWireJson(CatalogWorkflowSchema, submitted) as JsonObject;
  const text: Record<string, string> = {};
  const read = (path: string, value: JsonValue | undefined) => {
    if (typeof value === "string") text[path] = value;
  };
  for (const key of TEXT) read(key, workflow[key]);
  for (const key of AUTHOR) read(`author.${key}`, (workflow.author as JsonObject | undefined)?.[key]);
  read("tags", ((workflow.tags as string[] | undefined) ?? []).join(", "));
  const pictures = ((workflow.preview_assets as { digest: string; alt: string }[] | undefined) ?? []).map(({ digest, alt }) => ({ digest, alt }));
  return { text, pictures, ...(bundle === undefined ? {} : { bundle }) };
}

/** The entry to send. Empty fields are left out, and the ID always follows the name. */
export function entryOf({ text, pictures }: WorkflowDraft): JsonObject {
  const set = (path: string): JsonObject => {
    const value = text[path]?.trim();
    return value ? { [path.slice(path.lastIndexOf(".") + 1)]: value } : {};
  };
  const tags = (text.tags ?? "").split(",").map((tag) => tag.trim()).filter((tag) => tag !== "");
  const id = text.name?.trim();
  return {
    ...(id ? { id } : {}),
    ...TEXT.reduce<JsonObject>((entry, key) => ({ ...entry, ...set(key) }), {}),
    ...(tags.length > 0 ? { tags } : {}),
    author: { ...set("author.name"), ...set("author.url") },
    ...(pictures.length > 0 ? { preview_assets: pictures } : {}),
  };
}

/** The server's own checks of the entry and of the file. The messages by the path of their field. */
export function checkWorkflow(draft: WorkflowDraft, options: { allowReserved: boolean }): {
  problems: Map<string, string>;
  bundle?: WorkflowBundle;
} {
  const entry = validateWorkflow(entryOf(draft), options);
  const problems = entry.ok ? new Map<string, string>() : problemsByPath(entry.errors);
  if (draft.bundle === undefined) {
    problems.set("bundle", "is required");
    return { problems };
  }
  const file = readBundle(draft.bundle);
  if (file.ok) return { problems, bundle: file.bundle };
  for (const [path, message] of problemsByPath(file.errors)) problems.set(path ? `bundle.${path}` : "bundle", message);
  return { problems };
}
