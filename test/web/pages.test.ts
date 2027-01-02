// SPDX-License-Identifier: Apache-2.0
// The pages with a fake server. The void-* elements are not loaded, so these
// look at what the pages give them.
import { create } from "@bufbuild/protobuf";
import { CatalogAppSchema, toWireJson, UserProfileSchema } from "@workfort/proto";
import { render } from "lit";
import { beforeEach, expect, it, vi } from "vitest";
import { router } from "../../web/src/lib/router";
import { session } from "../../web/src/lib/session";
import { adminPage, DELIST_NOTICE } from "../../web/src/pages/admin";
import "../../web/src/pages/catalog";
import "../../web/src/pages/detail";
import "../../web/src/pages/mine";
import "../../web/src/pages/submit";
import css from "../../web/src/style.css?raw";
import { exampleManifest } from "../fixtures/example-app";
import { exampleApp, find, serve, show, type } from "./setup";

const HTML = "<img src=x onerror=alert(1)>";
const listed = (change = {}) => ({ app: { ...exampleManifest(), ...change }, owner_login: "me", created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z" });

const signIn = (isAdmin = false, isBlocked = false) => {
  session.known = true;
  session.user = create(UserProfileSchema, { githubUserId: 7n, githubLogin: "me", isAdmin, isBlocked });
};
beforeEach(() => { signIn(); });

it("searches on the server and keeps the search in the URL", async () => {
  history.replaceState(null, "", "/?category=media&page=2");
  const calls = serve(({ path }) => [200, path.includes("categories")
    ? { categories: [{ name: "media", count: 1200 }] }
    : { items: [listed({ label: HTML, icon_url: "https://elsewhere.example/icon.png" })], total: 1200, page: 2, limit: 24 }]);
  const page = show("armory-catalog");
  const pagination = await find(page, "void-pagination");
  const lists = () => calls.map(({ path }) => path).filter((path) => path.startsWith("/api/v1/apps"));
  expect(lists()).toEqual(["/api/v1/apps?category=media&page=2&limit=24"]);
  expect(pagination.getAttribute("total-items")).toBe("1200");

  // Publishers' text stays text, and only Armory's icons are loaded.
  expect(page.querySelector("img")).toBeNull();
  expect(page.querySelector("void-card-title")?.textContent).toBe(HTML);

  type(await find(page, "void-input"), "two words");
  await vi.waitFor(() => { expect(location.search).toBe("?q=two+words&category=media"); });
  expect(lists().at(-1)).toBe("/api/v1/apps?q=two+words&category=media&page=1&limit=24");
  pagination.dispatchEvent(new CustomEvent("void-change", { detail: { value: 3 } }));
  expect(location.search).toBe("?q=two+words&category=media&page=3");
});

it("tells an empty catalog from a search without matches", async () => {
  serve(({ path }) => [200, path.includes("categories") ? { categories: [] } : { items: [], total: 0, page: 1, limit: 24 }]);
  expect((await find(show("armory-catalog"), ".empty-title")).textContent).toBe("No apps yet");
  document.body.replaceChildren();
  history.replaceState(null, "", "/?q=x");
  expect((await find(show("armory-catalog"), ".empty-title")).textContent).toBe("No apps match");
});

it("masks generated secrets until they are shown", async () => {
  const panel = show("armory-install", { app: exampleApp() });
  await vi.waitFor(() => { expect(panel.querySelector("[data-env-file]")?.textContent).toContain("SIGNING_KEY=••••"); });
  const input = await find(panel, "[data-env=SIGNING_KEY]");
  const secret = (input as HTMLInputElement).value;
  expect(secret).toMatch(/^[0-9a-f]{64}$/);
  expect(input.getAttribute("type")).toBe("password");
  expect(panel.innerHTML).not.toContain(secret);
  expect(panel.innerHTML).not.toContain("workfort://");
  (await find(panel, "[aria-label='Show SIGNING_KEY']")).click();
  await vi.waitFor(() => { expect(input.getAttribute("type")).toBe("text"); });
});

it("sends nothing while the manifest has problems", async () => {
  const calls = serve(() => [500]);
  const page = show("armory-submit");
  (await find(page, "form")).dispatchEvent(new Event("submit", { cancelable: true }));
  expect((await find(page, "[data-problems]")).textContent).toContain("container.image");
  expect(calls).toEqual([]);
});

it("edits the revision it opened, and offers the latest one after a conflict", async () => {
  history.replaceState(null, "", "/submit?edit=sub_1");
  let revision = 2;
  const calls = serve(({ method }) => method === "PUT"
    ? [409, { title: "Conflict", status: 409, code: "stale_revision", detail: "the latest revision is 3" }]
    : [200, { submission: { id: "sub_1", status: "pending", revision, app: exampleManifest() } }]);
  const page = show("armory-submit");
  const form = await find(page, "form");
  expect(page.textContent).toContain("Save revision 3");
  revision = 3;
  form.dispatchEvent(new Event("submit", { cancelable: true }));
  const reload = await find(page, "[data-save-error] void-button");
  expect(calls.at(-1)).toMatchObject({ method: "PUT", body: { app: exampleManifest(), expected_revision: 2 } });
  reload.click();
  await vi.waitFor(() => { expect(page.textContent).toContain("Save revision 4"); });
});

it("submits the tags of the form as a list, and shows what is wrong with one of them", async () => {
  history.replaceState(null, "", "/submit?edit=sub_1");
  const calls = serve(() => [200, { submission: { id: "sub_1", status: "pending", revision: 1, app: exampleManifest() } }]);
  const page = show("armory-submit");
  const form = await find(page, "form");
  const input = await find(page, "[data-field=tags]");
  const field = input.closest("void-field");
  expect(field?.getAttribute("label")).toBe("Tags");
  expect(field?.hasAttribute("required")).toBe(false);
  expect(field?.querySelector("void-field-helper")?.textContent).toBe("Optional lowercase words separated by commas, such as chat, agents");
  type(input, "chat, Agents");
  await vi.waitFor(() => { expect(field?.getAttribute("error")).toContain("must match"); });
  type(input, "chat, agents");
  await vi.waitFor(() => { expect(field?.getAttribute("error") ?? "").toBe(""); });
  form.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => { expect(calls.at(-1)).toMatchObject({ method: "PUT", body: { app: { ...exampleManifest(), tags: ["chat", "agents"] } } }); });
});

it("keeps blocked publishers out of the editor", async () => {
  signIn(false, true);
  const page = show("armory-submit");
  await find(page, "[data-blocked]");
  expect(page.querySelector("form")).toBeNull();
});

const reviewed = (revision: number, tagline: string) => ({
  review: {
    submission: { id: "sub_1", status: "pending", revision, app: { ...exampleManifest(), tagline }, submitter_github_id: "7", submitter_github_login: "me" },
    published_app: toWireJson(CatalogAppSchema, exampleApp()),
    warnings: [{ code: "registry_owner_mismatch", message: "The image belongs to example-org" }, { code: "env_changed", message: "container.env: added X" }],
  },
});

it("approves only the revision on the page, and shows the newer one after a conflict", async () => {
  let current = reviewed(1, "First");
  const calls = serve(({ method, body }) => {
    if (method === "GET") return [200, current];
    return (body as { revision: number }).revision === current.review.submission.revision
      ? [200, { submission: current.review.submission }]
      : [409, { title: "Conflict", status: 409, code: "stale_revision", detail: "the latest revision is 2" }];
  });
  const page = show("armory-review", { submission: "sub_1" });
  const approve = await find(page, "[data-approve]");
  expect(page.querySelector("[data-warning=registry_owner_mismatch]")?.textContent).toContain("belongs to example-org");
  const row = page.querySelector("[data-field=tagline]");
  expect(row?.getAttribute("data-change")).toBe("changed");
  expect(row?.querySelector(".diff-before")?.textContent).toContain(exampleManifest().tagline);

  current = reviewed(2, HTML);
  approve.click();
  expect((await find(page, "[data-notice]")).textContent).toContain("Revision 1 was not approved. This page now shows revision 2");
  expect(calls.filter(({ method }) => method === "POST")).toEqual([
    { method: "POST", path: "/api/v1/admin/submissions/sub_1/approve", body: { revision: 1 } },
  ]);
  expect(page.querySelector("[data-field=tagline] .diff-after")?.textContent).toContain(HTML);
  expect(page.querySelector("img")).toBeNull();

  approve.click();
  await vi.waitFor(() => { expect(calls.at(-2)?.body).toEqual({ revision: 2 }); });
  await vi.waitFor(() => { expect(page.querySelector("[data-notice]")?.textContent).toContain("Revision 2 is published"); });
});

it.each([true, false])("lets every admin add admins and remove those not configured (configured: %s)", async (bootstrap) => {
  signIn(true);
  const items = [
    { github_user_id: "1", github_login: "root", is_bootstrap: true },
    { github_user_id: "7", github_login: "me", is_bootstrap: bootstrap },
    { github_user_id: "8", github_login: "other" },
  ];
  serve(() => [200, { items, total: 3, page: 1, limit: 25 }]);
  const page = show("armory-admins");
  await find(page, "table");
  expect(page.querySelector("[data-add-admin]")).not.toBeNull();
  expect(page.querySelector("[data-read-only]")).toBeNull();
  expect(page.querySelector("th[data-stack=actions]")?.textContent).toBe("Actions");
  const actions = [...page.querySelectorAll("tbody tr")].map((row) => {
    const cell = row.querySelector("td:last-child");
    return [cell?.textContent.trim(), cell?.querySelector("[data-remove]") !== null];
  });
  expect(actions).toEqual(items.map((item) => item.is_bootstrap ? ["Configured", false] : ["Remove", true]));
});

it("says what delisting does not do, and needs a reason", async () => {
  signIn(true);
  const calls = serve(({ method }) => method === "GET" ? [200, { items: [listed()], total: 1, page: 1, limit: 25 }] : [204]);
  const page = show("armory-published");
  (await find(page, "[data-delist]")).click();
  await vi.waitFor(() => { expect(page.querySelector("void-dialog")?.textContent).toContain(DELIST_NOTICE); });
  expect(DELIST_NOTICE).toBe("Delisting hides this app from the catalog only. Copies already installed in forts keep running, and WorkFort does not warn about delisted apps yet.");
  const confirm = await find(page, "[data-confirm]");
  expect(confirm.hasAttribute("disabled")).toBe(true);
  type(await find(page, "[data-reason]"), "Broken");
  await vi.waitFor(() => { expect(confirm.hasAttribute("disabled")).toBe(false); });
  confirm.click();
  await find(page, "[data-done]");
  expect(calls.at(-1)).toEqual({ method: "POST", path: "/api/v1/admin/apps/example-app/delist", body: { reason: "Broken" } });
  expect(page.querySelector("[data-delist]")).toBeNull();
});

const submission = (status: string) => ({ id: `sub_${status}`, status, revision: 1, app: exampleManifest(), submitter_github_id: "7", submitter_github_login: "me" });

it("pages_use_full_width_layout", async () => {
  signIn(true);
  serve(({ path }) => [200, path.includes("categories")
    ? { categories: [] }
    : path.startsWith("/api/v1/apps/") ? { app: listed() } : { items: [], total: 0, page: 1, limit: 24 }]);
  await find(show("armory-catalog"), "void-page[width=full] .catalog");
  await find(show("armory-detail", { app: "example-app" }), "void-page[width=full] .detail");
  for (const path of ["/admin", "/admin/apps", "/admin/submissions/sub_1"]) {
    const admin = document.createElement("div");
    render(adminPage(path), admin);
    expect(admin.querySelector("void-page")?.getAttribute("width"), path).toBe("full");
  }
});

const detailOf = async (change = {}) => {
  serve(() => [200, { app: listed(change) }]);
  const page = show("armory-detail", { app: "example-app" });
  await find(page, "aside dl");
  return page;
};
const textsOf = (root: Element | null | undefined, selector: string) =>
  [...(root?.querySelectorAll(selector) ?? [])].map((element) => element.textContent.replace(/\s+/g, " ").trim());

it("detail_page_facts_box_matches_approved_order_labels_and_tags", async () => {
  const page = await detailOf({ tags: ["notes", "productivity", "agents", "notes"], min_scope_version: "0.80.0", min_voidable_ui: "0.40.0" });
  const box = page.querySelector("aside > void-panel");
  expect(textsOf(box, "dt")).toEqual([
    "Security check", "Version", "Made by", "License", "Links", "Tags",
    "Published by", "Platforms", "WorkFort checks", "Needs", "Image", "Updated",
  ]);
  const values = [...(box?.querySelectorAll("dd") ?? [])].slice(1);
  expect(values.slice(0, 3).map((value) => value.textContent)).toEqual(["0.1.0", "Example Org", "Apache-2.0"]);
  expect([...(values[3]?.querySelectorAll("a") ?? [])].map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
    ["Code", "https://github.com/example-org/example-app"], ["Documentation", "https://example.org/docs"],
  ]);
  expect(textsOf(values[4], "void-badge[color=success]")).toEqual(["productivity", "notes", "agents"]);
  expect(textsOf(values[8], "void-badge")).toEqual(["WorkFort 0.80.0 or later"]);
  expect(page.textContent).not.toContain("Voidable UI");
  document.body.replaceChildren();

  // Without the optional facts and tags.
  const plain = await detailOf({ min_scope_version: undefined, min_voidable_ui: undefined });
  expect(textsOf(plain, "aside dt")).toEqual([
    "Security check", "Version", "Made by", "License", "Links", "Tags", "Published by", "Platforms", "WorkFort checks", "Image", "Updated",
  ]);
  expect(textsOf(plain, "aside .tags void-badge")).toEqual(["productivity"]);
  document.body.replaceChildren();

  // The oldest Voidable UI version is not for people who install apps.
  const voidableOnly = await detailOf({ min_scope_version: undefined, min_voidable_ui: "0.40.0" });
  expect(textsOf(voidableOnly, "aside dt")).not.toContain("Needs");
  expect(voidableOnly.textContent).not.toContain("Voidable UI");
});

