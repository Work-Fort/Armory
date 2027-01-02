// SPDX-License-Identifier: Apache-2.0
// Withdrawing a workflow's submission, after the publisher confirmed it.
import { html, nothing } from "lit";
import { WorkflowSubmissionResponseSchema, type WorkflowSubmission } from "@workfort/proto";
import { call } from "./api";
import { failure } from "./view";

export const withdrawWorkflow = (id: string) =>
  call(WorkflowSubmissionResponseSchema, `/api/v1/workflow-submissions/${encodeURIComponent(id)}/withdraw`, { method: "POST" });

/** Open while there is a submission to withdraw. */
export const withdrawDialog = (submission: WorkflowSubmission | undefined, error: string | undefined, close: () => void, confirm: () => void) => html`
  <void-dialog size="sm" ?open=${submission !== undefined} @void-close=${close}>
    <void-dialog-title>Withdraw ${submission?.workflow?.label}?</void-dialog-title>
    <void-dialog-description>
      It leaves the review queue. A version that is already published stays in the catalog.
    </void-dialog-description>
    <void-dialog-body>${error === undefined ? nothing : failure(error)}</void-dialog-body>
    <void-dialog-actions>
      <void-button @click=${close}>Keep it</void-button>
      <void-button variant="filled" color="error" data-confirm @click=${confirm}>Withdraw</void-button>
    </void-dialog-actions>
  </void-dialog>`;
