// SPDX-License-Identifier: Apache-2.0
// The example screens of a workflow. Everything here is a picture made of text: there is
// no control, link, image or form in it, and it loads nothing.
import { html, nothing } from "lit";
import type {
  WorkflowBundle, WorkflowContentBlock, WorkflowFieldHint, WorkflowPreviewExample, WorkflowPreviewField, WorkflowPreviewScreen,
} from "@workfort/proto";
import { View } from "./view";

function valueText({ value }: WorkflowPreviewField): string {
  switch (value.case) {
    case "textList":
      return value.value.items.join(", ");
    case "boolean":
      return value.value ? "Yes" : "No";
    case undefined:
      return "";
    default:
      return value.value;
  }
}

const fieldOf = (item: WorkflowPreviewExample, key: string) => item.fields.find((field) => field.key === key);
const hintOf = ({ uiConfig }: WorkflowBundle, key: string): WorkflowFieldHint | undefined => uiConfig?.fieldHints.find((hint) => hint.key === key);
const labelOf = (bundle: WorkflowBundle, key: string) => hintOf(bundle, key)?.label || key;
const stepOf = (bundle: WorkflowBundle, key: string) => bundle.steps.find((step) => step.key === key)?.name ?? key;

const chip = (text: string, kind = "") => (text === "" ? nothing : html`<span class="pv-chip" data-kind=${kind}>${text}</span>`);

/** The details of an item in a list or on a board: those of the cards, or what it has. */
function details(bundle: WorkflowBundle, item: WorkflowPreviewExample) {
  const shown = (bundle.uiConfig?.cardFields ?? []).filter((key) => key !== "priority");
  const fields = item.fields.filter(({ key, value }) => value.case !== "textList" && (shown.length === 0 || shown.includes(key)));
  return html`
    <span class="pv-chips">
      ${chip(item.priority, item.priority === "high" || item.priority === "critical" ? "strong" : "")}
      ${item.tags.map((tag) => chip(tag, "tag"))}
      ${fields.slice(0, 3).map((field) => html`<span class="pv-muted">${labelOf(bundle, field.key)}: ${valueText(field)}</span>`)}
    </span>`;
}

const list = (bundle: WorkflowBundle, { items }: WorkflowPreviewScreen) => html`
  <div class="pv-rows">${items.map((item) => html`
    <div class="pv-row">
      <div><strong>${item.title}</strong>${details(bundle, item)}</div>
      <span class="pv-state">${stepOf(bundle, item.step)}</span>
    </div>`)}
  </div>`;

const board = (bundle: WorkflowBundle, { items }: WorkflowPreviewScreen) => html`
  <div class="pv-board">${bundle.steps.map((step) => {
    const here = items.filter((item) => item.step === step.key);
    return html`
      <div class="pv-column">
        <span class="pv-head"><span>${step.name}</span><span class="pv-muted">${here.length}</span></span>
        ${here.map((item) => html`<div class="pv-card"><strong>${item.title}</strong>${details(bundle, item)}</div>`)}
      </div>`;
  })}
  </div>`;

const pair = (label: string, value: string) => html`<div class="pv-pair"><span class="pv-muted">${label}</span><span class="pv-text">${value}</span></div>`;

function block(bundle: WorkflowBundle, item: WorkflowPreviewExample, { type, label, field: key, fields, text, links }: WorkflowContentBlock) {
  const field = fieldOf(item, key);
  const value = field ? valueText(field) : "";
  const titled = (content: unknown) => html`
    <div class="pv-block">${label || key ? html`<strong>${label || labelOf(bundle, key)}</strong>` : nothing}${content}</div>`;
  switch (type) {
    case "facts":
      return html`<div class="pv-facts">${fields.flatMap((name) => {
        const found = fieldOf(item, name);
        return found ? [pair(labelOf(bundle, name), valueText(found))] : [];
      })}</div>`;
    case "text":
      return text || value ? titled(html`<span class="pv-text">${text || value}</span>`) : nothing;
    case "checklist":
      return field?.value.case === "textList"
        ? titled(field.value.value.items.map((entry) => html`<span class="pv-check"><span class="pv-tick"></span>${entry}</span>`))
        : nothing;
    case "progress": {
      const percent = Math.min(100, Math.max(0, Number(value)));
      return value === "" ? nothing : titled(html`
        <span class="pv-progress"><span style=${`width:${String(percent)}%`}></span></span><span class="pv-muted">${value} %</span>`);
    }
    case "links":
      return titled(links.map((link) => html`<span>${link.label} <span class="pv-muted">${URL.canParse(link.url) ? new URL(link.url).host : ""}</span></span>`));
    case "response":
      return titled(html`<span class="pv-field pv-text">${value}</span>`);
  }
  return nothing;
}

