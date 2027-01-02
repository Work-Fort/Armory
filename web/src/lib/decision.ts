// SPDX-License-Identifier: Apache-2.0
// The decision of an admin about one revision of a submission.
import { html, nothing } from "lit";
import { create, type JsonObject } from "@bufbuild/protobuf";
import { ApproveSubmissionRequestSchema, toWireJson, type CatalogSecurityScan } from "@workfort/proto";
import { ApiError } from "./api";
import { canExcept, scanSection } from "./scan-review";
import { valueOf, View } from "./view";

export type Decision = "approve" | "reject";

export interface DecisionState {
  text: string;
  busy: boolean;
  /** The current security scan of the submission. */
  scan?: CatalogSecurityScan | undefined;
  /** Why the store makes an exception for a finding. */
  exception?: string;
  /** Why the last decision was refused, or what was decided. */
  notice?: { color: "warning" | "error" | "success"; title: string; text: string } | undefined;
}

/** An approval. Proto has no field for the reason of an exception yet, so it is added to the message. */
export const approvalJson = (revision: number, note: string, exception: string): JsonObject => ({
  ...(toWireJson(ApproveSubmissionRequestSchema, create(ApproveSubmissionRequestSchema, { revision, ...(note ? { note } : {}) })) as JsonObject),
  ...(exception ? { security_waiver_reason: exception } : {}),
});

export abstract class DecisionView<State extends DecisionState> extends View<State> {
  /** The revision on the page and its submitter, as soon as they are there. */
  protected abstract readonly decided: { revision: number; id: string; login: string; status: string } | undefined;
  protected abstract readonly load: () => Promise<void>;
  protected abstract send(decision: Decision, revision: number, message: string, exception: string): Promise<void>;

  private change(change: Partial<DecisionState>): void {
    this.set(change as Partial<State>);
  }

  protected renderNotice() {
    const { notice } = this.state;
    return notice ? html`
      <void-alert color=${notice.color} data-notice>
        <void-alert-title>${notice.title}</void-alert-title>
        <void-alert-description>${notice.text}</void-alert-description>
      </void-alert>` : nothing;
  }

  /** The buttons are at the end of the page, and the notice is at its start. */
  private async showNotice(): Promise<void> {
    await this.updateComplete;
    this.querySelector("[data-notice]")?.scrollIntoView({ block: "center" });
  }

  /** Decides about the revision on the page, never about a newer one. */
  private async decide(decision: Decision): Promise<void> {
    const { text, busy, scan, exception = "" } = this.state;
    const { revision, status } = this.decided ?? {};
    const isPublished = status === "approved";
    if (revision === undefined || busy) return;
    this.change({ busy: true, notice: undefined });
    await this.attempt(
      async () => {
        // Only what is on the page is sent.
        await this.send(decision, revision, text.trim(), canExcept(scan, status) ? exception.trim() : "");
        this.change({
          busy: false,
          exception: "",
          notice: isPublished ? { color: "success", title: "Allowed with a known problem", text: "The catalog can take a minute to follow." } : {
            color: "success",
            title: decision === "approve" ? `Revision ${String(revision)} is published` : `Revision ${String(revision)} is rejected`,
            text: decision === "approve" ? "The catalog can take a minute to follow." : "The publisher sees your reason.",
          },
        });
        await this.load();
        await this.showNotice();
      },
      (detail, error) => {
        const conflict = error instanceof ApiError && error.status === 409;
        const stale = conflict && error.code === "stale_revision";
        if (!conflict) {
          this.change({ busy: false, notice: { color: "error", title: "Nothing was decided", text: detail } });
          void this.showNotice();
          return;
        }
        // The buttons stay off until the page shows what the server has now.
        void this.load().then(() => {
          const now = this.decided?.revision;
          this.change({
            busy: false,
            notice: {
              color: "warning",
              title: stale ? "The publisher changed this submission" : "Nothing was decided",
              text: stale
                ? `Revision ${String(revision)} was not ${decision === "approve" ? "approved" : "rejected"}. This page now shows revision ${String(now)}. Review it before you decide.`
                : detail,
            },
          });
          return this.showNotice();
        });
      },
    );
  }

  /** The scan. Without the other decisions, which only a pending submission has, the exception has its own button. */
  protected renderScan() {
    const { scan, exception = "", busy } = this.state;
    const status = this.decided?.status;
    return scanSection(scan, canExcept(scan, status) ? html`
      <void-field label="Exception reason">
        <void-textarea rows="3" maxlength="500" data-exception .value=${exception}
          @void-input=${(event: Event) => { this.change({ exception: valueOf(event) }); }}></void-textarea>
        <void-field-helper>Required to publish with a security finding. Shown on the public page.</void-field-helper>
      </void-field>
      ${status !== "pending" ? html`<void-actions>
        <void-button color="warning" data-except ?disabled=${busy || !exception.trim()} @click=${() => void this.decide("approve")}>
          Approve revision ${this.decided?.revision}
        </void-button>
      </void-actions>` : nothing}` : nothing);
  }

  protected renderDecision() {
    const { text, busy } = this.state;
    const { revision, id, login } = this.decided ?? { revision: 0, id: "", login: "" };
    const block = new URLSearchParams({ id, login });
    return html`
      <void-section gap="stack">
        <void-section-head><h2>Decide about revision ${revision}</h2></void-section-head>
        <void-field label="Note to the publisher">
          <void-textarea rows="3" maxlength="1000" data-decision-text .value=${text}
            @void-input=${(event: Event) => { this.change({ text: valueOf(event) }); }}></void-textarea>
          <void-field-helper>Required to reject. The publisher sees it</void-field-helper>
        </void-field>
        <void-actions>
          <void-button variant="filled" color="success" data-approve ?disabled=${busy} @click=${() => void this.decide("approve")}>
            Approve revision ${revision}
          </void-button>
          <void-button color="error" data-reject ?disabled=${busy || !text.trim()} @click=${() => void this.decide("reject")}>
            Reject revision ${revision}
          </void-button>
          <void-button><a href=${`/admin/blocked?${block.toString()}`}>Block publisher…</a></void-button>
        </void-actions>
      </void-section>`;
  }
}
