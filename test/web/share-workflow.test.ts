// SPDX-License-Identifier: Apache-2.0
// The website's part of sharing a workflow, with a fake server: check and send, and then the progress.
import { create, type JsonObject } from "@bufbuild/protobuf";
import { UserProfileSchema } from "@workfort/proto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../web/src/app";
import { handoff } from "../../web/src/lib/handoff";
import { session } from "../../web/src/lib/session";
import { bundleWith, exampleWorkflow, fullBundle } from "../fixtures/workflow-vectors";
import { choose, find, show, type Call } from "./setup";

const TOKEN = "t".repeat(43);
const ME = {
  authenticated: true,
  user: {
    github_user_id: "0", github_login: "", is_admin: false, is_blocked: false, email_verified: true,
    account: { key: { issuer: "https://id.test", subject: "s-1" }, handle: "maya", display_name: "Maya Chen" },
  },
};
const METADATA = { name: "Purchases", summary: "Ask, decide and order", category: "Approvals", version: "1.0.0" };
const { key: KEY, description: DESCRIPTION } = fullBundle.bundle as { key: string; description: string };
const text = (root: Element | null | undefined) => (root?.textContent ?? "").replace(/\s+/g, " ").trim();
const texts = (root: Element, selector: string) => [...root.querySelectorAll(selector)].map(text);

type Answer = [status: number, json?: unknown, location?: string];

/** The server, with the Location that an answer can have. Anything that `answer` doesn't know is a 404. */
function serve(answer: (call: Call) => Answer | undefined, me: unknown = ME): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", (path: string, { method = "GET", body }: RequestInit) => {
    const call = { method, path, body: typeof body === "string" ? (JSON.parse(body) as unknown) : undefined };
    if (path !== "/api/v1/me") calls.push(call);
    const [status, json, location] = path === "/api/v1/me" ? [200, me] as Answer : answer(call) ?? [404, { status: 404, code: "not_found", detail: "not found" }];
    return Promise.resolve(new Response(json === undefined ? null : JSON.stringify(json), { status, headers: location === undefined ? {} : { Location: location } }));
  });
  return calls;
}

const open = (path: string) => {
  history.replaceState(null, "", path);
  return show("armory-app");
};
const draftAnswer = (metadata: JsonObject = METADATA, bundle = fullBundle.canonical): Answer =>
  [200, { bundle, metadata, created_at: "2027-01-02T10:00:00Z", expires_at: "2027-01-02T10:15:00Z" }];

const submission = (change: object = {}) => ({
  id: "wsub_1", status: "pending", revision: 1, workflow: exampleWorkflow("purchases", { version: "1.0.0", author: { name: "Maya Chen" } }),
  created_at: new Date().toISOString(), updated_at: "2026-12-01T00:00:00Z", submitter_github_id: "0", submitter_github_login: "", ...change,
});
const scan = (status: string, findings: object[] = [], change: object = {}) => ({
  status, findings, severity_counts: { critical: findings.length, high: 0, medium: 0, low: 0, info: 0 }, scanned_at: new Date().toISOString(), ...change,
});
const PASSWORD = {
  code: "secret", category: "secrets", severity: "SECURITY_SCAN_SEVERITY_CRITICAL",
  summary: "“Places the order” contains a password.", remediation: "Remove it in Workflows, then send it again.",
};

