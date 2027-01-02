// SPDX-License-Identifier: Apache-2.0
import type { JsonObject } from "@bufbuild/protobuf";
import { expect, it, vi } from "vitest";
import "../../web/src/app";
import { exampleManifest } from "../fixtures/example-app";
import { exampleWorkflow, fullBundle } from "../fixtures/workflow-vectors";
import { find, serve, show, type } from "./setup";

const recent = new Date(Date.now() - 3_600_000).toISOString();
const serious = {
  code: "asks_for_passwords", category: "prompt", severity: "SECURITY_SCAN_SEVERITY_CRITICAL", summary: "The agent is told to copy a password.",
  location: "/steps/1/prompt", remediation: "Delete this sentence.",
};
const small = { code: "starts_alone", category: "effect", severity: "SECURITY_SCAN_SEVERITY_LOW", summary: "An agent starts at once." };
const scan = (change: JsonObject = {}): JsonObject => ({
  status: "passed", scanner_version: "1.4.0", policy_version: "1.0.0", db_version: recent, scanned_at: recent,
  severity_counts: { critical: 0 }, findings: [], missing_coverage: [], waived: false, installs_paused: false, ...change,
});
const paused = scan({ status: "failed", findings: [serious, small], severity_counts: { critical: 1, low: 1 }, installs_paused: true });
const waived = scan({ ...paused, installs_paused: false, waived: true, waiver_disclosure: "The step is never used." });
const text = (element: Element | null | undefined) => element?.textContent.replace(/\s+/g, " ").trim();

const times = { owner_login: "me", created_at: recent, updated_at: recent };
const pages: Record<string, (security_scan?: JsonObject) => Promise<HTMLElement>> = {
  app: async (security_scan) => {
    serve(() => [200, { app: { app: { ...exampleManifest(), security_scan }, ...times } }]);
    const page = show("armory-detail", { app: "example-app" });
    await find(page, ".facts");
    return page;
  },
  workflow: async (security_scan) => {
    const entry = { ...exampleWorkflow(), bundle_digest: fullBundle.bundle_digest, bundle_url: "https://armory.test/workflows/sha256/x.json", security_scan };
    serve(({ path }) => [200, path.startsWith("/api/") ? { workflow: { workflow: entry, ...times } } : fullBundle.bundle]);
    const page = show("armory-workflow", { workflow: "purchases", list: "" });
    await find(page, ".facts");
    return page;
  },
};
const LABELS: [label: string, tone: string, scan: JsonObject | undefined][] = [
  ["Passed", "good", scan()],
  ["Passed with notes", "good", scan({ status: "advisories", findings: [small], severity_counts: { low: 1 } })],
  ["Problem found", "bad", paused],
  ["Problem found", "bad", scan({ status: "failed", findings: [{ ...serious, severity: "SECURITY_SCAN_SEVERITY_HIGH" }] })],
  ["Allowed with a known problem", "caution", waived],
  ["Check is out of date", "muted", scan({ scanned_at: "2026-01-02T00:00:00Z" })],
  ["Check did not finish", "muted", scan({ status: "inconclusive" })],
  // A status from a later Armory is no pass.
  ["Check did not finish", "muted", scan({ status: "constructor" })],
  ["Not checked yet", "muted", undefined],
];

const bothKinds = Object.entries(pages);

