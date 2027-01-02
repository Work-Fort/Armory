// SPDX-License-Identifier: Apache-2.0
// The gate for the bundle of a workflow: the file that Flow imports as a template. Its
// rules are in workfort/flow/v1/workflow_bundle.proto, and the contract vectors are in
// test/fixtures. Flow checks everything again. The web app uses this file too.
import { fromJson, toJson, type DescMessage, type JsonValue } from "@bufbuild/protobuf";
import {
  WorkflowBundleSchema,
  type WorkflowBundle,
  type WorkflowBundleRule,
  type WorkflowBundleRuleAction,
  type WorkflowContentBlock,
  type WorkflowFieldHint,
  type WorkflowPreviewExample,
  type WorkflowPreviewField,
  type WorkflowUIConfig,
} from "@workfort/proto";
import { jcs } from "./entry-digest";
import { expressionProblem } from "./expression";
import { HIDDEN, httpsUrl, join, quote, type ManifestError } from "./manifest";
import { secretProblem } from "./secrets";

export const BUNDLE_MAX = 512 * 1024;
const DEPTH_MAX = 16;
/** A file with more problems than this has the rest of them left out. */
const ERRORS_MAX = 50;

export type BundleResult =
  | { ok: true; bundle: WorkflowBundle; /** In bytes. */ size: number }
  | { ok: false; errors: ManifestError[] };

const refuse = (message: string, path = ""): BundleResult => ({ ok: false, errors: [{ path, message }] });

/**
 * What only the text of the file shows, and JSON.parse hides: nesting that is too deep
 * and keys that are used twice. Anything that isn't JSON is left to JSON.parse.
 */
export function textualProblem(text: string): string | undefined {
  const open: (Set<string> | undefined)[] = [];
  const string = /"(?:[^"\\]|\\.)*"/y;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "{" || char === "[") {
      open.push(char === "{" ? new Set() : undefined);
      if (open.length > DEPTH_MAX) return `must be nested at most ${String(DEPTH_MAX)} deep`;
    } else if (char === "}" || char === "]") {
      open.pop();
    } else if (char === '"') {
      string.lastIndex = i;
      const token = string.exec(text)?.[0];
      if (token === undefined) return undefined;
      i += token.length - 1;
      const keys = open.at(-1);
      if (!keys || !/^\s*:/.test(text.slice(i + 1, i + 32))) continue;
      let key: unknown;
      try {
        key = JSON.parse(token);
      } catch {
        return undefined;
      }
      if (keys.has(String(key))) return `has the key ${quote(String(key))} twice`;
      keys.add(String(key));
    }
  }
  return undefined;
}

/** The keys that a bundle doesn't have, also those that ProtoJSON would read, such as camelCase ones. */
function unknownKeys(desc: DescMessage, value: unknown, path: string, errors: ManifestError[]): void {
  // Another type is found when the bundle is decoded.
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  for (const [key, member] of Object.entries(value)) {
    const field = desc.fields.find(({ name }) => name === key);
    const at = join(path, key);
    if (!field) {
      errors.push({ path, message: `has an unknown key ${quote(key)}: a shared workflow can't have it` });
    } else if (field.fieldKind === "message") {
      unknownKeys(field.message, member, at, errors);
    } else if (field.fieldKind === "list" && field.listKind === "message" && Array.isArray(member)) {
      member.forEach((item, i) => { unknownKeys(field.message, item, `${at}[${String(i)}]`, errors); });
    }
  }
}

const canonicalBundle = (bundle: WorkflowBundle) =>
  jcs(toJson(WorkflowBundleSchema, bundle, { useProtoFieldName: true }));

/**
 * Reads the file of a bundle and reports the problems in it. Nothing is repaired: a file
 * in any other form than the one that the contract demands is refused.
 */
