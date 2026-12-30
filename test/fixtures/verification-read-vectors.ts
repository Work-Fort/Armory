// SPDX-License-Identifier: Apache-2.0
// The contract vectors of Work-Fort/Proto v0.161.0, copied unchanged from
// contract-tests/armory_verification_read_v1.json. Their description says how to read them.
import type { JsonObject, JsonValue } from "@bufbuild/protobuf";
import type { VectorBinding } from "./bound-evidence-vectors";
import json from "./armory_verification_read_v1.json";

/** A stored result with what Armory takes from its report. */
export interface StoredRecord {
  id: string;
  submission_id: string;
  submission_revision_id: string;
  revision: number;
  run_id: string;
  attempt_id: string;
  report_type: string;
  report_digest: string;
  report_text?: string;
  outcome: string;
  shell_channel: string;
  shell_version: string;
  shell_digest: string;
  suite_version: string;
  suite_digest: string;
  platform: string;
  platform_manifest_digest: string;
  journeys_digest?: string | null;
  fixtures_digest?: string | null;
  created_at: string;
  missing_coverage: { check: string; detail: string }[];
  findings: string[];
  shared_packages: { name: string; loaded: string[] }[];
}

export interface ReadRequest {
  id: string;
  caller: number | null;
  credential?: string;
  method: string;
  path: string;
  origin?: string;
  body?: string;
  status: number;
  code?: string;
  response?: JsonObject;
}
export interface ReadView {
  id: string;
  view: string;
  caller: number;
  submission_id: string;
  verifications: string[];
}
type ReadStep =
  | ReadRequest
  | ReadView
  | { id: string; transfer: { app_id: string; owner: number } }
  | { id: string; follow: string; now: string; works: boolean };

interface ReadVectors {
  report_texts: Record<string, string>;
  base_record: Partial<StoredRecord>;
  reads: {
    state: {
      origin: string;
      default_limit: number;
      admins: number[];
      blocked: number[];
      apps: { id: string; owner: number; published_revision_id: string }[];
      submissions: { id: string; app_id: string; submitter: number; status: string; revision: number }[];
      records: Partial<StoredRecord>[];
      bindings: (VectorBinding & { run_id: string; attempt_id: string })[];
    };
    steps: ReadStep[];
  };
  comparisons: {
    id: string;
    revision: number;
    platforms: string[];
    records: Partial<StoredRecord>[];
    verifications: string[];
    comparisons: { candidate: string; baseline?: string; result: string }[];
    warnings: { code: string; platform: string }[];
    review?: JsonObject;
  }[];
  regressions: {
    apps: { id: string; status: string; published_revision_id: string }[];
    records: Partial<StoredRecord>[];
    queries: { id: string; query: string; response: JsonObject }[];
  };
  catalog: {
    published_revision_id: string;
    version: number;
    suites: { digest: string; shared_packages: string[] }[];
    steps: {
      id: string;
      record?: Partial<StoredRecord>;
      retry?: string;
      publish?: { submission_id: string; revision_id: string };
      delist?: boolean;
      verification: JsonValue;
      version: number;
    }[];
    semantic_versions: { valid: string[]; invalid: string[] };
  };
  manifests: {
    manifest_text: string;
    manifest_digest: string;
    published: JsonObject;
    inputs: { id: string; request: string; app: JsonObject; status: number; code?: string }[];
  };
  scope_catalog: { with: JsonObject; without: JsonObject };
}

export const readVectors = json as unknown as ReadVectors;

export const storedRecord = (record: Partial<StoredRecord>) => ({ ...readVectors.base_record, ...record }) as StoredRecord;
