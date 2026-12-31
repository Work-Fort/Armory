// SPDX-License-Identifier: Apache-2.0
// What the pages say about verifications. The copy is agreed, so it is compared exactly.
import { create, type JsonObject } from "@bufbuild/protobuf";
import { UserProfileSchema } from "@workfort/proto";
import { render } from "lit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { session } from "../../web/src/lib/session";
import "../../web/src/lib/verification-dialog";
import { comparisonBadge, coverageLabel, outcomeBadge } from "../../web/src/lib/view";
import { adminPage } from "../../web/src/pages/admin";
import "../../web/src/pages/detail";
import "../../web/src/pages/mine";
import { exampleManifest } from "../fixtures/example-app";
import { vectors } from "../fixtures/verification-vectors";
import { find, serve, show, type } from "./setup";

const HTML = "<img src=x onerror=alert(1)>";
const TIME = "2026-12-30T10:00:00Z";

beforeEach(() => {
  session.known = true;
  session.user = create(UserProfileSchema, { githubUserId: 7n, githubLogin: "me", isAdmin: true });
});

/** The text as a reader sees it. */
const textOf = (element: Element | null | undefined) => (element?.textContent ?? "").replace(/\s+/g, " ").trim();
const textsOf = (root: Element, selector: string) => [...root.querySelectorAll(selector)].map(textOf);

const summary = (more: object = {}) => ({
  id: "ver_1", revision: 2, outcome: "passed", shell_channel: "stable", shell_version: "0.80.0", platform: "linux/amd64",
  missing_coverage_checks: ["source"], created_at: TIME, ...more,
});
const candidate = (more: object = {}) => summary({ id: "ver_2", shell_channel: "candidate", shell_version: "0.81.0-rc.1", ...more });
const listed = (verification?: object) => ({
  app: { app: { ...exampleManifest(), ...(verification && { verification }) }, owner_login: "me", created_at: TIME, updated_at: TIME },
});

describe("labels", () => {
  const badgeOf = (template: ReturnType<typeof outcomeBadge>) => {
    const root = document.createElement("div");
    render(template, root);
    const badge = root.querySelector("void-badge");
    return [textOf(badge), badge?.getAttribute("color")];
  };

  it("tell every outcome apart, and an unknown one from a pass", () => {
    expect(["passed", "failed", "inconclusive", "later", "", "toString"].map((outcome) => badgeOf(outcomeBadge(outcome)))).toEqual([
      ["Passed", "success"], ["Failed", "error"], ["Inconclusive", "warning"],
      ["Unknown", "default"], ["Unknown", "default"], ["Unknown", "default"],
    ]);
  });

  it("name every comparison and gap", () => {
    expect(["passed_to_failed", "passed_to_inconclusive", "unchanged", "baseline_not_passed", "not_compared"]
      .map((result) => badgeOf(comparisonBadge(result)))).toEqual([
      ["Regressed: failed", "error"], ["Regressed: inconclusive", "warning"], ["Unchanged", "success"],
      ["Baseline did not pass", "default"], ["Not compared", "default"],
    ]);
    expect(["source", "journeys", "other", "deep_link"].map(coverageLabel)).toEqual([
      "Source checks (voidable check) did not run", "No app journeys declared", "Other checks did not run", "Check did not run: deep_link",
    ]);
  });
});

describe("the app page", () => {
  const factOf = async () => {
    const page = show("armory-detail", { app: "example-app" });
    await find(page, "aside dl");
    const fact = [...page.querySelectorAll("aside dl > div")].find((div) => textOf(div.querySelector("dt")) === "WorkFort checks");
    return fact?.querySelector("dd");
  };

  it("shows each platform with what was not covered", async () => {
    serve(() => [200, listed({ platforms: [
      { platform: "linux/amd64", outcome: "passed", shell_version: "0.80.0", missing_coverage: ["journeys", "source"] },
      { platform: "linux/arm64", outcome: "inconclusive", shell_version: "0.80.0" },
    ] })]);
    const fact = await factOf();
    expect(textsOf(fact as Element, "[data-platform]")).toEqual([
      "linux/amd64: Passed (WorkFort 0.80.0) Not covered: No app journeys declared, Source checks (voidable check) did not run",
      "linux/arm64: Inconclusive (WorkFort 0.80.0)",
    ]);
    expect(textOf(fact)).not.toMatch(/safe/i);
  });

  it("scope_checks_render_outcomes_as_void_state", async () => {
    const outcomes = ["passed", "failed", "inconclusive", "pending"];
    serve(() => [200, listed({ platforms: outcomes.map((outcome) => ({ platform: `linux/${outcome}`, outcome, shell_version: "0.80.0" })) })]);
    const fact = await factOf();
    expect([...(fact?.querySelectorAll("[data-platform] > void-state") ?? [])].map((state) => [textOf(state), state.getAttribute("color")])).toEqual([
      // An outcome that the page doesn't know is no pass.
      ["Passed", "success"], ["Failed", "error"], ["Inconclusive", "warning"], ["Unknown", "default"],
    ]);
    expect(fact?.querySelector("void-badge")).toBeNull();
  });

  it("says when there are no results", async () => {
    serve(() => [200, listed()]);
    expect(textOf(await factOf())).toBe("No published results");
  });
});