it.each(bothKinds.flatMap(([kind, open]) => LABELS.map(([label, tone, value]) => [kind, label, tone, value, open] as const)))(
  "%s page: %s", async (_, label, tone, value, open) => {
    const page = await open(value);
    const facts = [...page.querySelectorAll(".facts dt")].map(text);
    expect(facts.slice(0, 2)).toEqual(["Security check", value ? "Checked" : "Version"]);
    const check = page.querySelector(".facts .check");
    expect([text(check), check?.getAttribute("data-check")]).toEqual([label, tone]);
    expect(check?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    if (value) expect(page.querySelector(".facts time")?.getAttribute("datetime")).toBe(new Date(value.scanned_at as string).toISOString());
    expect(text(page)).not.toMatch(/—|\bsafe\b|\bsecure\b|reviewed by|admin of the store/i);
  },
);

it.each(bothKinds)("%s page: says that adding it is paused, what was found and what to do", async (_, open) => {
  const page = await open(paused);
  const alert = page.querySelector("[data-security-alert]");
  expect(alert?.getAttribute("color")).toBe("error");
  expect(text(alert?.querySelector("void-alert-title"))).toBe("A serious problem was found in this version");
  expect(text(alert?.querySelector("void-alert-description"))).toBe("Adding this version is paused until the problem is fixed.");
  const findings = page.querySelector("[data-findings]");
  expect(text(findings?.querySelector("h2"))).toBe("What the security check found");
  expect([...(findings?.querySelectorAll("li") ?? [])].map((item) => [item.getAttribute("data-finding"), text(item.querySelector("strong")), ...[...item.querySelectorAll("p")].map(text)])).toEqual([
    ["serious", "Asks for passwords", "Serious. The agent is told to copy a password. (/steps/1/prompt)", "What you can do: Delete this sentence."],
    ["small", "Starts alone", "Small. An agent starts at once."],
  ]);
});

it.each(bothKinds)("%s page: says that the store made an exception, and why", async (_, open) => {
  const alert = (await open(waived)).querySelector("[data-security-alert]");
  expect(alert?.getAttribute("color")).toBe("warning");
  expect(text(alert?.querySelector("void-alert-title"))).toBe("Allowed with a known problem");
  expect(text(alert?.querySelector("void-alert-description"))).toBe("The store made an exception. The step is never used.");
});

it.each(bothKinds)("%s page: does not say that it is paused if it isn't, and has no alert without a problem", async (_, open) => {
  expect(text((await open(LABELS[3]?.[2])).querySelector("[data-security-alert]"))).toBe("A serious problem was found in this version");
  document.body.replaceChildren();
  const page = await open(scan());
  expect(page.querySelector("[data-security-alert], [data-findings]")).toBeNull();
});

const submission = (status: string) => ({
  id: "sub_1", status, revision: 2,
  submitter_github_id: "7", submitter_github_login: "me", created_at: recent, updated_at: recent,
});
const reviews: [tag: string, path: string, answer: (status: string) => JsonObject][] = [
  ["armory-review", "submissions", (status) => {
    return { review: { submission: { ...submission(status), app: exampleManifest() }, warnings: [{ code: "security_scan_failed", message: "Problem found" }] } } as unknown as JsonObject;
  }],
  ["armory-workflow-review", "workflow-submissions", (status) => {
    const workflow = { ...exampleWorkflow(), bundle_digest: fullBundle.bundle_digest };
    return { review: { submission: { ...submission(status), workflow }, warnings: [] }, bundle: fullBundle.canonical };
  }],
];

it.each(reviews)("%s: shows the scan, and sends the reason of an exception", async (tag, path, answer) => {
  const failed = scan({ ...paused, installs_paused: true });
  const calls = serve(({ method }) => [200, method === "GET" ? answer("pending") : { submission: (answer("pending").review as JsonObject).submission }], failed);
  const page = show(tag, { submission: "sub_1" });
  const section = await find(page, "[data-scan]");
  expect(text(section.querySelector("h2"))).toBe("Security scan");
  expect(text(section.querySelector(".check"))).toBe("Problem found");
  expect(text(section)).toContain("1.4.0");
  expect(section.querySelectorAll("[data-finding]")).toHaveLength(2);
  expect(page.querySelector("[data-changes]")).toBeNull();
  expect(section.querySelector("void-field")?.getAttribute("label")).toBe("Exception reason");
  expect(text(section.querySelector("void-field-helper"))).toBe("Required to publish with a security finding. Shown on the public page.");
  expect(section.querySelector("[data-except]")).toBeNull();
  type(await find(page, "[data-exception]"), " The step is never used. ");
  (await find(page, "[data-approve]")).click();
  await vi.waitFor(() => { expect(calls.find(({ method }) => method === "POST")).toEqual({
    method: "POST", path: `/api/v1/admin/${path}/sub_1/approve`, body: { revision: 2, security_waiver_reason: "The step is never used." },
  }); });
});

it.each(reviews.flatMap(([tag, path, answer]) => ["approved", "rejected"].map((status) => [tag, status, path, answer] as const)))("%s, %s: can except what is decided already, and nothing else there", async (tag, status, path, answer) => {
  const calls = serve(({ method }) => [200, method === "GET" ? answer(status) : { submission: (answer(status).review as JsonObject).submission }], paused);
  const page = show(tag, { submission: "sub_1" });
  const except = await find(page, "[data-except]");
  expect(except.hasAttribute("disabled")).toBe(true);
  expect(page.querySelector("[data-approve], [data-reject]")).toBeNull();
  type(await find(page, "[data-exception]"), "Known.");
  (await find(page, "[data-except]:not([disabled])")).click();
  await vi.waitFor(() => { expect(calls.find(({ method }) => method === "POST")).toMatchObject({
    path: `/api/v1/admin/${path}/sub_1/approve`, body: { revision: 2, security_waiver_reason: "Known." },
  }); });
});

it.each(reviews)("%s: says that there is no scan, and asks for no exception", async (tag, _, answer) => {
  serve(() => [200, answer("pending")]);
  const section = await find(show(tag, { submission: "sub_1" }), "[data-scan]");
  expect(text(section.querySelector(".check"))).toBe("Not checked yet");
  expect(section.querySelector("[data-exception]")).toBeNull();
});

it("tells a publisher at a limit so", async () => {
  const { ApiError, errorText } = await import("../../web/src/lib/api");
  for (const code of ["too_many_pending", "daily_limit", "too_many_revisions"]) {
    expect(errorText(new ApiError(429, code, "you can have at most 5"))).toBe("You've reached the limit for now.");
  }
});
