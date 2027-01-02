// SPDX-License-Identifier: Apache-2.0
// Publishing versions of an app and finding problems in them later, for the tests of advisories.
import type { JsonObject } from "@bufbuild/protobuf";
import { expect } from "vitest";
import { exampleManifest } from "../fixtures/example-app";
import { send } from "./client";
import { ago, appReport, finding, found, postScan, type Report } from "./scans";
import { post, publisher, read } from "./workflows";

export const APP = "example-app";
const MINUTE = 60_000;

/** A digest that one character tells apart. */
export const sha = (seed: string) => `sha256:${seed.repeat(64)}`;

/** A version whose image is made of `seed`. */
export function appOf(version: string, seed: string, name = APP) {
  const app = { ...exampleManifest(name), version };
  app.container.image = `ghcr.io/example-org/${name}:${version}@${sha(seed)}`;
  return app;
}

/** A report about it that was made `minutes` ago. */
export const reportOf = (id: string, app: ReturnType<typeof appOf>, minutes: number, change: JsonObject = {}): Promise<Report> =>
  appReport(id, app, {
    content_digests: [{ kind: "image_index", digest: `sha256:${app.container.image.split("sha256:")[1] ?? ""}` }],
    platform_digests: [{ platform: "linux/amd64", platform_manifest_digest: sha("d") }, { platform: "linux/arm64", platform_manifest_digest: sha("e") }],
    db_version: ago((minutes + 5) * MINUTE), scanned_at: ago(minutes * MINUTE), ...change,
  });

export interface PublishedRelease { id: string; app: ReturnType<typeof appOf>; entry_digest: string }

/** Publishes a version with a clean scan that was made `minutes` ago. */
export async function release(version: string, seed: string, minutes = 60, { name = APP, token = publisher } = {}): Promise<PublishedRelease> {
  const app = appOf(version, seed, name);
  const response = await send("/api/v1/submissions", { method: "POST", token, json: { app } });
  expect(response.status, await response.clone().text()).toBe(201);
  const { id } = (await response.json<{ submission: { id: string } }>()).submission;
  const report = await reportOf(id, app, minutes);
  expect((await postScan(report)).status).toBe(201);
  expect((await post(`submissions/${id}/approve`, { revision: 1 })).status).toBe(200);
  return { id, app, entry_digest: report.entry_digest as string };
}

export const critical = (code = "CVE-2027-0001", change: JsonObject = {}) =>
  finding("CRITICAL", { code, summary: "openssl lets a remote caller run code.", remediation: "Update it.", ...change });

/** A scan of a published version that finds something, or nothing. */
export async function rescan({ id, app }: PublishedRelease, minutes: number, findings: JsonObject[], bindings: Partial<Cloudflare.Env> = {}) {
  const response = await postScan(await reportOf(id, app, minutes, found(...findings)), {}, { bindings });
  expect(response.status, await response.clone().text()).toBe(201);
}

export interface FeedEntry extends JsonObject {
  advisory_id: string;
  advisory_version: number;
  status: string;
  affected_entry_digests: string[];
  affected_content_digests: string[];
}
export const feed = async () => (await read("/advisories.json")).json<{ schema_version: number; generated_at: string; advisories: FeedEntry[] }>();