export function readBundle(text: string): BundleResult {
  const size = new TextEncoder().encode(text).length;
  if (size > BUNDLE_MAX) return refuse(`must be at most ${String(BUNDLE_MAX)} bytes`);
  if (text.startsWith("PK")) return refuse("must be a JSON file, not an archive");
  const problem = textualProblem(text);
  if (problem !== undefined) return refuse(problem);
  let json: JsonValue;
  try {
    json = JSON.parse(text) as JsonValue;
  } catch {
    return refuse("must be JSON");
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return refuse("must be a JSON object");

  const unknown: ManifestError[] = [];
  unknownKeys(WorkflowBundleSchema, json, "", unknown);
  if (unknown.length > 0) return { ok: false, errors: unknown.slice(0, ERRORS_MAX) };
  let bundle: WorkflowBundle;
  try {
    bundle = fromJson(WorkflowBundleSchema, json);
  } catch {
    return refuse("has a value of the wrong type");
  }
  if (canonicalBundle(bundle) !== text) {
    return refuse("must be exactly as WorkFort exports it: in RFC 8785 form, without spaces, null or default values");
  }
  const rules = new Rules(bundle);
  rules.texts(json, "", "");
  rules.check();
  return rules.errors.length > 0 ? { ok: false, errors: rules.errors } : { ok: true, bundle, size };
}

const KEY = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const NAME = /^[a-z][a-z0-9_]{0,62}$/;
const FLOW_ID = /^(?:ae|apr|bot|ext|flk|hk|ic|ih|ins|polr|prj|prv|rm|stp|th|tpl|tr|trn|voc|wf|wi)_/;
const NUMBER = /^-?(?:0|[1-9][0-9]{0,14})(?:\.[0-9]{1,6})?$/;
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
/** A Go duration. Flow also checks how long it is. */
const DURATION = /^(?:\d+(?:\.\d+)?[hms])+$/;
const CRON = /^[0-9A-Za-z*/,-]+(?: [0-9A-Za-z*/,-]+){4}$/;

const TRIGGERS = new Set([
  "item.created", "item.entered_step", "item.left_step", "item.unblocked", "item.stale", "gate.approved",
  "gate.rejected", "instance.idle", "schedule", "upstream.release.ready", "upstream.release.failed",
  "upstream.issue.opened",
]);
const UPSTREAM = /^upstream\.(?:pull_request|ci)\.(?:\*|[a-z0-9_]+)$/;

/** The fields that Flow reads itself to find out where to act. */
const RESERVED_FIELD =
  /^(?:combine_repo|combine_branch|github_repo|github_pr_\w+|target_repo|repo|branch|base_branch|upstream_branch|published_commit|merge_method|notify_channel|reply_channel|last_hook_error)$/;

/** The fields of each hook. Those with "?" can be empty. */
const HOOKS: Partial<Record<string, readonly string[]>> = {
  "chat post_message": ["channel_slot", "text", "mention_field?"],
  "nexus submit_job": ["job_slot"],
  "git-forge require_commits": [],
  "git-forge publish_branch": [],
  "git-forge open_pr": [],
  "git-forge merge_pr": [],
  "git-forge comment_issue": ["text"],
  "git-forge close_issue": [],
  "flow close_without_publishing": [],
  "flow rework_open_pr": [],
  "flow rework_from_review": [],
  "flow require_reason": [],
};

const BLOCKS: Partial<Record<string, readonly string[]>> = {
  facts: ["fields"],
  text: ["text?", "field?"],
  checklist: ["field"],
  progress: ["field"],
  images: [],
  files: [],
  links: ["links"],
  response: ["field"],
};

const VIEWS = ["kanban", "list"];
const PRIORITIES = ["", "low", "normal", "high", "critical"];
const ITEMS = ["", "source", "created", "linked"];

/** What the filter of a rule can read, without what belongs to one Fort. */
const RULE_NAMES = [
  "event", "item", "source", "created", "vars", "rule", "error", "wip", "ready", "trigger", "type", "action", "result",
  "tag", "repo", "upstream_repo", "commit_sha", "branch", "target_branch", "head_repo", "number", "url", "title",
  "author_association", "run_id", "backfill", "step", "from_step", "to_step", "transition", "comment", "slot", "floor",
  "ready_count", "ready_text", "blocker", "blocker_title", "reason", "idle_since", "idle_for", "idle_seconds", "ci",
  "since", "deploy_changes",
];

/** Most entries of a list or a map, if not 32. */
const LIST_MAX: Partial<Record<string, number>> = {
  steps: 64, transitions: 256, hooks: 128, starter_rules: 50, actions: 10, field_hints: 64, links: 10, preview_screens: 8,
};
const EXAMPLES_MAX = 12;

const MULTILINE = new Set(["description", "prompt", "text", "failure_notice", "question"]);
/** These are checked as expressions, which have a limit of their own. */
const EXPRESSIONS = new Set(["guard", "when"]);

const ARGUMENT = String.raw`(?:"[^"]*"|'[^']*'|[0-9]+|[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*)`;
const PLACEHOLDER = new RegExp(
  String.raw`^\s*${ARGUMENT}\s*(?:\|\s*(?:trimPrefix|trimSuffix|default|truncate|lower|upper|trim|code)\s*(?:\(\s*${ARGUMENT}\s*\)\s*)?)*$`,
);

/** Whether a text has only the placeholders of Flow's rule templates, and nothing of Go's text/template. */
function hasValidPlaceholders(text: string): boolean {
  const [before = "", ...parts] = text.split("{{");
  return !before.includes("}}") && parts.every((part) => {
    const end = part.indexOf("}}");
    return end >= 0 && PLACEHOLDER.test(part.slice(0, end)) && !part.slice(end + 2).includes("}}");
  });
}

const HTML = /<[a-z!/?]/i;
const OTHER_SCHEME = /\b(?:javascript|vbscript)\s*:|\bdata:[a-z]+\/|\b(?!https:)[a-z][a-z0-9+.-]*:\/\//i;

/** For a text that a page shows: no HTML, and no link that is not https. */
const shownProblem = (text: string) =>
  HTML.test(text) ? "must not contain HTML"
  : OTHER_SCHEME.test(text) ? "must not contain links other than https://"
  : undefined;

/** Markdown, without HTML and images. A link of any kind leads to an https address. */
function markdownProblem(text: string): string | undefined {
  if (text.includes("![")) return "must not contain images";
  const targets = [
    ...text.matchAll(/\]\(([^)]*)/g),
    ...text.matchAll(/^[ >]*\[[^\]\n]+\]:\s*(.*)/gm),
  ].map(([, target = ""]) => target.replace(/\s+"[^"]*"\s*$/, "").trim());
  return shownProblem(text) ??
    (targets.some((url) => httpsUrl(url) !== undefined) ? "must not contain links other than https://" : undefined);
}