it("detail_page_title_uses_pipe_separator", async () => {
  await detailOf({ label: "Uplink" });
  expect(document.title).toBe("Uplink | WorkFort Apps");
});

it("other_page_titles_use_pipe_separator", () => {
  signIn(true);
  serve(() => [200, { items: [], total: 0, page: 1, limit: 24 }]);
  const titles = {
    "armory-submit": "Submit an app | WorkFort Apps",
    "armory-mine": "My submissions | WorkFort Apps",
    "armory-queue": "Submissions | WorkFort Apps moderation",
    "armory-published": "Published apps | WorkFort Apps moderation",
    "armory-admins": "Admins | WorkFort Apps moderation",
    "armory-blocked": "Blocked publishers | WorkFort Apps moderation",
    "armory-regressions": "Regressions | WorkFort Apps moderation",
    "armory-audit": "Audit log | WorkFort Apps moderation",
    "armory-review": "Review | WorkFort Apps moderation",
  };
  for (const [tag, title] of Object.entries(titles)) {
    show(tag, tag === "armory-review" ? { submission: "sub_1" } : {});
    expect(document.title, tag).toBe(title);
  }
});

it("catalog_and_detail_copy_use_the_display_names", async () => {
  const oldNames = /Armory|App Store/;
  const detail = await detailOf();
  await vi.waitFor(() => { expect(detail.textContent).toContain("from WorkFort Apps."); });
  expect(detail.textContent).toContain("Open WorkFort and go to Apps.");
  expect(detail.textContent).not.toMatch(oldNames);
  expect(document.title).not.toMatch(oldNames);
  document.body.replaceChildren();

  history.replaceState(null, "", "/");
  serve(({ path }) => [200, path.includes("categories") ? { categories: [] } : { items: [listed()], total: 1, page: 1, limit: 24 }]);
  const catalog = show("armory-catalog");
  await find(catalog, "void-card-title");
  expect(catalog.textContent).toContain("install them from Apps in WorkFort.");
  expect(catalog.textContent).not.toMatch(oldNames);
  expect(document.title).toBe("WorkFort Apps");
});

