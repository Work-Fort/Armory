// SPDX-License-Identifier: Apache-2.0
// The icon of a submission.
import { html, nothing } from "lit";
import { UploadIconResponseSchema } from "@workfort/proto";
import { call } from "./api";
import { appIcon, detailOf, View } from "./view";

const ICON_MAX = 128 * 1024;
const TOO_LARGE = "The icon must be at most 128 KiB.";

export interface Icon {
  sha256: string;
  url: string;
}

/** Fires "icon-change" with the uploaded icon, or with none. */
export class IconUpload extends View<{ uploading: boolean; error?: string | undefined }> {
  static override properties = { icon: { attribute: false }, problem: { attribute: false } };
  declare icon: Icon | undefined;
  /** What the server said about it. */
  declare problem: string | undefined;
  protected state: { uploading: boolean; error?: string | undefined } = { uploading: false };

  private change(icon: Icon | undefined): void {
    this.dispatchEvent(new CustomEvent("icon-change", { detail: icon }));
  }

  private readonly upload = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > ICON_MAX) {
      this.set({ error: TOO_LARGE });
      return;
    }
    this.set({ uploading: true, error: undefined });
    await this.attempt(
      async () => {
        const { sha256, url } = await call(UploadIconResponseSchema, "/api/v1/icons", { method: "POST", body: file });
        this.set({ uploading: false });
        this.change({ sha256, url });
      },
      (error) => { this.set({ uploading: false, error }); },
    );
  };

  protected override render() {
    const { error, uploading } = this.state;
    const problem = error ?? this.problem;
    return html`
      <void-section gap="stack">
        <void-section-head><h2>Icon</h2></void-section-head>
        <void-dropzone accept="image/png,image/webp" max-size=${ICON_MAX}
          @void-files=${(event: Event) => void this.upload(detailOf<{ files: File[] }>(event).files[0])}
          @void-reject=${(event: Event) => {
            const [first] = detailOf<{ rejected: { reason: string }[] }>(event).rejected;
            this.set({ error: first?.reason === "size" ? TOO_LARGE : "The icon must be one PNG or WebP image." });
          }}>
          <div class="icon-upload">
            ${appIcon(this.icon?.url, "lg")}
            <void-stack gap="tight">
              <void-actions>
                <void-dropzone-trigger>
                  <void-button size="sm" ?disabled=${uploading}>${uploading ? "Uploading…" : this.icon ? "Replace icon" : "Upload icon"}</void-button>
                </void-dropzone-trigger>
                ${this.icon ? html`<void-button size="sm" @click=${() => { this.change(undefined); }}>Remove</void-button>` : nothing}
              </void-actions>
              <span class="muted">PNG or WebP, at most 128 KiB. Without one, the catalog shows a generic icon.</span>
              ${problem === undefined ? nothing : html`<span class="field-error" role="alert">${problem}</span>`}
            </void-stack>
          </div>
        </void-dropzone>
      </void-section>`;
  }
}
customElements.define("armory-icon-upload", IconUpload);