class Rules {
  readonly errors: ManifestError[] = [];
  private readonly steps = new Set<string>();
  private readonly transitions = new Set<string>();
  /** The kind of each slot. */
  private readonly slots = new Map<string, string>();
  private readonly usedSlots = new Set<string>();
  private readonly hints = new Map<string, WorkflowFieldHint>();

  constructor(private readonly bundle: WorkflowBundle) {}

  private bad(isWrong: boolean, path: string, message: string): void {
    if (isWrong && this.errors.length < ERRORS_MAX) this.errors.push({ path, message });
  }

  private problem(path: string, message: string | undefined): void {
    if (message !== undefined) this.bad(true, path, message);
  }

  /** What holds for every text, list and map, whatever it is for. */
  texts(value: JsonValue, path: string, key: string, isPreview = false): void {
    if (typeof value === "string") {
      this.problem(path, this.textProblem(value, key, isPreview));
    } else if (Array.isArray(value)) {
      const max = key === "options" && path.startsWith("ui_config") ? 50 : (LIST_MAX[key] ?? 32);
      this.bad(value.length > max, path, `must have at most ${String(max)} entries`);
      value.slice(0, max).forEach((item, i) => { this.texts(item, `${path}[${String(i)}]`, key, isPreview); });
    } else if (typeof value === "object" && value !== null) {
      const isMap = key === "vars" || (key === "fields" && !isPreview);
      const entries = Object.entries(value);
      this.bad(isMap && entries.length > 32, path, "must have at most 32 entries");
      for (const [name, member] of entries) {
        if (isMap) this.problem(path, this.textProblem(name, "", false));
        // The values of a map can have several lines, as a text does.
        this.texts(member, join(path, name), isMap ? "text" : name, isPreview || (path.startsWith("preview_screens") && name === "items"));
      }
    }
  }

  private textProblem(value: string, key: string, isPreview: boolean): string | undefined {
    const max = isPreview ? 2000 : key === "name" || key === "label" ? 120 : key === "url" ? 2048 : 4000;
    if (!EXPRESSIONS.has(key) && Array.from(value).length > max) return `must be at most ${String(max)} characters`;
    if (HIDDEN.test(MULTILINE.has(key) ? value.replaceAll("\n", "") : value)) {
      return "must not contain control, invisible or text direction characters";
    }
    return secretProblem(value) ?? (isPreview ? shownProblem(value) : undefined);
  }

