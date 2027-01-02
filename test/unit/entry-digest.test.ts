// SPDX-License-Identifier: Apache-2.0
import { fromJson, toJson } from "@bufbuild/protobuf";
import {
  CatalogAppSchema, CatalogSchema, GetAppResponseSchema, ListAppsResponseSchema,
} from "@workfort/proto";
import { describe, expect, it } from "vitest";
import { canonicalEntry, entryDigest } from "../../src/worker/entry-digest";
import { validateManifest } from "../../src/worker/manifest";
import { WRITE_OPTIONS } from "../../src/worker/wire";
import { contractEntries, goldenEntries, manifestOf } from "../fixtures/catalog-entry-vectors";

const { standard_app: standard, verification_invariance: verified, manifest_mutations: mutations, endpoint_samples: samples } =
  goldenEntries;

describe("entry_digest_matches_jcs_golden_fixtures", () => {
  it.each([standard, ...verified, ...mutations])("Armory: $id", async ({ app, canonical, entry_digest }) => {
    const message = fromJson(CatalogAppSchema, app);
    // The entry is one that Armory writes, from a manifest that it accepts.
    expect(toJson(CatalogAppSchema, message, WRITE_OPTIONS)).toEqual(app);
    expect(validateManifest(manifestOf(app))).toMatchObject({ ok: true });
    expect(canonicalEntry(message)).toBe(canonical);
    expect(await entryDigest(message)).toBe(entry_digest);
    expect(app.entry_digest).toBe(entry_digest);
  });

  it.each(contractEntries.entries)("Proto: $id", async ({ published, canonical, entry_digest }) => {
    const message = fromJson(CatalogAppSchema, published);
    expect(canonicalEntry(message)).toBe(canonical);
    expect(await entryDigest(message)).toBe(entry_digest);
  });

  it("have one digest for every verification and another for every manifest", () => {
    expect(new Set([standard, ...verified].map((entry) => entry.entry_digest)).size).toBe(1);
    expect(new Set(verified.map(({ app }) => JSON.stringify(app.verification))).size).toBe(verified.length);
    expect(new Set([standard, ...mutations].map((entry) => entry.entry_digest)).size).toBe(1 + mutations.length);
  });

  it("entry_digest_unchanged_for_apps_without_tags_and_changes_when_tags_change", async () => {
    const digestOf = (tags?: string[]) =>
      entryDigest(fromJson(CatalogAppSchema, { ...manifestOf(standard.app), ...(tags && { tags }) }));
    // The golden digest is from before there were tags.
    const untagged = manifestOf(standard.app);
    delete untagged.tags;
    expect(await entryDigest(fromJson(CatalogAppSchema, untagged))).toBe(standard.entry_digest);
    expect(await digestOf([])).toBe(standard.entry_digest);
    const tagged = await Promise.all([["chat", "matrix"], ["matrix", "chat"], ["chat", "agents"], ["chat"]].map(digestOf));
    expect(new Set([standard.entry_digest, ...tagged]).size).toBe(5);
    expect(await digestOf(["chat", "matrix"])).toBe(tagged[0]);
  });

  it("have samples of every public answer", () => {
    // The sample is from before there were workflows, which are beside the apps.
    expect(toJson(CatalogSchema, fromJson(CatalogSchema, samples.catalog), WRITE_OPTIONS)).toEqual({ ...samples.catalog, workflows: [] });
    expect(toJson(ListAppsResponseSchema, fromJson(ListAppsResponseSchema, samples.list_apps_response), WRITE_OPTIONS))
      .toEqual(samples.list_apps_response);
    expect(toJson(GetAppResponseSchema, fromJson(GetAppResponseSchema, samples.get_app_response), WRITE_OPTIONS))
      .toEqual(samples.get_app_response);
  });
});
