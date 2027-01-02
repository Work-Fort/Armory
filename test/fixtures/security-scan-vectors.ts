// SPDX-License-Identifier: Apache-2.0
// The contract vectors of Work-Fort/Proto v0.218.0, copied unchanged from
// contract-tests/armory_security_scan_v1.json. Their description says how to read them.
import type { JsonObject } from "@bufbuild/protobuf";
import type { Change } from "./verification-vectors";
import json from "./proto_armory_security_scan_v1.json";

export interface ScanSubmission {
  id: string;
  revision: number;
  status: string;
  target_kind: string;
  entry_digest: string;
}

interface Waiver { entry_digest: string; disclosure: string }

export const scanVectors = json as unknown as {
  now: string;
  policies: JsonObject;
  base_reports: Record<string, JsonObject>;
  report_cases: { id: string; base: string; changes: Change[]; valid: boolean; status: string | null }[];
  encodings: { id: string; base: string; replace?: string; with?: string; with_hex?: string; prefix_hex?: string }[];
  report_texts: Record<string, string>;
  ingest: {
    submissions: ScanSubmission[];
    steps: {
      id: string;
      submission?: ScanSubmission;
      report_text?: string;
      report_size?: number;
      request?: JsonObject;
      status?: number;
      code?: string;
      record?: JsonObject;
    }[];
  };
  supersession: { id: string; input: JsonObject; records: Record<string, string | number>[]; current: string | null }[];
  summaries: { id: string; report_text: string; waiver?: Waiver; advisory?: JsonObject; security_scan: JsonObject }[];
  catalogs: { id: string; body: { apps: JsonObject[]; workflows: JsonObject[] } }[];
};

/** The policies of the vectors, without the one that Armory has itself. */
export const morePolicies = JSON.stringify(Object.fromEntries(Object.entries(scanVectors.policies).filter(([version]) => version !== "1.0.0")));