it("detail_page_omits_commands_section_when_empty", async () => {
  expect(textsOf(await detailOf(), "h2")).toContain("Slash commands");
  document.body.replaceChildren();
  const page = await detailOf({ commands: [] });
  expect(textsOf(page, "h2")).toEqual(["About", "Install in WorkFort", "Run it on another host"]);
  expect(page.querySelector(".commands")).toBeNull();
});

it("submission_and_delisted_states_render_void_state", async () => {
  signIn(true);
  const colors = { pending: "info", approved: "success", rejected: "error" };
  const state = async (page: HTMLElement, status: string, color: string) => {
    const element = await vi.waitFor(() => {
      const found = [...page.querySelectorAll("void-state")].find(({ textContent }) => textContent === status);
      if (!found) throw new Error(`no void-state says ${status}`);
      return found;
    });
    expect(element.getAttribute("color")).toBe(color);
    expect([...page.querySelectorAll("void-badge")].map(({ textContent }) => textContent)).not.toContain(status);
  };

  serve(() => [200, { items: Object.keys(colors).map(submission), total: 3, page: 1, limit: 25 }]);
  const mine = show("armory-mine");
  // To its publisher, a submission says how its review went.
  const results: Record<string, string> = { pending: "Not finished yet", approved: "Passed", rejected: "Not accepted" };
  for (const [status, color] of Object.entries(colors)) await state(mine, results[status] ?? "", color);

  for (const [status, color] of Object.entries(colors)) {
    serve(() => [200, { review: { submission: submission(status), warnings: [] } }]);
    await state(show("armory-review", { submission: `sub_${status}` }), status, color);
  }

  serve(({ method }) => method === "GET" ? [200, { items: [listed()], total: 1, page: 1, limit: 25 }] : [204]);
  const published = show("armory-published");
  (await find(published, "[data-delist]")).click();
  type(await find(published, "[data-reason]"), "Broken");
  const confirm = await find(published, "[data-confirm]:not([disabled])");
  confirm.click();
  await state(published, "delisted", "default");
});

