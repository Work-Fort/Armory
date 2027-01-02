// SPDX-License-Identifier: Apache-2.0
// What is in a bundle, in short: WorkflowPreviewSummary of workfort/armory/v1/catalog.proto.
// It comes from the bundle only, never from the publisher's words.
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { WorkflowBundle, WorkflowPreviewSummarySchema } from "@workfort/proto";

/** Hooks that reach beyond the item itself. */
const HOOK_EFFECTS = new Set(["post_message", "submit_job", "publish_branch", "open_pr", "merge_pr", "comment_issue", "close_issue"]);

/** The effects as Flow names them in TemplateImportCapability, sorted. A mention can wake an agent too. */
function effectsOf({ steps, hooks, starterRules }: WorkflowBundle): string[] {
  const effects = new Set<string>();
  if (steps.some(({ timedWake }) => timedWake)) effects.add("wake_agent");
  for (const { action, mentionField } of hooks) {
    if (HOOK_EFFECTS.has(action)) effects.add(action);
    if (mentionField !== "") effects.add("wake_agent");
  }
  for (const { kind } of starterRules.flatMap(({ actions }) => actions)) {
    switch (kind.case) {
      case "createItem":
        effects.add("create_item");
        break;
      case "restartWorker":
        effects.add("restart_worker");
        break;
      case "gateCard":
        effects.add("gate_card");
        break;
      case "wake":
        effects.add("wake_agent");
        break;
      case "post":
        effects.add("post_message");
        if (kind.value.mentionSlots.length > 0) effects.add("wake_agent");
        break;
    }
  }
  return [...effects].sort();
}

export const previewSummary = (bundle: WorkflowBundle) => ({
  stepCount: bundle.steps.length,
  gateCount: bundle.steps.filter(({ approval }) => approval).length,
  transitionCount: bundle.transitions.length,
  hookCount: bundle.hooks.length,
  starterRuleCount: bundle.starterRules.length,
  slotCount: bundle.slots.length,
  effects: effectsOf(bundle),
}) satisfies MessageInitShape<typeof WorkflowPreviewSummarySchema>;
