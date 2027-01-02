// SPDX-License-Identifier: Apache-2.0
// The parts of a workflow in words, for its own pages and for its review.
import { html, nothing, svg, type TemplateResult } from "lit";
import type { WorkflowBundle } from "@workfort/proto";
import { abilitiesOf, abilitySummary, instructionCount, instructionsOf, stepsOf, type StepAction } from "./workflow";
import "./workflow-preview";

const PATHS = {
  steps: svg`<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01" />`,
  screen: svg`<path d="M4 5h16v11H4zM9 20h6M12 16v4" />`,
  shield: svg`<path d="M12 3 5 5.5V11c0 4.5 2.9 8 7 10 4.1-2 7-5.5 7-10V5.5L12 3Zm-3 9 2.2 2.2L15.3 10" />`,
  agent: svg`<path d="M12 4v4M7 8h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2ZM2.5 12v3M21.5 12v3M9.5 12.5v1M14.5 12.5v1" />`,
  chat: svg`<path d="M12 4a8 8 0 0 1 0 16 8.5 8.5 0 0 1-3.5-.7L4 20.5l1.3-4A8 8 0 0 1 12 4Z" />`,
  work: svg`<path d="M5 4h14v16H5zM9 9h6M9 13h6" />`,
  code: svg`<path d="m8 7-5 5 5 5M16 7l5 5-5 5" />`,
  warning: svg`<path d="M12 4 2.8 20h18.4L12 4Zm0 6v4.5M12 17.3h.01" />`,
  next: svg`<path d="m9 6 6 6-6 6" />`,
};

export const sign = (name: keyof typeof PATHS) => html`
  <svg class="sign" data-sign=${name} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATHS[name]}</svg>`;

const AGENT = new Set(["wake", "timed_wake", "restart_worker", "memory_review"]);
const CHAT = new Set(["post_message", "gate_card"]);
const WORK = new Set(["create_item", "transition", "update_fields", "link"]);
const signOf = (action: string) => (AGENT.has(action) ? "agent" : CHAT.has(action) ? "chat" : WORK.has(action) ? "work" : "code");

/** Every action of a workflow, each with one line about where it happens. */
export const abilityList = (bundle: WorkflowBundle): TemplateResult => {
  const total = bundle.steps.length;
  return html`
    <ul class="ruled">${abilitiesOf(bundle).map(({ action, sentence, isCareful, steps }) => html`
      <li data-ability=${action} ?data-careful=${isCareful}>
        ${sign(isCareful ? "warning" : signOf(action))}
        <div>
          <strong>${sentence}</strong>
          <p class="muted">At ${steps} of ${total} ${total === 1 ? "step" : "steps"}${action === "submit_job" ? ". Nothing runs until you choose the job." : nothing}</p>
        </div>
      </li>`)}
    </ul>`;
};

/** Every text that agents get, in full and as it is. */
export const instructionList = (bundle: WorkflowBundle): TemplateResult => html`
  <ul class="ruled">${instructionsOf(bundle).map(({ where, text }) => html`
    <li data-instruction>
      ${sign("agent")}
      <div><strong>${where.join(", ")}</strong><p class="quoted">${text}</p></div>
    </li>`)}
  </ul>`;

const actionList = (actions: readonly StepAction[]) => actions.map(({ sentence, target, text }) => html`
  <p class="muted">${sentence}${target.length > 0 ? `: ${target.join(", ")}` : nothing}</p>
  ${text === undefined ? nothing : html`<p class="quoted">${text}</p>`}`);

/** Every step, in order, with who does what. */
export const stepList = (bundle: WorkflowBundle): TemplateResult => html`
  <ol class="ruled">${stepsOf(bundle).map(({ name, approval, wakes, moves, actions }, i) => html`
    <li data-step>
      <span class="step-number" aria-hidden="true">${i + 1}</span>
      <div>
        <strong>${name}</strong>
        ${approval === undefined ? nothing : html`
          <p>${approval.count === 1 ? "1 approval" : `${String(approval.count)} approvals`}: ${approval.who ?? "Anybody"}</p>
          ${approval.rules.length > 0 ? html`<p class="muted">${approval.rules.join(". ")}.</p>` : nothing}
          ${approval.rejected ? html`<p class="muted">If declined: ${approval.rejected}</p>` : nothing}`}
        ${wakes === undefined ? nothing : html`<p>Start agents at a set time${wakes.length > 0 ? `: ${wakes.join(", ")}` : nothing}</p>`}
        ${moves.map((move) => html`
          <div class="move">
            <p>${move.name} <span class="muted">→ ${move.to}</span>${move.who === undefined ? nothing : html`: ${move.who}`}</p>
            ${move.guard ? html`<p class="muted">Only if <code>${move.guard}</code></p>` : nothing}
            ${actionList(move.actions)}
          </div>`)}
        ${actions.length > 0 ? html`<div class="move">${actionList(actions)}</div>` : nothing}
      </div>
    </li>`)}
  </ol>`;

/** A part of a workflow on a page of its own. */
export interface ViewPart {
  title: string;
  text?: string;
  render: (bundle: WorkflowBundle) => TemplateResult;
}

const PARTS = {
  screens: {
    title: "Screens", icon: "screen",
    render: (bundle) => html`<armory-workflow-preview .bundle=${bundle}></armory-workflow-preview>`,
    summary: ({ previewScreens: { length } }) =>
      length === 0 ? "" : `${String(length)} ${length === 1 ? "screen" : "screens"} with example data`,
  },
  steps: { title: "Steps", icon: "steps", render: stepList, summary: ({ steps }) => steps.map(({ name }) => name).join(", ") },
  permissions: {
    title: "What it may do", icon: "shield", text: "Nothing starts until you set it up.", render: abilityList,
    summary: (bundle) => abilitySummary(abilitiesOf(bundle)),
  },
  instructions: {
    title: "What agents are told", icon: "agent", render: instructionList,
    summary: (bundle) => {
      const { length } = instructionsOf(bundle);
      return length === 0 ? "" : instructionCount(length);
    },
  },
} satisfies Record<string, ViewPart & { icon: keyof typeof PATHS; summary: (bundle: WorkflowBundle) => string }>;

export type PartName = keyof typeof PARTS;
export const ALL_PARTS: readonly PartName[] = ["screens", "steps", "permissions", "instructions"];

/** The part with this name, or undefined for any other text. */
export const partOf = (name: string): ViewPart | undefined => (Object.hasOwn(PARTS, name) ? PARTS[name as PartName] : undefined);
/** The same for the page of a published workflow, which shows its screens itself. */
export const listOf = (name: string): ViewPart | undefined => (name === "screens" ? undefined : partOf(name));

/** The links to the parts, in one box. A part without anything in it is left out. */
export const partRows = (bundle: WorkflowBundle, names: readonly PartName[], hrefOf: (name: PartName) => string): TemplateResult => html`
  <ul class="rows">${names.map((name) => {
    const { title, icon, summary } = PARTS[name];
    const text = summary(bundle);
    return text === "" ? nothing : html`
      <li><a href=${hrefOf(name)} data-row=${name}>
        ${sign(icon)}
        <span><strong>${title}</strong><span class="muted">${text}</span></span>
        ${sign("next")}
      </a></li>`;
  })}
  </ul>`;