describe("the publisher's submissions", () => {
  const item = (verifications: object[]) => ({ id: "sub_1", status: "pending", revision: 2, app: exampleManifest(), verifications });

  it("have a row for each result, which opens its report", async () => {
    const calls = serve(({ path }) => path.includes("/mine")
      ? [200, { items: [item([summary(), candidate({ outcome: "inconclusive", missing_coverage_checks: [] })]), item([])], total: 2, page: 1, limit: 20 }]
      : [404, { title: "Not Found", status: 404, code: "not_found", detail: "not found" }]);
    const page = show("armory-mine");
    await find(page, "[data-verifications]");
    expect(page.querySelectorAll("[data-verifications]")).toHaveLength(1);
    expect([...page.querySelectorAll("[data-verifications] li")].map((row) => textsOf(row, ".pills > *"))).toEqual([
      ["linux/amd64", "stable", "Passed", "View report"], ["linux/amd64", "candidate", "Inconclusive", "View report"],
    ]);
    expect(textsOf(page, "[data-verifications] .muted")).toEqual(["Not covered: Source checks (voidable check) did not run"]);
    (await find(page, "[data-report=ver_2]")).click();
    const dialog = await find(page, "armory-verification-dialog void-dialog[open]");
    await vi.waitFor(() => { expect(dialog.textContent).toContain("Not found"); });
    expect(calls.at(-1)?.path).toBe("/api/v1/verifications/ver_2");
    (await find(dialog, "[data-close]")).click();
    await vi.waitFor(() => { expect(dialog.hasAttribute("open")).toBe(false); });
  });
});

describe("the review page", () => {
  const review = (more: { verifications?: object[]; comparisons?: object[]; warnings?: object[] } = {}) => ({
    review: {
      submission: {
        id: "sub_1", status: "pending", revision: 2, app: exampleManifest(), submitter_github_id: "7", submitter_github_login: "me",
        verifications: more.verifications ?? [],
      },
      warnings: more.warnings ?? [],
      verification_comparisons: more.comparisons ?? [],
    },
  });
  const open = async (more?: Parameters<typeof review>[0]) => {
    serve(() => [200, review(more)]);
    return find(show("armory-review", { submission: "sub_1" }), "[data-verification]");
  };

  it("says when nothing was tested, apart from what changed", async () => {
    const section = await open({ warnings: [{ code: "verification_missing", message: "Not verified: linux/amd64" }] });
    expect(textOf(section.querySelector("h2"))).toBe("Verification");
    expect(textOf(section.querySelector("void-section-head p"))).toBe("No WorkFort verification results for revision 2 yet.");
    expect(textsOf(section, "[data-missing] li")).toEqual(["Not verified: linux/amd64"]);
    expect(section.querySelector("table")).toBeNull();
    expect(document.querySelector("[data-changes]")).toBeNull();
  });

  it("shows the results, the comparisons and prominent warnings", async () => {
    const failed = candidate({ outcome: "failed", missing_coverage_checks: [] });
    const other = candidate({ platform: "linux/arm64" });
    const section = await open({
      verifications: [failed, summary()],
      comparisons: [{ candidate: failed, baseline: summary(), result: "passed_to_failed" }, { candidate: other, result: "not_compared" }],
      warnings: ["verification_failed", "verification_inconclusive", "candidate_regression"].map((code) => ({ code, message: code })),
    });
    expect(textOf(section.querySelector("void-section-head p")))
      .toBe("Latest WorkFort checks for revision 2. Verification does not approve an app.");
    const [results, comparisons] = section.querySelectorAll("table");
    expect(textsOf(results as Element, "th")).toEqual(["Platform", "Channel", "Result", "WorkFort", "Missing coverage", "Recorded", "Report"]);
    const cells = textsOf(results as Element, "td");
    expect(cells.slice(0, 5)).toEqual(["linux/amd64", "candidate", "Failed", "0.81.0-rc.1", "None"]);
    expect(cells.slice(7, 12)).toEqual(["linux/amd64", "stable", "Passed", "0.80.0", "Source checks (voidable check) did not run"]);
    expect(cells[6]).toBe("View report");
    expect(textOf(section.querySelector("h3"))).toBe("Candidate shell checks");
    expect(textOf(section.querySelector("[data-comparisons] > p")))
      .toBe("Advisory checks against upcoming WorkFort releases. Working apps stay published.");
    expect(textsOf(comparisons as Element, "th")).toEqual(["Platform", "Candidate", "Baseline", "Comparison"]);
    expect(textsOf(comparisons as Element, "td void-badge")).toEqual(["Failed", "Passed", "Regressed: failed", "Passed", "Not compared"]);
    expect(textsOf(document.body, "[data-warning] void-alert-title"))
      .toEqual(["Verification failed", "Verification was inconclusive", "Candidate WorkFort regression"]);
  });

  it("has no comparisons without a candidate run", async () => {
    const section = await open({ verifications: [summary()] });
    expect(section.querySelector("[data-comparisons]")).toBeNull();
  });
});

