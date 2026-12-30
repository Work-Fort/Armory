// SPDX-License-Identifier: Apache-2.0
// The contract vectors of Work-Fort/Proto v0.155.0, copied unchanged from
// contract-tests/scope_microfrontend_verification.json. Their description says how to read them.
import type { JsonObject, JsonValue } from "@bufbuild/protobuf";
import json from "./scope_microfrontend_verification.json";

export interface VectorSubmission {
  id: string;
  revision: number;
  status: string;
  image: string;
  manifest: string;
}

export interface Change {
  path: (string | number)[];
  value?: JsonValue;
}

interface Vectors {
  suites: { id: string; valid: boolean; suite: JsonObject }[];
  base_report: JsonObject;
  reports: { id: string; valid: boolean; outcome: string | null; changes: Change[] }[];
  report_texts: Record<string, string>;
  ingest: {
    submissions: VectorSubmission[];
    steps: {
      id: string;
      submission?: VectorSubmission;
      report_text?: string;
      report_insert?: { after: string; hex: string };
      report_size?: number;
      request?: Record<string, string | number>;
      status?: number;
      code?: string;
      record?: JsonObject;
    }[];
  };
}

export const vectors = json as unknown as Vectors;

/** The suites that the receivers of the vectors trust. */
export const vectorSuites = vectors.suites.filter(({ valid }) => valid).map(({ suite }) => suite);
export const VECTOR_STORE = "verification-evidence";

/** A copy of the base report with changes applied. */
export function changedReport(changes: Change[]): JsonValue {
  const report = structuredClone(vectors.base_report);
  for (const { path, value } of changes) {
    let parent: unknown = report;
    for (const key of path.slice(0, -1)) parent = (parent as Record<string | number, unknown>)[key];
    const last = path.at(-1) ?? "";
    if (value !== undefined) (parent as Record<string | number, unknown>)[last] = value;
    else if (Array.isArray(parent)) parent.splice(Number(last), 1);
    else Reflect.deleteProperty(parent as object, last);
  }
  return report;
}
