// SPDX-License-Identifier: Apache-2.0
// The contract vectors of Work-Fort/Proto for workflows, copied unchanged from
// contract-tests/. Their descriptions say how to read them.
import type { JsonObject, JsonValue } from "@bufbuild/protobuf";
import catalog from "./proto_armory_workflows_v1.json";
import imports from "./proto_flow_template_import_v1.json";
import { jcs } from "../../src/worker/entry-digest";

export const bundleVectors = imports as unknown as {
  reserved_fields: string[];
  bundles: { id: string; bundle: JsonObject; canonical: string; bundle_digest: string; bundle_size_bytes: number }[];
  refused_bytes: { id: string; why: string; bytes: string }[];
  invalid_bundles: { id: string; path: (string | number)[]; value?: JsonValue; location: string }[];
  responses: { id: string; body: { summary: { capabilities: { effect: string }[]; prompts: { text: string }[] } } }[];
};

export const workflowVectors = catalog as unknown as {
  manifest_keys: { workflow: string[]; author: string[]; preview_asset: string[] };
  armory_keys: { workflow: string[]; preview_asset: string[] };
  entries: { id: string; published: JsonObject; canonical: string; entry_digest: string; same_as?: string; same?: boolean }[];
  catalogs: { id: string; body: JsonObject }[];
  responses: { id: string; type: string; body: JsonObject }[];
};

const vector = (id: string) => {
  const found = bundleVectors.bundles.find((bundle) => bundle.id === id);
  if (!found) throw new Error(`no bundle ${id}`);
  return found;
};

/** The smallest bundle, and one with every part. */
export const minimalBundle = vector("minimal");
export const fullBundle = vector("release-approval");

/** The file of the full bundle with another value at a path, or without one. */
export function bundleWith(path: readonly (string | number)[], value?: JsonValue): string {
  const bundle = structuredClone(fullBundle.bundle);
  const parent = path.slice(0, -1).reduce<JsonValue>((at, key) => (at as JsonObject)[key] as JsonValue, bundle) as JsonObject;
  const key = path.at(-1) as string;
  if (value === undefined) Reflect.deleteProperty(parent, key);
  else parent[key] = value;
  return jcs(bundle);
}

/** What a publisher writes about a workflow. */
export const exampleWorkflow = (name = "purchases", change: JsonObject = {}): JsonObject => ({
  id: name,
  name,
  label: "Purchases",
  version: "0.1.0",
  tagline: "Ask for something to buy, decide, keep an eye on the budget",
  description: "Requests go to a manager.\n\nThen they are ordered.",
  category: "finance",
  author: { name: "Example Org", url: "https://example.org" },
  license: "Apache-2.0",
  tags: ["approvals", "budget"],
  min_flow_version: "0.210.0",
  ...change,
});
