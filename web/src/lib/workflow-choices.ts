// SPDX-License-Identifier: Apache-2.0
// What a publisher chooses from a list for a workflow: its category, and its license.
import { html } from "lit";
import { valueOf } from "./view";

interface Choice {
  value: string;
  label: string;
}

/** The categories of workflows, the same ones as in the Workflows app. */
export const WORKFLOW_CATEGORIES: readonly Choice[] = [
  { value: "approvals", label: "Approvals" },
  { value: "development", label: "Development" },
  { value: "operations", label: "Operations" },
  { value: "planning", label: "Planning" },
  { value: "support", label: "Support" },
  { value: "other", label: "Other" },
];

/** SPDX identifiers. */
export const LICENSES: readonly Choice[] = ["Apache-2.0", "MIT", "BSD-3-Clause", "MPL-2.0", "GPL-3.0-only", "CC0-1.0"]
  .map((value) => ({ value, label: value }));

export const isWorkflowCategory = (category: string) => WORKFLOW_CATEGORIES.some(({ value }) => value === category);

/** The name that people see. A workflow from before these categories can have another one, which is shown as it is. */
export const workflowCategory = (category: string) =>
  WORKFLOW_CATEGORIES.find(({ value }) => value === category)?.label ?? category;

interface ChoiceField {
  label: string;
  choices: readonly Choice[];
  /** What it says until something is chosen. Nothing is chosen for the publisher. */
  placeholder: string;
}

export const CHOICE_FIELDS = new Map<string, ChoiceField>([
  ["category", { label: "Category", choices: WORKFLOW_CATEGORIES, placeholder: "Choose a category" }],
  ["license", { label: "License", choices: LICENSES, placeholder: "Choose a license" }],
]);

/** The field at `path` as a list to choose from. */
export const choiceField = (
  path: string, { label, choices, placeholder }: ChoiceField, chosen: string | undefined, error: unknown, change: (value: string) => void,
) => html`
  <void-field label=${label} required error=${error}>
    <void-select data-field=${path} @void-change=${(event: Event) => { change(valueOf(event)); }}>
      <select>
        <option value="" disabled .selected=${!choices.some(({ value }) => value === chosen)}>${placeholder}</option>
        ${choices.map(({ value, label: name }) => html`<option value=${value} .selected=${value === chosen}>${name}</option>`)}
      </select>
    </void-select>
  </void-field>`;
