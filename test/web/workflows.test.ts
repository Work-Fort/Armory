// SPDX-License-Identifier: Apache-2.0
// The pages of the workflows with a fake server.
import { create, fromJson, type JsonObject } from "@bufbuild/protobuf";
import { UserProfileSchema, WorkflowBundleSchema, type WorkflowBundle } from "@workfort/proto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "../../web/src/app";
import { diffJson } from "../../web/src/lib/diff";
import { session } from "../../web/src/lib/session";
import { abilitiesOf, abilitySummary, instructionsOf, needsOf, plainText, sentenceOf, stepsOf } from "../../web/src/lib/workflow";
import { bundleVectors, bundleWith, exampleWorkflow, fullBundle } from "../fixtures/workflow-vectors";
import { choose, find, serve, show, type } from "./setup";

const HOST = "https://armory.test";
const fullMessage = fromJson(WorkflowBundleSchema, fullBundle.bundle);
const text = (root: Element | null | undefined) => (root?.textContent ?? "").replace(/\s+/g, " ").trim();
const texts = (root: Element, selector: string) => [...root.querySelectorAll(selector)].map(text);

const entry = (change: JsonObject = {}) => ({
  ...exampleWorkflow("purchases", { min_flow_version: "0.210.0" }),
  bundle_digest: fullBundle.bundle_digest,
  bundle_size_bytes: fullBundle.bundle_size_bytes,
  bundle_url: `${HOST}/workflows/sha256/${fullBundle.bundle_digest.replace("sha256:", "")}.json`,
  entry_digest: fullBundle.bundle_digest,
  ...change,
});
const listed = (change?: JsonObject) => ({ workflow: entry(change), owner_login: "me", created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z" });

/** The server of one workflow, whose file is `bundle`. */
function serveWorkflow(bundle = fullBundle.canonical, change?: JsonObject): string[] {
  const requests: string[] = [];
  vi.stubGlobal("fetch", (path: string) => {
    requests.push(path);
    if (path === "/api/v1/me") return Promise.resolve(Response.json({ authenticated: false }));
    if (path.startsWith("/api/v1/workflows/")) return Promise.resolve(Response.json({ workflow: listed(change) }));
    if (path.startsWith("/workflows/sha256/")) return Promise.resolve(new Response(bundle));
    return Promise.resolve(new Response(null, { status: 404 }));
  });
  return requests;
}

beforeEach(() => {
  session.known = true;
  session.user = create(UserProfileSchema, { githubUserId: 7n, githubLogin: "me" });
});

/** Everything that can act, load or run. */
const LIVE = "a, button, input, select, textarea, form, img, picture, video, audio, source, iframe, object, embed, link, script, style, svg, [href], [src], [srcset], [tabindex], [contenteditable], [onclick], [onerror], [onload]";

/** A bundle with every hook and every action, also those that no bundle can have yet. */
const everything = (): WorkflowBundle => {
  const hook = (adapterType: string, action: string, more = {}) => ({ transition: "start", adapterType, action, ...more });
  return create(WorkflowBundleSchema, {
    name: "Everything",
    steps: [{ key: "a", name: "First", timedWake: { atField: "due", agentSlot: "helper", prompt: "TIMED {{item.title}}" } }, { key: "b", name: "Second" }],
    transitions: [{ key: "start", name: "Start", fromStep: "a", toStep: "b" }],
    slots: [
      { key: "helper", kind: "agent", label: "The helper" }, { key: "news", kind: "channel", label: "The news" }, { key: "build", kind: "job", label: "The build" },
    ],
    hooks: [
      hook("chat", "post_message", { channelSlot: "news", text: "HOOK MESSAGE", mentionField: "asker" }), hook("nexus", "submit_job", { jobSlot: "build" }),
      ...["require_commits", "publish_branch", "open_pr", "merge_pr", "close_issue", "promote_release"].map((action) => hook("git-forge", action)),
      hook("git-forge", "comment_issue", { text: "COMMENT" }), hook("flow", "memory_review"), 
      ...["close_without_publishing", "rework_open_pr", "rework_from_review", "require_reason"].map((action) => hook("flow", action)),
    ],
    starterRules: [{
      key: "rule",
      failureNotice: "FAILURE NOTICE",
      actions: [
        { kind: { case: "wake", value: { agentSlot: "helper", prompt: "WAKE\nwith two lines" } } },
        { kind: { case: "post", value: { channelSlot: "news", text: "POST", mentionSlots: ["helper"] } } },
        { kind: { case: "gateCard", value: { channelSlot: "news", question: "QUESTION", options: [{ label: "OPTION", action: "approve", transition: "start" }] } } },
        { kind: { case: "createItem", value: { title: "NEW TITLE", description: "NEW TEXT", fields: { size: "L" } } } },
        { kind: { case: "transition", value: { item: "", transition: "start" } } },
        { kind: { case: "updateFields", value: { fields: { asked: "yes" } } } },
        { kind: { case: "link", value: { type: "blocks" } } },
        { kind: { case: "restartWorker", value: {} } },
      ],
    }],
  });
};

/** The approved words. */
const SENTENCES: Record<string, string> = {
  require_commits: "Checks that there is new code before moving on",
  publish_branch: "Upload code to the code host",
  open_pr: "Open a pull request",
  comment_issue: "Comment on issues and pull requests",
  close_issue: "Close issues",
  merge_pr: "Merge code",
  promote_release: "Publish a release, only after somebody approved it",
  submit_job: "Run a job in Compute",
  post_message: "Send messages in Chat",
  create_item: "Add work items",
  transition: "Move work items to another step",
  update_fields: "Change details of work items",
  link: "Connect work items",
  gate_card: "Ask for a decision in Chat",
  memory_review: "Start a memory review",
  wake: "Start agents",
  restart_worker: "Start an agent's work again",
  timed_wake: "Start agents at a set time",
  close_without_publishing: "Close work items without publishing",
  rework_open_pr: "Send work back while its pull request is open",
  rework_from_review: "Send work back after a review",
  require_reason: "Ask for a reason before moving on",
};

describe("TestWorkflowPreviewNoEffects", () => {
  it("shows every named screen with its examples, and nothing in it can be used", async () => {
    const preview = show("armory-workflow-preview", { bundle: fullMessage });
    await find(preview, ".preview-thumb");
    const screens = fullMessage.previewScreens;
    expect(texts(preview, ".preview-name")).toEqual(["All releases", "Waiting for approval", "One release", "New release"]);
    for (const [i, screen] of screens.entries()) {
      preview.querySelectorAll<HTMLElement>(".preview-thumb")[i]?.click();
      const frame = await find(preview, `.preview-frame[data-screen="${screen.name}"]`);
      expect(texts(preview, ".preview-thumb[aria-pressed=true] .preview-name")).toEqual([screen.name]);
      expect(frame.getAttribute("aria-label")).toBe(screen.name);
      expect(frame.firstElementChild?.hasAttribute("inert")).toBe(true);
      for (const item of screen.items) expect(text(frame), screen.name).toContain(item.title);
    }
    // The pictures are made of text only. All that can be used are the buttons that choose one.
    for (const picture of preview.querySelectorAll(".pv")) {
      expect(picture.querySelector(LIVE)).toBeNull();
      expect(picture.closest("[inert]")).not.toBeNull();
    }
    expect([...preview.querySelectorAll("a, button, input, form")].every((element) => element.matches(".preview-thumb"))).toBe(true);
  });

  it("shows what the examples say: steps, fields, lists, numbers and links as text", async () => {
    const preview = show("armory-workflow-preview", { bundle: fullMessage });
    const frame = await find(preview, ".preview-frame");
    expect(texts(frame, ".pv-head span:first-child")).toEqual(["Planned", "In progress", "Approval", "Released"]);
    expect(text(frame)).toContain("Risk: low");
    preview.querySelectorAll<HTMLElement>(".preview-thumb")[2]?.click();
    await find(preview, ".preview-frame .pv-item");
    expect(text(frame)).toContain("Fill in the **checks** before you submit.");
    expect(text(frame)).toContain("Release guide example.org");
    expect(frame.textContent).toContain("Works with **large** files.\nNeeds a guide.");
    preview.querySelectorAll<HTMLElement>(".preview-thumb")[3]?.click();
    await find(preview, ".preview-frame .pv-form");
    expect(texts(frame, ".pv-entry .pv-muted")).toEqual(["Title", "Risk", "Checks", "Progress", "Announce it", "Notes"]);
  });

  it("runs, loads and sends nothing, whatever the texts are", async () => {
    const attack = `<img src=x onerror="globalThis.hacked = 1"><script>globalThis.hacked = 1</script><a href="javascript:hacked=1">x</a>`;
    // A server would have refused these. The page must not depend on that.
    const spoil = (value: unknown): unknown => typeof value === "string" && !["key", "step"].includes(value) ? `${value}${attack}` : value;
    const bundle = fromJson(WorkflowBundleSchema, JSON.parse(JSON.stringify(fullBundle.bundle, (key, value: unknown) =>
      ["name", "title", "text", "label", "prompt", "question", "guard", "failure_notice", "url"].includes(key) ? spoil(value) : value)) as JsonObject);
    const calls = serve(() => [500]);
    const preview = show("armory-workflow-preview", { bundle });
    await find(preview, ".preview-thumb");
    for (const thumb of preview.querySelectorAll<HTMLElement>(".preview-thumb")) {
      thumb.click();
      await (preview as HTMLElement & { updateComplete: Promise<unknown> }).updateComplete;
      const frame = await find(preview, ".preview-frame");
      for (const element of frame.querySelectorAll<HTMLElement>("*")) element.click();
      expect(preview.querySelector("img, script, a, [onerror]")).toBeNull();
      expect(text(frame)).toContain("<script>");
    }
    expect(calls).toEqual([]);
    expect(globalThis).not.toHaveProperty("hacked");
    expect(location.pathname).toBe("/");
  });

  it("says everything that the bundle may do in the approved words, with the yellow sign on three of them only", async () => {
    for (const [action, sentence] of Object.entries(SENTENCES)) expect(sentenceOf(action)).toBe(sentence);
    const found = abilitiesOf(everything());
    expect(Object.fromEntries(found.map(({ action, sentence }) => [action, sentence]))).toEqual(SENTENCES);
    expect(found.filter(({ isCareful }) => isCareful).map(({ action }) => action).sort()).toEqual(["merge_pr", "promote_release", "submit_job"]);

    serveWorkflow();
    history.replaceState(null, "", "/workflows/purchases/permissions");
    const app = show("armory-app");
    await find(app, "[data-ability]");
    const shown = [...app.querySelectorAll("[data-ability]")];
    expect(shown.map((item) => text(item.querySelector("strong")))).toEqual(abilitiesOf(fullMessage).map(({ sentence }) => sentence));
    expect(shown.filter((item) => item.querySelector("[data-sign=warning]")).map((item) => item.getAttribute("data-ability")).sort()).toEqual(["merge_pr", "submit_job"]);
    expect(text(app.querySelector("void-page-head"))).toBe("Purchases What it may do Nothing starts until you set it up.");
    // One line each, and none of the author's texts.
    expect(Object.fromEntries(shown.map((item) => [item.getAttribute("data-ability"), texts(item, "p").join("|")]))).toEqual({
      wake: "At 2 of 4 steps", timed_wake: "At 2 of 4 steps", post_message: "At 1 of 4 steps", gate_card: "At 1 of 4 steps",
      update_fields: "At 1 of 4 steps", close_without_publishing: "At 1 of 4 steps", require_commits: "At 1 of 4 steps",
      merge_pr: "At 1 of 4 steps", submit_job: "At 1 of 4 steps. Nothing runs until you choose the job.",
    });
    expect(app.querySelector(".quoted")).toBeNull();
    expect(text(app)).not.toContain("{{");
  });

  it("shows every text that an agent gets, in full", async () => {
    const told = instructionsOf(everything()).map((item) => item.text);
    expect([...told].sort()).toEqual(["HOOK MESSAGE", "POST", "TIMED {{item.title}}", "WAKE\nwith two lines"]);
    // Flow also counts what goes to Chat only. Nothing that it names is left out of both lists.
    const flow = bundleVectors.responses.flatMap(({ body }) => (body.summary as Partial<typeof body.summary> | undefined)?.prompts ?? []).map((prompt) => prompt.text);
    const everywhere = [
      ...instructionsOf(fullMessage),
      ...stepsOf(fullMessage).flatMap(({ moves, actions }) => [...moves.flatMap((move) => move.actions), ...actions]),
    ].map((item) => item.text ?? "").join("\n");
    expect(flow.length).toBeGreaterThan(0);
    for (const prompt of flow) expect(everywhere.includes(prompt) || everywhere.includes(plainText(prompt)), prompt).toBe(true);

    serveWorkflow();
    history.replaceState(null, "", "/workflows/purchases/instructions");
    const app = show("armory-app");
    await find(app, "[data-instruction]");
    const quoted = [...app.querySelectorAll("[data-instruction] .quoted")].map((element) => element.textContent);
    expect(quoted).toEqual(instructionsOf(fullMessage).map((item) => item.text));
    for (const prompt of ["{{item.title}} ({{work_item_id}}) is due today. Start it or say why not.", "This item has not moved for a day. Find out why."]) expect(quoted).toContain(prompt);
  });
});

describe("the page of a workflow", () => {
  it("has the three rows, the facts and the way to install it", async () => {
    session.user = undefined;
    const requests = serveWorkflow();
    history.replaceState(null, "", "/workflows/purchases");
    const app = show("armory-app");
    await find(app, "[data-row]");
    expect(text(app.querySelector(".back"))).toBe("All workflows");
    expect(texts(app, "[data-row] strong")).toEqual(["Steps", "What it may do", "What agents are told"]);
    expect(text(app.querySelector("[data-row=steps] .muted"))).toBe("Planned, In progress, Approval, Released");
    expect(text(app.querySelector("[data-row=instructions] .muted"))).toBe("4 instructions");
    expect(texts(app, ".facts dt")).toEqual(["Security check", "Version", "Made by", "License", "Needs", "Tags"]);
    expect(text(app.querySelector("[data-check]"))).toBe("Not checked yet");
    expect(texts(app, ".facts dd")[4]).toBe("Chat, Compute, Code host, Workflows 0.210.0 or later");
    expect(text(app.querySelector(".detail-side"))).toContain("Add to your Fort In WorkFort, open Apps, then Workflows.");

    // The lists belong to the page: nothing is loaded again for them.
    const before = requests.length;
    for (const [list, title] of [["steps", "Steps"], ["permissions", "What it may do"], ["instructions", "What agents are told"]] as const) {
      (await find(app, `[data-row=${list}]`)).click();
      await vi.waitFor(() => { expect(text(app.querySelector("h1"))).toBe(title); });
      expect(location.pathname).toBe(`/workflows/purchases/${list}`);
      const back = await find(app, ".back");
      expect(text(back)).toBe("Purchases");
      back.click();
      await find(app, "[data-row]");
    }
    expect(requests.length).toBe(before);
    expect(requests.filter((path) => path !== "/api/v1/me")).toEqual(["/api/v1/workflows/purchases", new URL(entry().bundle_url).pathname]);
  });

  it("shows nothing of a file that isn't the published one, or that is elsewhere", async () => {
    for (const [bundle, change, requests] of [
      [bundleWith(["name"], "Other"), undefined, 2],
      [fullBundle.canonical, { bundle_url: "https://elsewhere.example/x.json" }, 1],
    ] as const) {
      const sent = serveWorkflow(bundle, change);
      history.replaceState(null, "", "/workflows/purchases");
      const page = show("armory-workflow", { workflow: "purchases", list: "" });
      await find(page, "void-alert");
      expect(page.querySelector("[data-row], .pv")).toBeNull();
      expect(text(page.querySelector(".facts"))).toContain("Not checked yet");
      expect(sent).toHaveLength(requests);
      document.body.replaceChildren();
    }
  });

  it("lists every step in order, with who does what", () => {
    const steps = stepsOf(fullMessage);
    expect(steps.map(({ name }) => name)).toEqual(["Planned", "In progress", "Approval", "Released"]);
    expect(steps[2]?.approval).toMatchObject({ who: "Who approves a release", count: 1, rejected: "In progress", rules: ["Only people can decide", "Nobody can approve their own work"] });
    expect(steps[2]?.moves).toEqual([{ name: "Release", to: "Released", who: "Who approves a release", guard: "", actions: [
      { sentence: "Merge code", target: [], text: undefined },
      { sentence: "Send messages in Chat", target: ["Channel for updates"], text: "Released: [title] ([risk] risk)" },
      { sentence: "Start agents", target: ["requester"], text: undefined },
    ] }]);
    expect(steps[2]?.actions).toEqual([
      { sentence: "Ask for a decision in Chat", target: ["Channel for updates"], text: "[team]: release [title]?\n• Release it" },
      { sentence: "Change details of work items", target: [], text: "asked: yes" },
      { sentence: "Send messages in Chat", target: [], text: "Could not ask about [title]: [error]" },
    ]);
    expect(steps[1]?.actions).toEqual([{ sentence: "Start agents", target: ["Agent that reviews changes"], text: undefined }]);
    expect(steps[3]?.actions).toEqual([]);
    expect(steps[1]?.moves[0]?.guard).toContain("size(item.fields.checks)");
  });

  it("shows the messages below their step, without raw placeholders", async () => {
    serveWorkflow();
    history.replaceState(null, "", "/workflows/purchases/steps");
    const app = show("armory-app");
    await find(app, "[data-step]");
    const quoted = [...app.querySelectorAll("[data-step]")].map((step) => texts(step, ".quoted"));
    expect(quoted).toEqual([[], [], ["Released: [title] ([risk] risk)", "[team]: release [title]? • Release it", "asked: yes", "Could not ask about [title]: [error]"], []]);
    expect(text(app)).not.toContain("{{");
    expect(plainText(`{{ item.fields.due_on | default("x") }} {{"now"}} {{'then'}} {{team}} {{`)).toBe("[due on] now then [team] {{");
  });

  it("never says fewer steps than a rule can act at", () => {
    const stepsWith = (when: string) => {
      const bundle = structuredClone(fullBundle.bundle) as { starter_rules: JsonObject[] };
      const [rule] = bundle.starter_rules;
      bundle.starter_rules = [{ ...rule, when }];
      return stepsOf(fromJson(WorkflowBundleSchema, bundle as unknown as JsonObject)).filter(({ actions }) => actions.length > 0).length;
    };
    for (const when of [`step == "approval"`, `item.step == "approval" && item.fields.risk != "low"`, `size(item.tags) > 0 && step == "approval"`]) {
      expect(stepsWith(when), when).toBe(1);
    }
    for (const when of [
      "", `item.fields.risk == "high"`, `step != "approval"`, `step == "approval" || true`, `(true && step == "approval" && true) == false`,
      `[true && step == "approval" && true].size() > 0`, `item.title != ' && step == "approval" && '`, `true // && step == "approval"`,
      `item.title != """ && step == "approval" && """`, `item.title != "\\" && step == \"approval\" && "`, `true ? true : true && step == "approval"`,
    ]) expect(stepsWith(when), when).toBe(4);
  });

  it("has an icon for its category, and its own one if there is one", async () => {
    const iconFor = async (change: JsonObject) => {
      serveWorkflow(undefined, change);
      const page = show("armory-workflow", { workflow: "purchases", list: "" });
      const icon = await find(page, ".detail-title .app-icon");
      page.remove();
      return icon;
    };
    const categories = ["approvals", "development", "operations", "planning", "support", "other"];
    const drawn = await Promise.all(categories.map(async (category) => (await iconFor({ category })).innerHTML));
    expect(new Set(drawn).size).toBe(categories.length);
    for (const category of ["finance", "constructor"]) expect((await iconFor({ category })).hasAttribute("data-generic"), category).toBe(true);
    expect((await iconFor({ icon_url: `${HOST}/icons/${"ab".repeat(32)}.png` })).getAttribute("src")).toBe(`/icons/${"ab".repeat(32)}.png`);
  });

  it("sums up in one line", () => {
    const some = abilitiesOf(everything()).filter(({ action }) => ["wake", "timed_wake", "post_message", "submit_job"].includes(action));
    expect(abilitySummary(some)).toBe("Start agents, send messages, run a job");
    expect(needsOf(create(WorkflowBundleSchema, {}))).toEqual([]);
  });
});

it("lists the workflows like the apps, without their pictures", async () => {
  history.replaceState(null, "", "/workflows");
  const calls = serve(({ path }) => [200, path === "/api/v1/me" ? { authenticated: false } : path.includes("categories")
    ? { categories: [{ name: "finance", count: 1 }, { name: "operations", count: 2 }] }
    : { items: [listed({ category: "operations", tags: ["budget"] })], total: 1, page: 1, limit: 24 }]);
  const app = show("armory-app");
  await find(app, ".app-card");
  expect(text(app.querySelector("void-page-head"))).toBe("Workflows Ready-made workflows from WorkFort and other people Share a workflow");
  expect(texts(app, "void-nav-bar a[aria-current=page]")).toEqual(["Workflows"]);
  expect(app.querySelector(".catalog-search void-input")?.getAttribute("placeholder")).toBe("Search workflows");
  await vi.waitFor(() => { expect(texts(app, "option")).toEqual(["All categories", "finance (1)", "Operations (2)"]); });
  expect(texts(app, ".app-card .pills void-badge")).toEqual(["Operations", "budget"]);
  expect(app.querySelector(".app-card a")?.getAttribute("href")).toBe("/workflows/purchases");
  expect(text(app.querySelector(".app-card-meta"))).toBe("v0.1.0 by Example Org");
  expect(app.querySelector(".app-card img, .pv")).toBeNull();
  type(await find(app, ".catalog-search void-input"), "buy");
  await vi.waitFor(() => { expect(location.pathname + location.search).toBe("/workflows?q=buy"); });
  expect(calls.at(-1)?.path).toBe("/api/v1/workflows?q=buy&page=1&limit=24");
});

const submission = (revision = 1, workflow = entry()) => ({
  id: "wsub_1", status: "pending", revision, workflow, created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z",
  submitter_github_id: "7", submitter_github_login: "me",
});

it("submits the exact text of the file, and nothing while there are problems", async () => {
  history.replaceState(null, "", "/submit/workflow");
  const calls = serve(() => [201, { submission: submission() }]);
  const page = show("armory-submit-workflow");
  const form = await find(page, "form");
  form.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(text(await find(page, "[data-problems]"))).toContain("bundle is required");
  expect(calls).toEqual([]);

  const upload = (content: BlobPart) => page.querySelector("void-dropzone")?.dispatchEvent(
    new CustomEvent("void-files", { detail: { files: [new File([content], "release.json")] } }),
  );
  upload(` ${fullBundle.canonical}`);
  await vi.waitFor(() => { expect(text(page.querySelector("[data-problems]"))).toContain("bundle"); });
  upload(fullBundle.canonical);
  await find(page, "armory-workflow-preview .pv");
  expect(page.querySelector<HTMLInputElement>("[data-field=label]")?.value).toBe("Release approval");
  for (const [field, value] of Object.entries({
    name: "release", tagline: "x", description: "y", license: "MIT", "author.name": "Me", tags: "a, b",
  })) type(await find(page, `[data-field="${field}"]`), value);
  choose(await find(page, "[data-field=category]"), "development");
  form.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => { expect(location.pathname).toBe("/my-submissions/workflows/wsub_1"); });
  expect(calls.at(-1)).toEqual({
    method: "POST",
    path: "/api/v1/workflow-submissions",
    body: {
      workflow: {
        id: "release", name: "release", label: "Release approval", version: "0.1.0", tagline: "x", description: "y", category: "development",
        license: "MIT", tags: ["a", "b"], author: { name: "Me" },
      },
      bundle: fullBundle.canonical,
    },
  });
});

it("edits the revision it opened, and keeps the pictures", async () => {
  history.replaceState(null, "", "/submit/workflow?edit=wsub_1");
  const picture = { digest: `sha256:${"ab".repeat(32)}`, alt: "The board" };
  const calls = serve(() => [200, {
    submission: submission(2, entry({ category: "planning", preview_assets: [{ ...picture, media_type: "image/png", url: "https://x/y" }] })), bundle: fullBundle.canonical,
  }]);
  const page = show("armory-submit-workflow");
  (await find(page, "form")).dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => { expect(calls.at(-1)?.method).toBe("PUT"); });
  expect(calls.at(-1)?.body).toEqual({
    workflow: { ...exampleWorkflow("purchases"), category: "planning", preview_assets: [picture] }, bundle: fullBundle.canonical, expected_revision: 2,
  });
});

