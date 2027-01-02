// SPDX-License-Identifier: Apache-2.0
// What a workflow may do, what it tells agents and who does what. It all comes from the
// bundle, and never from what the publisher says about it.
import type { WorkflowBundle, WorkflowBundleHook } from "@workfort/proto";
import { readBundle } from "../../../src/worker/workflow-bundle";

/** What an action is called, in the order of the list. Those that need care come last. */
const SENTENCES = {
  wake: "Start agents",
  timed_wake: "Start agents at a set time",
  restart_worker: "Start an agent's work again",
  memory_review: "Start a memory review",
  post_message: "Send messages in Chat",
  gate_card: "Ask for a decision in Chat",
  create_item: "Add work items",
  transition: "Move work items to another step",
  update_fields: "Change details of work items",
  link: "Connect work items",
  require_commits: "Checks that there is new code before moving on",
  publish_branch: "Upload code to the code host",
  open_pr: "Open a pull request",
  comment_issue: "Comment on issues and pull requests",
  close_issue: "Close issues",
  merge_pr: "Merge code",
  promote_release: "Publish a release, only after somebody approved it",
  submit_job: "Run a job in Compute",
} as const;

const ORDER = Object.keys(SENTENCES);
/** These have the yellow sign. */
const CAREFUL: ReadonlySet<string> = new Set(["merge_pr", "promote_release", "submit_job"]);

/** An action without a sentence is shown by its name, and never left out. */
export const sentenceOf = (action: string) =>
  Object.hasOwn(SENTENCES, action) ? SENTENCES[action as keyof typeof SENTENCES] : action;

/** One place in the bundle where an action is. */
export interface Occurrence {
  /** The names of the step, transition or rule, and of whom or what it is for. */
  where: string[];
  /** The author's text that goes out with it, in full. */
  text?: string | undefined;
}

export interface Ability {
  action: string;
  sentence: string;
  isCareful: boolean;
  occurrences: Occurrence[];
}

/** The text of a slot that people see. An unknown one can't be in a checked bundle. */
const slotLabels = (bundle: WorkflowBundle) => {
  const labels = new Map(bundle.slots.map(({ key, label }) => [key, label || key]));
  return (key: string) => (key === "" ? [] : [labels.get(key) ?? key]);
};

const transitionName = (bundle: WorkflowBundle, key: string) => bundle.transitions.find((item) => item.key === key)?.name ?? key;
const stepName = (bundle: WorkflowBundle, key: string) => bundle.steps.find((item) => item.key === key)?.name ?? key;
const assignments = (fields: Record<string, string>) => Object.entries(fields).map(([name, value]) => `${name}: ${value}`).join("\n");
const lines = (...parts: string[]) => parts.filter((part) => part !== "").join("\n") || undefined;

/** Everything a workflow may do, each action once, with every place where it does it. */
export function abilitiesOf(bundle: WorkflowBundle): Ability[] {
  const found = new Map<string, Occurrence[]>();
  const add = (action: string, where: string[], text?: string) => {
    found.set(action, [...(found.get(action) ?? []), { where, text }]);
  };
  const slot = slotLabels(bundle);

  for (const { name, timedWake } of bundle.steps) {
    if (timedWake) add("timed_wake", [name, ...slot(timedWake.agentSlot)], timedWake.prompt);
  }
  for (const { action, transition, channelSlot, jobSlot, text, mentionField } of bundle.hooks) {
    const at = transitionName(bundle, transition);
    add(action, [at, ...slot(channelSlot), ...slot(jobSlot)], text || undefined);
    // A mention can start an agent.
    if (mentionField !== "") add("wake", [at, mentionField], text || undefined);
  }
  for (const { key, actions, failureNotice } of bundle.starterRules) {
    for (const { kind } of actions) {
      switch (kind.case) {
        case "wake":
          add("wake", [key, ...slot(kind.value.agentSlot)], kind.value.prompt);
          break;
        case "restartWorker":
          add("restart_worker", [key]);
          break;
        case "post":
          add("post_message", [key, ...slot(kind.value.channelSlot)], kind.value.text);
          if (kind.value.mentionSlots.length > 0) add("wake", [key, ...kind.value.mentionSlots.flatMap(slot)], kind.value.text);
          break;
        case "gateCard":
          add("gate_card", [key, ...slot(kind.value.channelSlot)],
            lines(kind.value.question, ...kind.value.options.map(({ label }) => `• ${label}`)));
          break;
        case "createItem":
          add("create_item", [key], lines(kind.value.title, kind.value.description, assignments(kind.value.fields)));
          break;
        case "transition":
          add("transition", [key, transitionName(bundle, kind.value.transition)]);
          break;
        case "updateFields":
          add("update_fields", [key], lines(assignments(kind.value.fields)));
          break;
        case "link":
          add("link", [key, kind.value.type]);
          break;
      }
    }
    if (failureNotice !== "") add("post_message", [key], failureNotice);
  }

  const rank = (action: string) => {
    const index = ORDER.indexOf(action);
    // One without a sentence comes before those that need care.
    return index === -1 ? ORDER.indexOf("merge_pr") - 0.5 : index;
  };
  return [...found]
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([action, occurrences]) => ({ action, sentence: sentenceOf(action), isCareful: CAREFUL.has(action), occurrences }));
}