  private slot(key: string, kind: string, path: string, isRequired = false): void {
    if (key === "") {
      this.bad(isRequired, path, "is required");
      return;
    }
    this.usedSlots.add(key);
    this.bad(this.slots.get(key) !== kind, path, `must be the key of a slot of the kind "${kind}"`);
  }

  private oneOf(value: string, allowed: readonly string[], path: string): void {
    this.bad(!allowed.includes(value), path, `must be ${allowed.filter((item) => item !== "").map((item) => `"${item}"`).join(" or ")}`);
  }

  private key(value: string, seen: Set<string> | Map<string, unknown>, path: string, pattern = KEY): void {
    this.bad(!pattern.test(value), path, `must match ${pattern.source}`);
    this.bad(seen.has(value), path, `${quote(value)} is used twice`);
  }

  private placeholders(text: string, path: string, isRequired = false): void {
    this.bad(isRequired && !text.trim(), path, "must not be empty");
    this.bad(!hasValidPlaceholders(text), path, "may only have placeholders such as {{item.title}}");
  }

  /** For a text without any placeholders. */
  private plain(text: string, path: string, isRequired = false): void {
    this.bad(isRequired && !text.trim(), path, "must not be empty");
    this.bad(text.includes("{{"), path, "must not have placeholders");
  }

  /** Only the fields that go with a type may be set, and those without "?" must be. */
  private only(message: object, allowed: readonly string[], fields: readonly string[], path: string): void {
    for (const name of fields) {
      const value = (message as Record<string, string | unknown[]>)[name.replace(/_(.)/g, (_, char: string) => char.toUpperCase())];
      const isSet = value !== undefined && value.length > 0;
      this.bad(isSet && !allowed.includes(name) && !allowed.includes(`${name}?`), `${path}.${name}`, "is not allowed here");
      this.bad(!isSet && allowed.includes(name), `${path}.${name}`, "is required");
    }
  }

  private writes(fields: Record<string, string>, path: string): void {
    for (const [name, value] of Object.entries(fields)) {
      this.field(name, `${path}.${name}`);
      this.placeholders(value, `${path}.${name}`);
    }
  }

  /** A field that the workflow writes. */
  private field(name: string, path: string): void {
    this.bad(!NAME.test(name), path, `must match ${NAME.source}`);
    this.bad(RESERVED_FIELD.test(name), path, "is a field that says where WorkFort acts, which a workflow can't set");
  }

  check(): void {
    const { bundle } = this;
    this.bad(bundle.schemaVersion !== 1, "schema_version", "must be 1");
    this.bad(!KEY.test(bundle.key) || FLOW_ID.test(bundle.key), "key", "must be lowercase letters, digits, - and _, and not look like an ID");
    this.plain(bundle.name, "name", true);
    this.plain(bundle.description, "description");
    this.bad(bundle.steps.length === 0, "steps", "must have at least one entry");

    bundle.slots.forEach((slot, i) => {
      const at = `slots[${String(i)}]`;
      this.key(slot.key, this.slots, `${at}.key`, NAME);
      this.slots.set(slot.key, slot.kind);
      this.oneOf(slot.kind, ["role", "agent", "channel", "job"], `${at}.kind`);
      this.plain(slot.label, `${at}.label`, true);
      this.plain(slot.description, `${at}.description`);
      this.bad(slot.optional && slot.kind === "role", `${at}.optional`, "is not allowed for a role");
    });
    bundle.steps.forEach((step, i) => {
      this.key(step.key, this.steps, `steps[${String(i)}].key`);
      this.steps.add(step.key);
    });
    this.checkSteps();
    this.checkTransitions();
    this.checkHooks();
    const rules = new Set<string>();
    bundle.starterRules.forEach((rule, i) => {
      const at = `starter_rules[${String(i)}]`;
      this.key(rule.key, rules, `${at}.key`);
      rules.add(rule.key);
      this.checkRule(rule, at);
    });
    bundle.slots.forEach(({ key }, i) => {
      this.bad(!this.usedSlots.has(key), `slots[${String(i)}]`, "is not used");
    });
    if (bundle.uiConfig) this.checkView(bundle.uiConfig);
    this.checkPreview();
  }