it("catalog_category_sidebar_renders_icon_name_count_and_selected_state", async () => {
  history.replaceState(null, "", "/?category=media");
  serve(({ path }) => [200, path.includes("categories")
    ? { categories: [{ name: "media", count: 3 }, { name: "beekeeping", count: 2 }, { name: "constructor", count: 1 }] }
    : { items: [], total: 0, page: 1, limit: 24 }]);
  const page = show("armory-catalog");
  await find(page, ".catalog-side a:nth-of-type(4)");
  const rows = () => [...page.querySelectorAll(".catalog-side a")].map((row) => ({
    // In the order of the row: the count is at its end.
    parts: [...row.children].map((part) => part.getAttribute("data-icon") ?? part.textContent),
    drawn: (row.querySelector("svg[aria-hidden=true]")?.childElementCount ?? 0) > 0,
    current: row.getAttribute("aria-current"),
  }));
  expect(rows()).toEqual([
    { parts: ["all", "All apps", "6"], drawn: true, current: null },
    { parts: ["media", "media", "3"], drawn: true, current: "page" },
    { parts: ["other", "beekeeping", "2"], drawn: true, current: null },
    { parts: ["other", "constructor", "1"], drawn: true, current: null },
  ]);
  history.replaceState(null, "", "/");
  router.dispatchEvent(new Event("change"));
  await vi.waitFor(() => { expect(rows().map(({ current }) => current)).toEqual(["page", null, null, null]); });
});