describe("the regressions page", () => {
  const open = (list: object) => {
    const calls = serve(() => [200, { items: [], total: 0, page: 1, limit: 25, ...list }]);
    const root = document.createElement("div");
    document.body.append(root);
    render(adminPage("/admin/regressions"), root);
    return { calls, root };
  };

  it.each([
    [1, "1 published platform build had a candidate run with no matching stable baseline."],
    [3, "3 published platform builds had candidate runs with no matching stable baseline."],
  ])("says that %i builds were not compared, also without regressions", async (not_compared, text) => {
    const { root } = open({ not_compared });
    expect(textOf(await find(root, "[data-not-compared]"))).toBe(text);
    expect(textOf(root.querySelector(".empty-title"))).toBe("No regressions found");
    expect(textOf(root.querySelector("void-empty p"))).toBe("Published apps that fail on a candidate WorkFort release appear here.");
    expect(document.title).toBe("Regressions | Armory moderation");
    expect(textOf(root.querySelector("[aria-current=page]"))).toBe("Regressions");
  });

  it("lists regressions and filters them by the version of the shell", async () => {
    const comparison = { candidate: candidate({ outcome: "inconclusive" }), baseline: summary(), result: "passed_to_inconclusive" };
    const { calls, root } = open({ items: [{ app_id: "slate", submission_id: "sub_1", revision: 2, comparison }], total: 1 });
    const table = await find(root, "void-table");
    expect(table.getAttribute("aria-label")).toBe("Candidate regressions");
    expect(textsOf(table, "th")).toEqual(["App", "Platform", "Candidate", "Stable baseline", "Change", "Recorded"]);
    expect(textsOf(table, "td").slice(0, 5)).toEqual([
      "slate", "linux/amd64", "Inconclusive0.81.0-rc.1", "Passed0.80.0", "Regressed: inconclusive",
    ]);
    expect(table.querySelector("a")?.getAttribute("href")).toBe("/admin/submissions/sub_1");
    expect(root.querySelector("[data-not-compared]")).toBeNull();
    expect(root.querySelector("void-field")?.getAttribute("label")).toBe("WorkFort version");
    const input = await find(root, "[data-version]");
    expect(input.getAttribute("placeholder")).toBe("Filter by WorkFort version");
    type(input, " 0.81.0-rc.1 ");
    await vi.waitFor(() => {
      expect(calls.at(-1)?.path).toBe("/api/v1/admin/verifications/regressions?shell_version=0.81.0-rc.1&page=1&limit=25");
    });
  });

  it("names the new warnings in the queue", async () => {
    const codes = ["verification_missing", "verification_failed", "verification_inconclusive", "candidate_regression"];
    // One in each row, because a row shows only its first ones.
    const items = codes.map((code) => ({ submission: { id: code, app: exampleManifest() }, warnings: [{ code, message: "x" }] }));
    serve(() => [200, { items, total: items.length, page: 1, limit: 25 }]);
    const page = show("armory-queue");
    await find(page, "table");
    expect(textsOf(page, "td void-badge")).toEqual(["Not verified", "Verification failed", "Verification inconclusive", "Candidate regression"]);
  });
});