  private checkSteps(): void {
    this.bundle.steps.forEach(({ name, type, approval, timedWake }, i) => {
      const at = `steps[${String(i)}]`;
      this.plain(name, `${at}.name`, true);
      this.oneOf(type, ["task", "gate"], `${at}.type`);
      this.bad((type === "gate") !== (approval !== undefined), `${at}.approval`, "is required for a gate, and only allowed there");
      if (approval) {
        const path = `${at}.approval`;
        this.oneOf(approval.mode, ["any", "unanimous"], `${path}.mode`);
        this.bad(approval.requiredApprovers < 1, `${path}.required_approvers`, "must be at least 1");
        this.slot(approval.approverRoleSlot, "role", `${path}.approver_role_slot`);
        this.bad(approval.rejectionStep !== "" && !this.steps.has(approval.rejectionStep), `${path}.rejection_step`, "must be the key of a step");
        this.oneOf(approval.subjectKind, ["", "work_item_content"], `${path}.subject_kind`);
      }
      if (timedWake) {
        const path = `${at}.timed_wake`;
        this.bad(!NAME.test(timedWake.atField), `${path}.at_field`, `must match ${NAME.source}`);
        this.bad(timedWake.defaultTimeUtc !== "" && !TIME.test(timedWake.defaultTimeUtc), `${path}.default_time_utc`, 'must be a time such as "08:00"');
        this.slot(timedWake.agentSlot, "agent", `${path}.agent_slot`);
        const rest = timedWake.prompt.replaceAll(/\{\{(?:work_item_id|item\.title)\}\}/g, "");
        this.bad(!timedWake.prompt.trim(), `${path}.prompt`, "is required");
        this.bad(rest.includes("{{"), `${path}.prompt`, "may only have the placeholders {{work_item_id}} and {{item.title}}");
      }
    });
  }

  private checkTransitions(): void {
    this.bundle.transitions.forEach((transition, i) => {
      const at = `transitions[${String(i)}]`;
      this.key(transition.key, this.transitions, `${at}.key`);
      this.transitions.add(transition.key);
      this.plain(transition.name, `${at}.name`, true);
      this.bad(!this.steps.has(transition.fromStep), `${at}.from_step`, "must be the key of a step");
      this.bad(!this.steps.has(transition.toStep), `${at}.to_step`, "must be the key of a step");
      if (transition.guard !== "") {
        this.problem(`${at}.guard`, expressionProblem(transition.guard, { names: ["item", "approval"] }));
      }
      this.slot(transition.requiredRoleSlot, "role", `${at}.required_role_slot`);
    });
  }

  private checkHooks(): void {
    this.bundle.hooks.forEach((hook, i) => {
      const at = `hooks[${String(i)}]`;
      this.bad(!this.transitions.has(hook.transition), `${at}.transition`, "must be the key of a transition");
      const kind = `${hook.adapterType} ${hook.action}`;
      const allowed = Object.hasOwn(HOOKS, kind) ? HOOKS[kind] : undefined;
      this.bad(!allowed, `${at}.action`, `${quote(kind)} is not something that a shared workflow can do`);
      if (allowed) this.only(hook, allowed, ["channel_slot", "job_slot", "text", "mention_field"], at);
      this.slot(hook.channelSlot, "channel", `${at}.channel_slot`);
      this.slot(hook.jobSlot, "job", `${at}.job_slot`);
      this.placeholders(hook.text, `${at}.text`);
      this.bad(hook.mentionField !== "" && !NAME.test(hook.mentionField), `${at}.mention_field`, `must match ${NAME.source}`);
    });
  }

  private checkRule(rule: WorkflowBundleRule, at: string): void {
    this.bad(!TRIGGERS.has(rule.on) && !UPSTREAM.test(rule.on), `${at}.on`, `${quote(rule.on)} is not an event that a shared workflow can use`);
    const goesWith = (value: string, trigger: string, key: string) => {
      this.bad((rule.on === trigger) !== (value !== ""), `${at}.${key}`, `is required for "${trigger}", and only allowed there`);
    };
    goesWith(rule.schedule, "schedule", "schedule");
    goesWith(rule.after, "item.stale", "after");
    this.bad(rule.schedule !== "" && !CRON.test(rule.schedule), `${at}.schedule`, "must be a cron expression with 5 fields");
    this.bad(rule.floor !== 0 && rule.on !== "instance.idle", `${at}.floor`, 'is only allowed for "instance.idle"');
    for (const [key, value] of [["cooldown", rule.cooldown], ["after", rule.after]] as const) {
      this.bad(value !== "" && !DURATION.test(value), `${at}.${key}`, 'must be a duration such as "6h"');
    }
    for (const [name, value] of Object.entries(rule.vars)) {
      this.bad(!NAME.test(name), `${at}.vars.${name}`, `must match ${NAME.source}`);
      this.plain(value, `${at}.vars.${name}`);
    }
    if (rule.when !== "") {
      const scope = { names: [...RULE_NAMES, ...Object.keys(rule.vars)], methods: ["glob"] };
      this.problem(`${at}.when`, expressionProblem(rule.when, scope));
    }
    this.placeholders(rule.failureNotice, `${at}.failure_notice`);
    this.bad(rule.actions.length === 0, `${at}.actions`, "must have at least one entry");
    rule.actions.forEach((action, i) => { this.checkAction(action, `${at}.actions[${String(i)}]`); });
  }