it("catalog_result_count_hidden_on_unfiltered_all_apps_and_shown_when_filtered", async () => {
  serve(({ path }) => [200, path.includes("categories")
    ? { categories: [{ name: "media", count: 2 }] }
    : { items: [listed()], total: 2, page: 1, limit: 24 }]);
  const page = show("armory-catalog");
  await find(page, ".app-card");
  expect(page.querySelector(".result-count")).toBeNull();
  for (const search of ["?q=example", "?category=media", "?q=example&category=media"]) {
    history.replaceState(null, "", `/${search}`);
    router.dispatchEvent(new Event("change"));
    expect((await find(page, ".result-count")).textContent, search).toBe("2 apps");
    history.replaceState(null, "", "/");
    router.dispatchEvent(new Event("change"));
    await vi.waitFor(() => { expect(page.querySelector(".result-count"), `after ${search}`).toBeNull(); });
  }
});

it("catalog_and_detail_spacing_match_approved_sizes", async () => {
  const style = document.createElement("style");
  // The theme's default sizes, and the ones that these gaps had before.
  style.textContent = `:root { --void-space-6: 24px; --void-space-12: 48px; --void-gap-inside: 16px; --void-gap-section: 79px; }
    ${css}`;
  document.head.append(style);
  try {
    const gapOf = async (page: HTMLElement, selector: string) => getComputedStyle(await find(page, selector)).gap;
    serve(({ path }) => [200, path.includes("categories")
      ? { categories: [] }
      : path.startsWith("/api/v1/apps/") ? { app: listed() } : { items: [listed()], total: 1, page: 1, limit: 24 }]);

    const catalog = show("armory-catalog");
    await find(catalog, ".catalog-main > .catalog-search + void-card-grid");
    expect(await gapOf(catalog, ".catalog-main")).toBe("24px");

    const detail = show("armory-detail", { app: "example-app" });
    await find(detail, ".detail-main > armory-install > void-section");
    expect(await gapOf(detail, ".detail-main")).toBe("48px");
    expect(await gapOf(detail, "armory-install")).toBe("48px");
  } finally {
    style.remove();
  }
});
