// SPDX-License-Identifier: Apache-2.0
// The golden entries of Armory, which Starport tests against too, and the contract
// vectors of Work-Fort/Proto, copied unchanged from
// contract-tests/armory_catalog_entry_v1.json. Their descriptions say how to read them.
import type { JsonObject } from "@bufbuild/protobuf";
import golden from "./armory_catalog_entry_v1.json";
import contract from "./proto_armory_catalog_entry_v1.json";

export interface GoldenEntry {
  id: string;
  /** The app as the public API writes it. */
  app: JsonObject;
  canonical: string;
  entry_digest: string;
}

export const goldenEntries = golden as unknown as {
  standard_app: GoldenEntry;
  verification_invariance: GoldenEntry[];
  manifest_mutations: GoldenEntry[];
  endpoint_samples: { catalog: JsonObject; list_apps_response: JsonObject; get_app_response: JsonObject };
};

export const contractEntries = contract as unknown as {
  entries: { id: string; published: JsonObject; canonical: string; entry_digest: string }[];
  inputs: { id: string; request: string; app: JsonObject; status: number; code?: string }[];
};

/** The app as its publisher hands it in. */
export function manifestOf(app: JsonObject): JsonObject {
  const added = ["icon_url", "verification", "entry_digest", "release_artifacts"];
  return Object.fromEntries(Object.entries(app).filter(([key]) => !added.includes(key)));
}
