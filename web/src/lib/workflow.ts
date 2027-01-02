// SPDX-License-Identifier: Apache-2.0
// What a workflow may do, what it tells agents and who does what. It all comes from the
// bundle, and never from what the publisher says about it.
import type { WorkflowBundle } from "@workfort/proto";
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
  close_without_publishing: "Close work items without publishing",
  rework_open_pr: "Send work back while its pull request is open",
  rework_from_review: "Send work back after a review",
  require_reason: "Ask for a reason before moving on",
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

/** One action at one place in the bundle. */
interface Effect {
  action: string;
  /** The keys of the steps where it can happen. */
  steps: readonly string[];
  /** The key of its transition, if it goes with one. */
  transition?: string;
  /** The name of the step, transition or rule that it is in. */
  at: string;
  /** Whom or what it is for. */
  target: string[];
  /** The author's text that goes out with it, in full. */
  text?: string | undefined;
}

export interface Ability {
  action: string;
  sentence: string;
  isCareful: boolean;
  /** At how many steps it can happen. */
  steps: number;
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

const isBalanced = (text: string) => {
  const count = (pattern: RegExp) => text.match(pattern)?.length ?? 0;
  return count(/"/g) % 2 === 0 && count(/[([{]/g) === count(/[)\]}]/g);
};

/**
 * The step that a filter of a rule asks for, such as `step == "approval"`, alone or with
 * other conditions. Undefined for everything that could mean something else, so that the
 * page never says that a rule acts at fewer steps than it does.
 */
function stepOfFilter(when: string): string | undefined {
  if (/['\\?]|\|\||\/\//.test(when)) return undefined;
  const conditions = when.split("&&");
  if (!conditions.every(isBalanced)) return undefined;
  return conditions.map((condition) => /^\s*(?:item\.)?step\s*==\s*"([^"]*)"\s*$/.exec(condition)?.[1]).find((step) => step !== undefined);
}

/** Everything a workflow does, in the order of the bundle. */
function effectsOf(bundle: WorkflowBundle): Effect[] {
  const slot = slotLabels(bundle);
  const everyStep = bundle.steps.map(({ key }) => key);
  const wakes = bundle.steps.flatMap(({ key, name, timedWake }): Effect[] =>
    timedWake ? [{ action: "timed_wake", steps: [key], at: name, target: slot(timedWake.agentSlot), text: timedWake.prompt }] : []);

  const hooks = bundle.hooks.flatMap(({ action, transition, channelSlot, jobSlot, text, mentionField }): Effect[] => {
    const from = bundle.transitions.find(({ key }) => key === transition)?.fromStep;
    const place = { steps: from === undefined ? [] : [from], transition, at: transitionName(bundle, transition), text: text || undefined };
    return [
      { ...place, action, target: [...slot(channelSlot), ...slot(jobSlot)] },
      // A mention can start an agent.
      ...(mentionField === "" ? [] : [{ ...place, action: "wake", target: [mentionField] }]),
    ];
  });

  const rules = bundle.starterRules.flatMap(({ key, when, actions, failureNotice }): Effect[] => {
    const step = stepOfFilter(when);
    const steps = step === undefined ? everyStep : everyStep.filter((other) => other === step);
    const effect = (action: string, target: string[] = [], text?: string): Effect => ({ action, steps, at: key, target, text });
    return [
      ...actions.flatMap(({ kind }): Effect[] => {
        switch (kind.case) {
          case "wake":
            return [effect("wake", slot(kind.value.agentSlot), kind.value.prompt)];
          case "restartWorker":
            return [effect("restart_worker")];
          case "post": {
            const { channelSlot, mentionSlots, text } = kind.value;
            return [
              effect("post_message", slot(channelSlot), text),
              ...(mentionSlots.length > 0 ? [effect("wake", mentionSlots.flatMap(slot), text)] : []),
            ];
          }
          case "gateCard":
            return [effect("gate_card", slot(kind.value.channelSlot),
              lines(kind.value.question, ...kind.value.options.map(({ label }) => `• ${label}`)))];
          case "createItem":
            return [effect("create_item", [], lines(kind.value.title, kind.value.description, assignments(kind.value.fields)))];
          case "transition":
            return [effect("transition", [transitionName(bundle, kind.value.transition)])];
          case "updateFields":
            return [effect("update_fields", [], lines(assignments(kind.value.fields)))];
          case "link":
            return [effect("link", [kind.value.type])];
          default:
            return [];
        }
      }),
      ...(failureNotice === "" ? [] : [effect("post_message", [], failureNotice)]),
    ];
  });
  return [...wakes, ...hooks, ...rules];
}

/** Everything a workflow may do, each action once. */
export function abilitiesOf(bundle: WorkflowBundle): Ability[] {
  const found = new Map<string, Set<string>>();
  for (const { action, steps } of effectsOf(bundle)) found.set(action, new Set([...(found.get(action) ?? []), ...steps]));
  const rank = (action: string) => {
    const index = ORDER.indexOf(action);
    // One without a sentence comes before those that need care.
    return index === -1 ? ORDER.indexOf("merge_pr") - 0.5 : index;
  };
  return [...found]
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([action, steps]) => ({ action, sentence: sentenceOf(action), isCareful: CAREFUL.has(action), steps: steps.size }));
}

/** The abilities in one line, such as "Start agents, send messages, run a job". */
export function abilitySummary(abilities: readonly Ability[]): string {
  const short = abilities.map(({ action, sentence }) =>
    action === "timed_wake" ? SENTENCES.wake : sentence.replace(/ in (?:Chat|Compute)$|,.*$/, ""));
  return [...new Set(short)].map((text, i) => (i === 0 ? text : text.charAt(0).toLowerCase() + text.slice(1))).join(", ");
}

const isWake = ({ action }: Effect) => action === "wake" || action === "timed_wake";

export interface Instruction {
  /** The name of the step, transition or rule, and who gets it. */
  where: string[];
  text: string;
}

/** Every text that an agent can get, in full. */
export const instructionsOf = (bundle: WorkflowBundle): Instruction[] =>
  effectsOf(bundle).filter(isWake).flatMap(({ at, target, text }) => (text === undefined ? [] : [{ where: [at, ...target], text }]));

/** A text for people: "[title]" instead of a placeholder such as "{{item.title}}". */
export const plainText = (text: string) => text.replace(/\{\{(.*?)\}\}/gs, (_, inside: string) => {
  const [, literal, name = ""] = /^\s*(?:["']([^"']*)["']|([^\s|]+))/.exec(inside) ?? [];
  return literal ?? `[${name.slice(name.lastIndexOf(".") + 1).replaceAll("_", " ")}]`;
});

export const instructionCount = (count: number) => (count === 1 ? "1 instruction" : `${String(count)} instructions`);

/** The parts of WorkFort that a workflow needs. */
export function needsOf({ hooks, slots }: WorkflowBundle): string[] {
  return [
    ...(slots.some(({ kind }) => kind === "channel") ? ["Chat"] : []),
    ...(slots.some(({ kind }) => kind === "job") ? ["Compute"] : []),
    ...(hooks.some(({ adapterType }) => adapterType === "git-forge") ? ["Code host"] : []),
  ];
}

/** What WorkFort does at a step. */
export interface StepAction {
  sentence: string;
  target: string[];
  /** What it sends or writes. The texts for agents are in instructionsOf(). */
  text: string | undefined;
}

export interface Move {
  name: string;
  to: string;
  /** Who may do it. Undefined if anybody may. */
  who: string | undefined;
  guard: string;
  actions: StepAction[];
}

export interface StepRow {
  name: string;
  approval?: { who: string | undefined; count: number; rules: string[]; rejected: string } | undefined;
  /** Who is started at a set time. */
  wakes: string[] | undefined;
  moves: Move[];
  /** What the rules do there. */
  actions: StepAction[];
}

/** Every step in order, with who does what there. */
export function stepsOf(bundle: WorkflowBundle): StepRow[] {
  const slot = slotLabels(bundle);
  const effects = effectsOf(bundle).filter(({ action }) => action !== "timed_wake");
  const actionsOf = (isHere: (effect: Effect) => boolean) => effects.filter(isHere).map((effect): StepAction => ({
    sentence: sentenceOf(effect.action),
    target: effect.target,
    text: isWake(effect) || effect.text === undefined ? undefined : plainText(effect.text),
  }));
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
      actions: actionsOf(({ transition }) => transition === move.key),
    })),
    actions: actionsOf(({ steps, transition }) => transition === undefined && steps.includes(key)),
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