describe("the report dialog", () => {
  const base = vectors.base_report as JsonObject & { evidence: { id: string }[] };
  const [first] = base.evidence;
  const report = {
    ...base,
    missing_coverage: [{ check: "source", reason: "MISSING_COVERAGE_REASON_SOURCE_UNAVAILABLE", detail: HTML }],
    findings: ["REPEATABLE_FAILURE", "VERSION_WARNING", "COMPONENT_DIAGNOSTIC", "VISUAL_SUGGESTION"].map((kind) => ({
      kind: `VERIFICATION_FINDING_KIND_${kind}`, code: "some_code", message: HTML,
    })),
  };

  async function responseOf(text: string, more: object = {}) {
    const bytes = new TextEncoder().encode(text);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return {
      verification: {
        id: "ver_1", report_type: "workfort.scope.v1.MicrofrontendVerificationReport", shell_channel: "stable", outcome: "passed",
        report_digest: `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("")}`, ...more,
      },
      report: btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")),
    };
  }
  const open = async (response: object, evidence: [number, unknown?] = [409, { title: "Conflict", status: 409, code: "evidence_unavailable", detail: "x" }]) => {
    const calls = serve(({ method }) => (method === "POST" ? evidence : [200, response]));
    const dialog = show("armory-verification-dialog", { verification: "ver_1" });
    await vi.waitFor(() => { expect(dialog.querySelector("[data-raw], void-alert")).not.toBeNull(); });
    return { calls, dialog };
  };

  it("shows a verified report, and its text only as text", async () => {
    const text = JSON.stringify(report, undefined, 3);
    const { calls, dialog } = await open(await responseOf(text));
    expect(calls).toMatchObject([{ method: "GET", path: "/api/v1/verifications/ver_1" }]);
    expect(textOf(dialog.querySelector("void-dialog-title"))).toBe("Verification report");
    const { subject, verifier } = base as unknown as { subject: { image: { platform: string } }; verifier: Record<string, string> };
    expect(textOf(dialog.querySelector("[data-summary]")))
      .toBe(`${subject.image.platform} · WorkFort ${verifier.shell_version ?? ""} (stable) · Suite ${verifier.suite_version ?? ""}`);
    expect(textsOf(dialog, "h3")).toEqual(["Not covered", "Findings", "Evidence"]);
    expect(textsOf(dialog, "[data-section=coverage] li")).toEqual([`Source checks (voidable check) did not run${HTML}`]);
    expect(textsOf(dialog, "[data-section=findings] li")).toEqual(
      ["Failure", "Version warning", "Component warning", "Visual note"].map((label) => `${label} some_code${HTML}`),
    );
    expect(dialog.querySelector("img")).toBeNull();
    const details = dialog.querySelector("details");
    expect([details?.open, textOf(details?.querySelector("summary"))]).toEqual([false, "Show raw report"]);
    expect(dialog.querySelector("[data-raw]")?.textContent).toBe(text);
    expect(textOf(dialog.querySelector("[data-close]"))).toBe("Close");
  });

  it("leaves out empty sections", async () => {
    const { dialog } = await open(await responseOf(JSON.stringify({ ...report, missing_coverage: [], findings: [], evidence: [] })));
    expect(textsOf(dialog, "h3")).toEqual([]);
  });

  it("shows nothing of a report that it can't verify", async () => {
    const text = JSON.stringify(report);
    const good = await responseOf(text);
    const { report: changed } = await responseOf(`${text} `);
    for (const response of [
      { ...good, report: changed },
      { verification: good.verification },
      { ...good, report: "" },
      await responseOf(text, { report_type: "workfort.scope.v2.Later" }),
      await responseOf(JSON.stringify({ ...report, later_field: 1 })),
      await responseOf(JSON.stringify({ ...report, schema_version: 2 })),
      await responseOf(JSON.stringify({ ...report, findings: [{ kind: 99, code: "x", message: "x" }] })),
      await responseOf(`\ufeff${text}`),
      await responseOf("{"),
    ]) {
      const { dialog } = await open(response);
      expect(textOf(dialog.querySelector("void-dialog-body"))).toBe("This report could not be verified.");
      expect(dialog.querySelector("[data-summary], [data-raw]")).toBeNull();
      dialog.remove();
    }
  });

  it("says that evidence links are not enabled", async () => {
    const opened = vi.fn();
    vi.stubGlobal("open", opened);
    const { calls, dialog } = await open(await responseOf(JSON.stringify(report)));
    expect(calls).toHaveLength(1);
    const button = await find(dialog, "[data-evidence]");
    expect(textOf(button)).toBe("Open");
    button.click();
    await vi.waitFor(() => {
      expect(textsOf(dialog, "[role=status]").filter(Boolean)).toEqual(["Evidence links are not enabled for this run."]);
    });
    expect(calls.at(-1)).toEqual({ method: "POST", path: `/api/v1/verifications/ver_1/evidence/${encodeURIComponent(first?.id ?? "")}/url`, body: null });
    expect(opened).not.toHaveBeenCalled();
  });

  it("opens a signed link in a new tab and keeps it nowhere", async () => {
    const opened = vi.fn();
    vi.stubGlobal("open", opened);
    const url = "https://storage.example/evidence?signature=secret";
    const { dialog } = await open(await responseOf(JSON.stringify(report)), [200, { url }]);
    (await find(dialog, "[data-evidence]")).click();
    await vi.waitFor(() => { expect(opened).toHaveBeenCalledExactlyOnceWith(url, "_blank", "noopener,noreferrer"); });
    expect(dialog.innerHTML).not.toContain("signature");
  });
});