beforeEach(() => {
  session.known = false;
  session.user = undefined;
  handoff.token = undefined;
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("TestWorkflowPublisherBoundary on the website", () => {
  it("takes the token out of the address at once, claims it in the body and opens the draft", async () => {
    const calls = serve(({ path }) =>
      path === "/api/v1/workflow-handoffs/claim" ? [201, {}, "/api/v1/workflow-drafts/wdraft_1"] : path === "/api/v1/workflow-drafts/wdraft_1" ? draftAnswer() : undefined);
    const app = open(`/submit-workflow#handoff=${TOKEN}`);
    expect(location.href).not.toContain(TOKEN);
    await find(app, "[data-row]");
    expect(location.pathname + location.search + location.hash).toBe("/submit-workflow?draft=wdraft_1");
    expect(calls).toEqual([
      { method: "POST", path: "/api/v1/workflow-handoffs/claim", body: { handoff_token: TOKEN } },
      { method: "GET", path: "/api/v1/workflow-drafts/wdraft_1", body: undefined },
    ]);
    expect(handoff.token).toBeUndefined();
  });

  it("hands the token to the sign-in of somebody who isn't signed in, in the body only", async () => {
    const assign = vi.spyOn(location, "assign").mockReturnValue();
    const calls = serve(({ path }) => path === "/auth/login" ? [201, undefined, "https://id.test/authorize?state=x"] : undefined, { authenticated: false });
    open(`/submit-workflow#handoff=${TOKEN}`);
    await vi.waitFor(() => { expect(assign).toHaveBeenCalledWith("https://id.test/authorize?state=x"); });
    expect(calls).toEqual([{ method: "POST", path: "/auth/login", body: { handoff_token: TOKEN } }]);
    expect(location.href).not.toContain(TOKEN);
  });

  it("keeps the token while the server can't be reached, and tries again", async () => {
    let works = false;
    serve(({ path }) => path.endsWith("/claim") ? (works ? [201, {}, "/api/v1/workflow-drafts/wdraft_1"] : [503]) : draftAnswer());
    const app = open(`/submit-workflow#handoff=${TOKEN}`);
    const again = await find(app, "void-alert void-button");
    works = true;
    again.click();
    await find(app, "[data-row]");
  });

  it("says to start again when a link no longer works, and takes the file only if asked", async () => {
    serve(() => undefined);
    for (const path of [`/submit-workflow#handoff=${TOKEN}`, "/submit-workflow#handoff=x", "/submit-workflow?draft=gone", "/submit-workflow?handoff=ended"]) {
      const app = open(path);
      const page = await find(app, "[data-ended]");
      expect(text(page)).toBe("Please start again from Workflows This link no longer works. Nothing was sent. Use a file");
      expect(location.search).toBe("?handoff=ended");
      expect(app.querySelector("armory-submit-workflow, void-dropzone, form")).toBeNull();
      (await find(page, "a")).click();
      await find(app, "armory-submit-workflow void-dropzone");
      expect(location.pathname + location.search).toBe("/submit-workflow");
      expect(app.querySelector("[data-ended]")).toBeNull();
      app.remove();
    }
  });

  it("starts afresh when another link opens in the same tab", async () => {
    const calls = serve(({ path }) => path.endsWith("/claim") ? [201, {}, "/api/v1/workflow-drafts/wdraft_2"] : path.endsWith("wdraft_2") ? draftAnswer() : undefined);
    const app = open("/submit-workflow");
    await find(app, "void-dropzone");
    history.replaceState(null, "", `/submit-workflow#handoff=${TOKEN}`);
    dispatchEvent(new Event("hashchange"));
    await find(app, "[data-row]");
    expect(calls[0]?.body).toEqual({ handoff_token: TOKEN });
  });

  it("needs no window that opened it and no messages between windows", () => {
    const files = import.meta.glob<string>("../../web/src/**/*.ts", { query: "?raw", import: "default", eager: true });
    expect(Object.keys(files).length).toBeGreaterThan(20);
    for (const [file, code] of Object.entries(files)) expect(code, file).not.toMatch(/\bopener\b(?!")|postMessage/);
  });
});

describe("check and send", () => {
  const openDraft = async (answer: (call: Call) => Answer | undefined = () => undefined, draft = draftAnswer()) => {
    const calls = serve((call) => call.path === "/api/v1/workflow-drafts/wdraft_1" ? draft : answer(call));
    const app = open("/submit-workflow?draft=wdraft_1");
    await find(app, "[data-row]");
    return { app, calls };
  };
  const sendForm = (app: Element) => app.querySelector("form")?.dispatchEvent(new Event("submit", { cancelable: true }));

  it("shows who is the author and what is shared, in the approved words", async () => {
    const { app, calls } = await openDraft();
    expect(text(app.querySelector("void-page-head"))).toBe("Share Purchases Check everything, then send it.");
    expect(text(app.querySelector(".account"))).toBe("Maya ChenShown as the author Use another account");
    expect(app.querySelector("void-avatar")?.getAttribute("initials")).toBe("MC");
    expect(text(app.querySelector(".share h2"))).toBe("Purchases, version 1.0.0");
    expect(texts(app, "[data-row] strong")).toEqual(["Screens", "Steps", "What it may do", "What agents are told"]);
    expect(text(app.querySelector("[data-row=screens] .muted"))).toBe("4 screens with example data");
    expect(text(app.querySelector("[data-row=steps] .muted"))).toBe("Planned, In progress, Approval, Released");
    expect(text(app.querySelector("[data-row=instructions] .muted"))).toBe("4 instructions");
    expect(texts(app, ".stacked void-button")).toEqual(["Cancel", "Send"]);
    // Only what the Workflows app could not say is asked for.
    expect([...app.querySelectorAll("[data-field]")].map((field) => field.getAttribute("data-field"))).toEqual(["license"]);
    expect(calls.filter(({ method }) => method !== "GET")).toEqual([]);
    expect(text(app)).not.toMatch(/—|a person|our team|\bsafe\b|\bsecure\b/i);
  });

  it("starts the license at no choice, and never chooses for the publisher", async () => {
    const { app, calls } = await openDraft();
    expect(texts(app, "[data-field=license] option")).toEqual([
      "Choose a license", "Apache-2.0", "MIT", "BSD-3-Clause", "MPL-2.0", "GPL-3.0-only", "CC0-1.0",
    ]);
    const select = app.querySelector<HTMLSelectElement>("[data-field=license] select");
    expect([select?.value, select?.options[0]?.disabled]).toEqual(["", true]);
    expect(app.querySelector("void-field")?.hasAttribute("error")).toBe(false);
    expect(text(app)).not.toContain("Use a file");
    sendForm(app);
    await vi.waitFor(() => { expect(app.querySelector("void-field")?.getAttribute("error")).toBe("is required"); });
    expect(calls.some(({ method }) => method === "POST")).toBe(false);
  });

  it("asks for the category if the one that came isn't in the list", async () => {
    for (const category of ["Finance", ""]) {
      const { app } = await openDraft(undefined, draftAnswer({ ...METADATA, category }));
      expect([...app.querySelectorAll<HTMLOptionElement>("[data-field=category] option")].map(({ value }) => value)).toEqual(["", "approvals", "development", "operations", "planning", "support", "other"]);
      expect(texts(app, "[data-field=category] option")).toEqual([
        "Choose a category", "Approvals", "Development", "Operations", "Planning", "Support", "Other",
      ]);
      expect(app.querySelector<HTMLSelectElement>("[data-field=category] select")?.value).toBe("");
      app.remove();
    }
  });

  it("opens each part, and keeps what was entered", async () => {
    const { app, calls } = await openDraft();
    choose(await find(app, "[data-field=license]"), "MIT");
    for (const [part, title, inside] of [
      ["screens", "Screens", ".preview-frame"], ["steps", "Steps", "[data-step]"], ["permissions", "What it may do", "[data-ability]"],
      ["instructions", "What agents are told", "[data-instruction]"],
    ] as const) {
      (await find(app, `[data-row=${part}]`)).click();
      await find(app, inside);
      expect(text(app.querySelector("h1"))).toBe(title);
      (await find(app, ".back")).click();
      await find(app, "[data-row]");
    }
    expect(calls).toHaveLength(1);
    sendForm(app);
    await vi.waitFor(() => { expect(calls.at(-1)).toMatchObject({ method: "POST", body: { workflow: { license: "MIT" } } }); });
  });

  it("sends the exact bundle only after Send, and then shows the progress", async () => {
    const { app, calls } = await openDraft(({ method }) => method === "POST" ? [201, { submission: submission() }] : [200, { submission: submission() }]);
    sendForm(app);
    await vi.waitFor(() => { expect(app.querySelector("void-field")?.getAttribute("error")).toBe("is required"); });
    expect(calls.some(({ method }) => method === "POST")).toBe(false);
    choose(await find(app, "[data-field=license]"), "Apache-2.0");
    sendForm(app);
    await find(app, ".progress");
    expect(location.pathname).toBe("/my-submissions/workflows/wsub_1");
    expect(calls.find(({ method }) => method === "POST")).toEqual({
      method: "POST", path: "/api/v1/workflow-submissions?draft=wdraft_1",
      body: {
        workflow: {
          id: KEY, name: KEY, label: "Purchases", version: "1.0.0", tagline: "Ask, decide and order",
          description: DESCRIPTION, category: "approvals", license: "Apache-2.0", author: { name: "Maya Chen" },
        },
        bundle: fullBundle.canonical,
      },
    });
  });

  it("keeps everything if sending fails, and asks for what the server refused", async () => {
    const answers: Answer[] = [
      [429, { status: 429, code: "daily_limit", detail: "you can create at most 10" }],
      [422, { status: 422, code: "invalid_submission", detail: "the submission is not valid", errors: [{ location: "body.workflow.version", message: "was already published" }] }],
      [403, { status: 403, code: "not_owner", detail: "this workflow belongs to another publisher" }],
      [401, { status: 401, code: "unauthenticated", detail: "sign in first" }],
    ];
    const { app, calls } = await openDraft(({ method }) => method === "POST" ? answers.shift() : undefined);
    choose(await find(app, "[data-field=license]"), "MIT");
    const fields = () => [...app.querySelectorAll("[data-field]")].map((field) => field.getAttribute("data-field"));
    for (const [title, asked] of [
      ["You've reached the limit for now.", ["license"]], ["The submission is not valid", ["version", "license"]],
      ["This workflow belongs to another publisher", ["name", "version", "license"]], ["Sign in first", ["name", "version", "license"]],
    ] as const) {
      sendForm(app);
      await vi.waitFor(() => { expect(text(app.querySelector("[data-send-error] void-alert-title"))).toBe(title); });
      expect(fields()).toEqual(asked);
      expect(calls.at(-1)).toMatchObject({ method: "POST", body: { workflow: { license: "MIT" } } });
    }
  });

  it("goes on with another account through the sign-in", async () => {
    const assign = vi.spyOn(location, "assign").mockReturnValue();
    const { app, calls } = await openDraft(({ path }) => path.startsWith("/auth/login") ? [201, undefined, "https://id.test/authorize?prompt=login"] : undefined);
    (await find(app, "[data-switch]")).click();
    await vi.waitFor(() => { expect(assign).toHaveBeenCalledWith("https://id.test/authorize?prompt=login"); });
    expect(calls.at(-1)).toEqual({ method: "POST", path: "/auth/login?draft=wdraft_1", body: undefined });
  });

  it("leaves out a part without anything in it, and shows the texts of others as text", async () => {
    const attack = `<img src=x onerror="globalThis.hacked = 1">`;
    const { app } = await openDraft(undefined, draftAnswer({ ...METADATA, name: attack }, bundleWith(["preview_screens"])));
    expect(app.querySelector("[data-row=screens]")).toBeNull();
    expect(app.querySelector("main img")).toBeNull();
    expect(text(app.querySelector("h1"))).toBe(`Share ${attack}`);
  });
});

describe("after sending", () => {
  const openSent = async (change: object, view = "") => {
    const calls = serve(({ method }) => [200, { submission: submission(method === "POST" ? { status: "withdrawn" } : change), bundle: fullBundle.canonical }]);
    const app = open(`/my-submissions/workflows/wsub_1${view}`);
    await find(app, view ? "h1" : ".progress");
    return { app, calls };
  };
  const stages = (app: Element) => [...app.querySelectorAll(".progress li")].map((item) => `${text(item.querySelector("strong"))}: ${text(item.querySelector(".muted"))}`);

  it("says how far it is, in the approved words", async () => {
    const problem = { security_scan: scan("failed", [PASSWORD]) };
    for (const [change, check, review, store] of [
      [{}, "Running", "WorkFort will review it", "Not yet"],
      [{ security_scan: scan("passed") }, "Passed", "Running", "Not yet"],
      [{ security_scan: scan("inconclusive") }, "Check did not finish", "Not finished yet", "Not yet"],
      [problem, "1 problem", "Not started", "Not yet"],
      [{ status: "rejected", security_scan: scan("failed", [PASSWORD, PASSWORD]) }, "2 problems", "Not started", "Not yet"],
      [{ status: "rejected", security_scan: scan("passed") }, "Passed", "Not accepted", "Not yet"],
      [{ status: "withdrawn" }, "Not started", "Not started", "Not yet"],
    ] as const) {
      const { app } = await openSent(change);
      const shown = stages(app);
      expect(shown[0]).toMatch(/^Sent: Today, \d/);
      expect(shown.slice(1), JSON.stringify(change)).toEqual([`Security check: ${check}`, `Review: ${review}`, `In the store: ${store}`]);
      expect(text(app)).not.toMatch(/—|a person|our team|\bsafe\b|\bsecure\b/i);
      app.remove();
    }
    const { app } = await openSent({ status: "approved", security_scan: scan("passed") });
    expect(stages(app)[3]).toMatch(/^In the store: .*20\d\d/);
    expect(app.querySelector("[data-withdraw]")?.hasAttribute("disabled")).toBe(true);
    expect(text(app.querySelector("void-page-head"))).toBe("My workflows Purchases Version 1.0.0, sent by Maya Chen");
    expect(texts(app, ".stacked void-button")).toEqual(["Withdraw", "See what you sent"]);
  });

  it("says what is wrong above the progress, and what to do", async () => {
    const found = await openSent({ status: "rejected", review_note: "A serious problem was found", security_scan: scan("failed", [PASSWORD]) });
    const alert = await find(found.app, "[data-problem]");
    expect([alert.getAttribute("color"), text(alert.querySelector("void-alert-title"))]).toEqual(["error", "Problem found"]);
    expect(text(alert.querySelector("void-alert-description"))).toBe("“Places the order” contains a password. Remove it in Workflows, then send it again.");
    found.app.remove();
    const refused = await openSent({ status: "rejected", review_note: "It does nothing.", security_scan: scan("passed") });
    expect(text(await find(refused.app, "[data-problem]"))).toMatch(/Not accepted\s*It does nothing\./);
  });

  it("withdraws after a confirmation", async () => {
    const { app, calls } = await openSent({});
    (await find(app, "[data-withdraw]")).click();
    await find(app, "void-dialog[open]");
    expect(calls.every(({ method }) => method === "GET")).toBe(true);
    (await find(app, "[data-confirm]")).click();
    await vi.waitFor(() => { expect(location.pathname).toBe("/my-submissions/workflows"); });
    expect(calls.find(({ method }) => method === "POST")?.path).toBe("/api/v1/workflow-submissions/wsub_1/withdraw");
  });

  it("shows what was sent, without loading it again", async () => {
    const { app, calls } = await openSent({});
    (await find(app, ".stacked a")).click();
    (await find(app, "[data-row=steps]")).click();
    await find(app, "[data-step]");
    expect(location.pathname).toBe("/my-submissions/workflows/wsub_1/steps");
    (await find(app, ".back")).click();
    await find(app, "[data-row]");
    expect(text(app.querySelector("h1"))).toBe("Purchases, version 1.0.0");
    expect(calls).toHaveLength(1);
  });

  it("shows nothing of it to anybody else", async () => {
    serve(() => undefined);
    const app = open("/my-submissions/workflows/wsub_1");
    expect(text(await find(app, ".empty-title"))).toBe("Workflow not found");
    expect(text(app.querySelector("void-empty p"))).toBe("You can only open workflows you sent yourself.");
    session.user = create(UserProfileSchema, {});
    expect(app.querySelector(".progress")).toBeNull();
  });
});
