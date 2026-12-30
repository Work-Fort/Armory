// SPDX-License-Identifier: Apache-2.0
// The contract vectors of Work-Fort/Proto v0.162.0, copied unchanged from
// contract-tests/armory_verification_bound_evidence_v1.json. Their description says how to read them.
import json from "./armory_verification_bound_evidence_v1.json";
import type { VectorSubmission } from "./verification-vectors";

export interface VectorBinding {
  evidence_id: string;
  store: string;
  key: string;
  digest: string;
  size_bytes: string;
  media_type: string;
}

export interface VectorRequest extends Record<string, unknown> {
  attempt_id: string;
  bound_evidence?: VectorBinding[];
}

export interface PostStep {
  id: string;
  report_text: string;
  report_attempt?: string;
  repeat?: { count: number; after: string; report: string; bound_evidence: VectorBinding };
  report_size?: number;
  min_body_size?: number;
  body_size?: number;
  request: VectorRequest;
  status: number;
  code?: string;
}

export interface LinkStep {
  id: string;
  link: { run_id: string; attempt_id: string; evidence_id: string };
  status: number;
  code?: string;
  object?: Omit<VectorBinding, "evidence_id">;
}

interface BoundVectors {
  limits: { report: number; envelope: number };
  report_texts: Record<string, string>;
  submissions: VectorSubmission[];
  steps: (PostStep | LinkStep | { id: string; submission: VectorSubmission })[];
}

export const boundVectors = json as unknown as BoundVectors;
