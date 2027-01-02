// SPDX-License-Identifier: Apache-2.0
// The JSON of the routes that submit and review workflows. workfort.armory.v1 has messages
// only for published workflows, so the Worker and the web app share these types until it
// has the others. `workflow` is always the ProtoJSON of a CatalogWorkflow.
import type { JsonObject } from "@bufbuild/protobuf";

export interface WorkflowSubmission {
  id: string;
  status: string;
  revision: number;
  workflow: JsonObject;
  note?: string;
  review_note?: string;
  created_at: string;
  updated_at: string;
  /** A string, as a uint64 in ProtoJSON. */
  submitter_github_id: string;
  submitter_github_login: string;
  icon_sha256?: string;
}

/** `bundle` is the exact text of the file. It is only there when one submission is read. */
export interface WorkflowSubmissionResponse {
  submission: WorkflowSubmission;
  bundle?: string;
}

export interface WorkflowReview {
  submission: WorkflowSubmission;
  published_workflow?: JsonObject;
  warnings: { code: string; message: string }[];
}

export interface WorkflowReviewResponse {
  review: WorkflowReview;
  bundle?: string;
  published_bundle?: string;
}

interface Page<Item> {
  items: Item[];
  total: number;
  page: number;
  limit: number;
}

export type ListMyWorkflowSubmissionsResponse = Page<WorkflowSubmission>;
export type ListWorkflowReviewsResponse = Page<WorkflowReview>;

/** The body of a new submission or, with expected_revision, of an edit. */
export interface SubmitWorkflowRequest {
  /** What the publisher writes: the keys of WORKFLOW_KEYS. */
  workflow: JsonObject;
  bundle: string;
  icon_sha256?: string;
  note?: string;
  expected_revision?: number;
}