  private checkAction({ kind }: WorkflowBundleRuleAction, at: string): void {
    switch (kind.case) {
      case undefined:
        this.bad(true, at, "must have an action");
        break;
      case "createItem":
        this.placeholders(kind.value.title, `${at}.create_item.title`, true);
        this.placeholders(kind.value.description, `${at}.create_item.description`);
        this.oneOf(kind.value.priority, PRIORITIES, `${at}.create_item.priority`);
        this.writes(kind.value.fields, `${at}.create_item.fields`);
        break;
      case "transition":
        this.oneOf(kind.value.item, ITEMS, `${at}.transition.item`);
        this.bad(!this.transitions.has(kind.value.transition), `${at}.transition.transition`, "must be the key of a transition");
        this.plain(kind.value.linkType, `${at}.transition.link_type`);
        break;
      case "updateFields":
        this.oneOf(kind.value.item, ITEMS, `${at}.update_fields.item`);
        this.plain(kind.value.linkType, `${at}.update_fields.link_type`);
        this.writes(kind.value.fields, `${at}.update_fields.fields`);
        break;
      case "post":
        this.slot(kind.value.channelSlot, "channel", `${at}.post.channel_slot`, true);
        this.placeholders(kind.value.text, `${at}.post.text`, true);
        kind.value.mentionSlots.forEach((slot, i) => { this.slot(slot, "agent", `${at}.post.mention_slots[${String(i)}]`, true); });
        break;
      case "link":
        this.oneOf(kind.value.from, ["", "source", "created"], `${at}.link.from`);
        this.oneOf(kind.value.to, ["", "source", "created"], `${at}.link.to`);
        this.plain(kind.value.type, `${at}.link.type`);
        break;
      case "gateCard":
        this.slot(kind.value.channelSlot, "channel", `${at}.gate_card.channel_slot`, true);
        this.placeholders(kind.value.question, `${at}.gate_card.question`);
        kind.value.options.forEach((option, i) => {
          const path = `${at}.gate_card.options[${String(i)}]`;
          this.plain(option.label, `${path}.label`, true);
          this.oneOf(option.action, ["approve", "reject"], `${path}.action`);
          this.bad(
            option.transition !== "" && (option.action !== "approve" || !this.transitions.has(option.transition)),
            `${path}.transition`, "must be the key of a transition, for an approval",
          );
        });
        break;
      case "wake":
        this.slot(kind.value.agentSlot, "agent", `${at}.wake.agent_slot`, true);
        this.plain(kind.value.prompt, `${at}.wake.prompt`, true);
        break;
      case "restartWorker":
        break;
    }
  }

  private checkView(view: WorkflowUIConfig): void {
    const at = "ui_config";
    this.oneOf(view.defaultView, ["", ...VIEWS], `${at}.default_view`);
    view.views.forEach((name, i) => { this.oneOf(name, VIEWS, `${at}.views[${String(i)}]`); });
    for (const [key, names] of [["card_fields", view.cardFields], ["table_columns", view.tableColumns]] as const) {
      names.forEach((name, i) => { this.bad(!NAME.test(name), `${at}.${key}[${String(i)}]`, `must match ${NAME.source}`); });
    }
    view.collapsedSteps.forEach((step, i) => {
      this.bad(!this.steps.has(step), `${at}.collapsed_steps[${String(i)}]`, "must be the key of a step");
    });
    view.fieldHints.forEach((hint, i) => {
      const path = `${at}.field_hints[${String(i)}]`;
      this.key(hint.key, this.hints, `${path}.key`, NAME);
      this.hints.set(hint.key, hint);
      this.oneOf(hint.type, ["string", "string_list", "enum", "boolean", "number", "markdown"], `${path}.type`);
      this.shown(hint.label, `${path}.label`);
      this.shown(hint.description, `${path}.description`);
      this.bad((hint.type === "enum") !== (hint.options.length > 0), `${path}.options`, 'is required for "enum", and only allowed there');
      hint.options.forEach((option, j) => { this.shown(option, `${path}.options[${String(j)}]`); });
    });
    view.contentBlocks.forEach((block, i) => { this.checkBlock(block, `${at}.content_blocks[${String(i)}]`); });
  }