/** The abilities in one line, such as "Start agents, send messages, run a job". */
export function abilitySummary(abilities: readonly Ability[]): string {
  const short = abilities.map(({ action, sentence }) =>
    action === "timed_wake" ? SENTENCES.wake : sentence.replace(/ in (?:Chat|Compute)$|,.*$/, ""));
  return [...new Set(short)].map((text, i) => (i === 0 ? text : text.charAt(0).toLowerCase() + text.slice(1))).join(", ");
}

/** Every text that an agent can get, in full. */
export function instructionsOf(bundle: WorkflowBundle): Required<Occurrence>[] {
  const isPrompt = (occurrence: Occurrence): occurrence is Required<Occurrence> => occurrence.text !== undefined;
  return abilitiesOf(bundle)
    .filter(({ action }) => action === "wake" || action === "timed_wake")
    .flatMap(({ occurrences }) => occurrences.filter(isPrompt));
}

export const instructionCount = (count: number) => (count === 1 ? "1 instruction" : `${String(count)} instructions`);

/** The parts of WorkFort that a workflow needs. */
export function needsOf({ hooks, slots }: WorkflowBundle): string[] {
  return [
    ...(slots.some(({ kind }) => kind === "channel") ? ["Chat"] : []),
    ...(slots.some(({ kind }) => kind === "job") ? ["Compute"] : []),
    ...(hooks.some(({ adapterType }) => adapterType === "git-forge") ? ["Code host"] : []),
  ];
}

export interface Move {
  name: string;
  to: string;
  /** Who may do it. Undefined if anybody may. */
  who: string | undefined;
  guard: string;
  /** What WorkFort does then. */
  actions: string[];
}

export interface StepRow {
  name: string;
  approval?: { who: string | undefined; count: number; rules: string[]; rejected: string } | undefined;
  /** Who is started at a set time. */
  wakes: string[] | undefined;
  moves: Move[];
}

/** Every step in order, with who does what there. */
export function stepsOf(bundle: WorkflowBundle): StepRow[] {
  const slot = slotLabels(bundle);
  const hooksOf = (key: string): WorkflowBundleHook[] => bundle.hooks.filter(({ transition }) => transition === key);
  return bundle.steps.map(({ key, name, approval, timedWake }) => ({
    name,
    approval: approval && {
      who: slot(approval.approverRoleSlot)[0],
      count: approval.requiredApprovers,
      rules: [
        ...(approval.mode === "unanimous" ? ["Everybody has to agree"] : []),
        ...(approval.humanOnly ? ["Only people can decide"] : []),
        ...(approval.noSelfApproval ? ["Nobody can approve their own work"] : []),
        ...(approval.requireSignature ? ["Needs a signature"] : []),
        ...(approval.allowNonApproverClose ? ["Others can close it without a decision"] : []),
      ],
      rejected: stepName(bundle, approval.rejectionStep),
    },
    wakes: timedWake && slot(timedWake.agentSlot),
    moves: bundle.transitions.filter(({ fromStep }) => fromStep === key).map((move) => ({
      name: move.name,
      to: stepName(bundle, move.toStep),
      who: slot(move.requiredRoleSlot)[0],
      guard: move.guard,
      actions: hooksOf(move.key).map(({ action }) => sentenceOf(action)),
    })),
  }));
}

/** The path of a bundle on this site. Nothing else is ever loaded. */
const BUNDLE_PATH = /^\/workflows\/sha256\/[0-9a-f]{64}\.json$/;

/** Loads the published bundle, and takes only the bytes with this digest. */
export async function loadBundle(url: string, digest: string, signal: AbortSignal): Promise<WorkflowBundle> {
  const path = URL.canParse(url, location.origin) ? new URL(url, location.origin).pathname : "";
  if (!BUNDLE_PATH.test(path)) throw new Error("This workflow has no file on this site.");
  const response = await fetch(path, { signal });
  if (!response.ok) throw new Error(`WorkFort Apps answered with status ${String(response.status)}.`);
  const bytes = await response.arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const found = `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  const result = found === digest ? readBundle(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)) : undefined;
  if (!result?.ok) throw new Error("The file of this workflow is not the one that was published.");
  return result.bundle;
}