it("shows the reviewer everything, and approves only the revision on the page", async () => {
  const other = bundleWith(["hooks", 2, "action"], "open_pr");
  const calls = serve(({ method }) => method === "POST" ? [200, { submission: submission() }] : [200, {
    review: {
      submission: submission(3), published_workflow: entry({ version: "0.0.9" }),
      warnings: [{ code: "previously_delisted", message: "This workflow was delisted: x" }],
    },
    bundle: fullBundle.canonical, published_bundle: other,
  }]);
  const page = show("armory-workflow-review", { submission: "wsub_1" });
  const approve = await find(page, "[data-approve]");
  await find(page, "armory-workflow-preview .pv");
  expect(page.querySelector("[data-warning=previously_delisted]")).not.toBeNull();
  expect(page.querySelectorAll("[data-instruction]")).toHaveLength(instructionsOf(fullMessage).length);
  expect(page.querySelectorAll("[data-step]")).toHaveLength(4);
  expect(page.querySelectorAll("[data-careful]")).toHaveLength(2);
  expect(page.querySelector("[data-field=version]")?.getAttribute("data-change")).toBe("changed");
  expect(texts(page, "[data-file] tbody tr").join()).toContain("open_pr");
  expect(page.querySelectorAll("[data-file] tbody tr")).toHaveLength(1);
  approve.click();
  await vi.waitFor(() => { expect(calls.find(({ method }) => method === "POST")).toMatchObject({ path: "/api/v1/admin/workflow-submissions/wsub_1/approve", body: { revision: 3 } }); });
});