  /** A text that is shown to people as part of an item. */
  private shown(text: string, path: string): void {
    this.plain(text, path);
    this.problem(path, shownProblem(text));
  }

  private checkBlock(block: WorkflowContentBlock, at: string): void {
    const allowed = Object.hasOwn(BLOCKS, block.type) ? BLOCKS[block.type] : undefined;
    this.bad(!allowed, `${at}.type`, `${quote(block.type)} is not a part that a page can have`);
    if (allowed) this.only(block, allowed, ["field", "fields", "text", "links"], at);
    this.bad(block.type === "text" && (block.text === "") === (block.field === ""), at, "must have either text or field");
    this.bad(block.fields.length > 4, `${at}.fields`, "must have at most 4 entries");
    [block.field, ...block.fields].forEach((name) => {
      this.bad(name !== "" && !NAME.test(name), at, `has a field name that must match ${NAME.source}`);
    });
    this.shown(block.label, `${at}.label`);
    this.plain(block.text, `${at}.text`);
    this.problem(`${at}.text`, markdownProblem(block.text));
    block.links.forEach((link, i) => {
      this.shown(link.label, `${at}.links[${String(i)}].label`);
      this.bad(!link.label.trim(), `${at}.links[${String(i)}].label`, "must not be empty");
      this.problem(`${at}.links[${String(i)}].url`, httpsUrl(link.url));
    });
  }

  private checkPreview(): void {
    const names = new Set<string>();
    let examples = 0;
    this.bundle.previewScreens.forEach((screen, i) => {
      const at = `preview_screens[${String(i)}]`;
      this.plain(screen.name, `${at}.name`, true);
      this.problem(`${at}.name`, shownProblem(screen.name));
      this.bad(names.has(screen.name), `${at}.name`, `${quote(screen.name)} is used twice`);
      names.add(screen.name);
      this.oneOf(screen.kind, ["list", "board", "item", "form"], `${at}.kind`);
      const isOne = screen.kind === "item" || screen.kind === "form";
      this.bad(isOne && screen.items.length !== 1, `${at}.items`, "must have exactly one entry");
      examples += screen.items.length;
      screen.items.forEach((item, j) => { this.checkExample(item, `${at}.items[${String(j)}]`); });
    });
    this.bad(examples > EXAMPLES_MAX, "preview_screens", `must have at most ${String(EXAMPLES_MAX)} items together`);
  }

  private checkExample(item: WorkflowPreviewExample, at: string): void {
    this.plain(item.title, `${at}.title`, true);
    this.plain(item.description, `${at}.description`);
    this.bad(!this.steps.has(item.step), `${at}.step`, "must be the key of a step");
    this.oneOf(item.priority, PRIORITIES, `${at}.priority`);
    const seen = new Set<string>();
    item.fields.forEach((field, i) => {
      const path = `${at}.fields[${String(i)}]`;
      const hint = this.hints.get(field.key);
      this.field(field.key, `${path}.key`);
      this.bad(seen.has(field.key), `${path}.key`, `${quote(field.key)} is used twice`);
      seen.add(field.key);
      this.bad(!hint, `${path}.key`, "must be the key of a field hint");
      this.bad(hint !== undefined && !isOfType(field, hint), path, `is not a value for the type "${hint?.type ?? ""}"`);
      if (hint?.type === "markdown" && field.value.case === "text") this.problem(path, markdownProblem(field.value.value));
    });
  }
}

function isOfType({ value }: WorkflowPreviewField, { type, options }: WorkflowFieldHint): boolean {
  switch (value.case) {
    case "text":
      return type === "string" || type === "markdown" || (type === "enum" && options.includes(value.value));
    case "textList":
      return type === "string_list";
    case "number":
      return type === "number" && NUMBER.test(value.value);
    case "boolean":
      return type === "boolean";
    case undefined:
      return false;
  }
}