function itemPage(bundle: WorkflowBundle, { items: [item] }: WorkflowPreviewScreen) {
  if (!item) return nothing;
  const blocks = bundle.uiConfig?.contentBlocks ?? [];
  const placed = new Set(blocks.flatMap(({ field, fields }) => [field, ...fields]));
  const others = item.fields.filter(({ key }) => !placed.has(key));
  return html`
    <div class="pv-item">
      <span class="pv-title">${item.title}</span>
      <span class="pv-chips"><span class="pv-state">${stepOf(bundle, item.step)}</span>${chip(item.priority)}${item.tags.map((tag) => chip(tag, "tag"))}</span>
      ${item.description ? html`<span class="pv-text">${item.description}</span>` : nothing}
      ${others.length > 0 ? html`<div class="pv-facts">${others.map((field) => pair(labelOf(bundle, field.key), valueText(field)))}</div>` : nothing}
      ${blocks.map((content) => block(bundle, item, content))}
    </div>`;
}

function form(bundle: WorkflowBundle, { items: [item] }: WorkflowPreviewScreen) {
  if (!item) return nothing;
  const entry = (label: string, value: string) => html`
    <div class="pv-entry"><span class="pv-muted">${label}</span><span class="pv-field pv-text">${value}</span></div>`;
  return html`
    <div class="pv-form">
      ${entry("Title", item.title)}
      ${item.description ? entry("Description", item.description) : nothing}
      ${(bundle.uiConfig?.fieldHints ?? []).map(({ key, label }) => {
        const field = fieldOf(item, key);
        return entry(label || key, field ? valueText(field) : "");
      })}
    </div>`;
}

const KINDS: Partial<Record<string, (bundle: WorkflowBundle, screen: WorkflowPreviewScreen) => unknown>> = { list, board, item: itemPage, form };

/** One screen, as large as its place. Nothing in it can be used, also not with a keyboard. */
export const previewScreen = (bundle: WorkflowBundle, screen: WorkflowPreviewScreen) => html`
  <div class="pv" inert>
    <div class="pv-page">
      <div class="pv-bar"><span class="pv-title">${bundle.name}</span><span class="pv-muted">${screen.name}</span></div>
      ${KINDS[screen.kind]?.(bundle, screen) ?? nothing}
    </div>
  </div>`;

/** The selected screen, and below it all of them to choose from. */
export class WorkflowPreview extends View<{ selected: number }> {
  static override properties = { bundle: { attribute: false } };
  declare bundle: WorkflowBundle;
  protected state = { selected: 0 };

  protected override render() {
    const { previewScreens: screens } = this.bundle;
    const { selected } = this.state;
    const screen = screens[selected];
    if (!screen) return nothing;
    return html`
      <div class="preview-frame" role="img" aria-label=${screen.name} data-screen=${screen.name}>${previewScreen(this.bundle, screen)}</div>
      ${screens.length > 1 ? html`
        <div class="preview-thumbs">${screens.map((item, i) => html`
          <button type="button" class="preview-thumb" aria-pressed=${String(i === selected)} @click=${() => { this.set({ selected: i }); }}>
            <span class="preview-picture" aria-hidden="true">${previewScreen(this.bundle, item)}</span>
            <span class="preview-name">${item.name}</span>
          </button>`)}
        </div>` : nothing}`;
  }
}
customElements.define("armory-workflow-preview", WorkflowPreview);
