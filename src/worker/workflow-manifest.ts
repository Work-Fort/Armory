// SPDX-License-Identifier: Apache-2.0
// The entry of a workflow: what its publisher writes about it, and what Armory adds.
import { toJson, type JsonObject } from "@bufbuild/protobuf";
import { CatalogWorkflowSchema, type CatalogWorkflow } from "@workfort/proto";
import { jcs } from "./entry-digest";
import { Checker, checkListing, matches, RESERVED_NAMES, semver, type ManifestError } from "./manifest";
import { secretProblem } from "./secrets";
import { sha256Hex, WRITE_OPTIONS } from "./wire";

export const PICTURES_MAX = 8;

/** As MANIFEST_KEYS, and for the same reason. */
export const WORKFLOW_KEYS = [
  "id", "name", "label", "version", "tagline", "description", "category", "author", "license", "repo_url", "docs_url",
  "tags", "min_flow_version", "preview_assets",
] as const;
const PICTURE_KEYS = ["digest", "alt"] as const;
/** What Armory writes itself. */
export const ARMORY_KEYS = [
  "icon_url", "bundle_digest", "bundle_size_bytes", "bundle_url", "preview_summary", "entry_digest", "security_scan",
] as const;

/** "sha256" is the start of the address of every bundle. */
const RESERVED: ReadonlySet<string> = new Set([...RESERVED_NAMES, "sha256"]);
const DIGEST = /^sha256:[0-9a-f]{64}$/;

export interface Picture {
  digest: string;
  alt: string;
}

/** The entry as its publisher writes it: the keys of WORKFLOW_KEYS, checked. */
export type WorkflowManifest = JsonObject & { id: string; version: string; preview_assets?: (JsonObject & Picture)[] };

export type WorkflowManifestResult = { ok: true; workflow: WorkflowManifest } | { ok: false; errors: ManifestError[] };

/** Checks what a publisher writes about a workflow and reports every problem in it. */
export function validateWorkflow(input: unknown, { allowReserved = false }: { allowReserved?: boolean } = {}): WorkflowManifestResult {
  const c = new Checker();
  const workflow = c.object(input, "", [...WORKFLOW_KEYS, ...ARMORY_KEYS]);
  if (!workflow) return { ok: false, errors: c.errors };
  for (const key of ARMORY_KEYS) {
    if (Object.hasOwn(workflow, key)) c.fail(key, "is not accepted: this field is set automatically");
  }
  checkListing(c, workflow, allowReserved ? new Set(["sha256"]) : RESERVED);
  c.text(workflow, "min_flow_version", "", { max: 40, optional: true, check: semver });
  const pictures = new Set<string>();
  c.list(workflow, "preview_assets", "", PICTURES_MAX).forEach((entry, i) => {
    const path = `preview_assets[${String(i)}]`;
    const picture = c.object(entry, path, PICTURE_KEYS);
    if (!picture) return;
    c.unique(pictures, c.text(picture, "digest", path, { max: 71, check: matches(DIGEST) }), `${path}.digest`);
    c.text(picture, "alt", path, { max: 240 });
  });
  const problem = secretProblem(JSON.stringify(workflow));
  if (problem !== undefined) c.fail("", problem);
  return c.errors.length > 0 ? { ok: false, errors: c.errors } : { ok: true, workflow: workflow as WorkflowManifest };
}

/** What entry_digest covers, as catalog.proto says. It can never change. */
const DIGEST_KEYS: ReadonlySet<string> = new Set([...WORKFLOW_KEYS, "bundle_digest", "bundle_size_bytes"]);
const isEmptyList = (value: unknown) => Array.isArray(value) && value.length === 0;

/** The text that is hashed. Unlike in the digest of an app, every empty list is left out. */
export function canonicalWorkflow(workflow: CatalogWorkflow): string {
  const written = toJson(CatalogWorkflowSchema, workflow, WRITE_OPTIONS) as JsonObject;
  const hashed = Object.fromEntries(
    Object.entries(written).filter(([key, value]) => DIGEST_KEYS.has(key) && !isEmptyList(value)),
  );
  if (hashed.preview_assets !== undefined) {
    hashed.preview_assets = workflow.previewAssets.map(({ digest, mediaType, alt }) => ({ digest, media_type: mediaType, alt }));
  }
  return jcs(hashed);
}

export const workflowDigest = async (workflow: CatalogWorkflow) => `sha256:${await sha256Hex(canonicalWorkflow(workflow))}`;