it("compares lists by key, by name only if it is unique, and else by place", () => {
  const changed = (before: JsonObject, after: JsonObject) => diffJson(before, after, []).filter(({ change }) => change !== "same").map(({ field }) => field);
  expect(changed({ s: [{ key: "a", name: "X" }, { key: "b", name: "X" }] }, { s: [{ key: "a", name: "X" }, { key: "b", name: "Y" }] })).toEqual(["s.b.name"]);
  expect(changed({ s: [{ name: "X", v: 1 }, { name: "X", v: 2 }] }, { s: [{ name: "X", v: 1 }, { name: "X", v: 3 }] })).toEqual(["s[1].v"]);
});

it("has a category from before the list chosen again", async () => {
  history.replaceState(null, "", "/submit/workflow?edit=wsub_1");
  const calls = serve(() => [200, { submission: submission(2, entry()), bundle: fullBundle.canonical }]);
  const page = show("armory-submit-workflow");
  const form = await find(page, "form");
  form.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(text(await find(page, "[data-problems]"))).toContain("category is required");
  expect(calls.some(({ method }) => method === "PUT")).toBe(false);
  choose(await find(page, "[data-field=category]"), "other");
  form.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => { expect(calls.at(-1)?.method).toBe("PUT"); });
  expect(calls.at(-1)?.body).toMatchObject({ workflow: { category: "other" } });
});
