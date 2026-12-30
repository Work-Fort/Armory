// SPDX-License-Identifier: Apache-2.0
// No row has more than four controls, and what a row leaves out can still be
// reached. These load the real menu, because its keyboard is part of that.
import { create } from "@bufbuild/protobuf";
import { UserProfileSchema } from "@workfort/proto";
import "@voidable/ui/components/button";
import "@voidable/ui/components/dropdown-menu";
import { beforeEach, expect, it, vi } from "vitest";
import "../../web/src/app";
import { navigate } from "../../web/src/lib/router";
import { session } from "../../web/src/lib/session";
import { exampleManifest } from "../fixtures/example-app";
import { find, serve, show, type Call } from "./setup";

const ME = { github_user_id: "7", github_login: "me", is_admin: true };
const page = (items: unknown[]) => ({ items, total: items.length, page: 1, limit: 25 });

function serveAdmin(answer: (call: Call) => [number, unknown?] | undefined = () => undefined): Call[] {
  return serve((call) => answer(call) ?? [200, call.path === "/api/v1/me" ? { authenticated: true, user: ME } : page([])]);
}

beforeEach(() => {
  session.known = true;
  session.user = create(UserProfileSchema, { githubUserId: 7n, githubLogin: "me", isAdmin: true });
});

const texts = (root: Element, selector: string) => [...root.querySelectorAll(selector)].map((element) => element.textContent.trim());
const isInMenu = (element: Element) => element.closest("void-dropdown-menu-content") !== null;
/** The controls of a row that are there while its menu is closed. */
const inline = (row: Element) => [...row.querySelectorAll("a, void-button")].filter((element) => !isInMenu(element));
const press = (element: Element, key: string) => element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
const item = (row: Element, label: string) => {
  const found = [...row.querySelectorAll<HTMLElement>("void-dropdown-menu-item")].find((element) => element.textContent.trim() === label);
  if (!found) throw new Error(`no item ${label}`);
  return found;
};

it("admin_moderation_nav_caps_inline_controls_at_four_and_reaches_overflow_sections", async () => {
  serveAdmin();
  history.replaceState(null, "", "/admin");
  const app = show("armory-app");
  const nav = () => find(app, ".admin-nav");
  const trigger = async () => find(await nav(), "[aria-label='More moderation sections']");

  expect(texts(await nav(), "void-nav-links > a")).toEqual(["Submissions", "Published apps", "Regressions"]);
  expect(inline(await nav())).toHaveLength(4);
  expect(texts(await nav(), "void-dropdown-menu-item")).toEqual(["Admins", "Blocked publishers", "Audit log"]);
  expect((await trigger()).hasAttribute("aria-current")).toBe(false);

  const sections = [["Admins", "/admin/admins"], ["Blocked publishers", "/admin/blocked"], ["Audit log", "/admin/audit"]] as const;
  for (const way of ["click", "keyboard"]) {
    for (const [label, path] of sections) {
      navigate("/admin");
      await vi.waitFor(async () => { expect((await nav()).querySelector("a[aria-current]")?.textContent).toBe("Submissions"); });
      const menu = await find(await nav(), "void-dropdown-menu");
      const entries = history.length;
      if (way === "click") {
        (await trigger()).click();
        await vi.waitFor(() => { expect(menu.hasAttribute("open")).toBe(true); });
        item(menu, label).querySelector("a")?.click();
      } else {
        press(await trigger(), "Enter");
        await vi.waitFor(() => { expect(document.activeElement).toBe(item(menu, "Admins")); });
        while (document.activeElement !== item(menu, label)) press(document.activeElement ?? menu, "ArrowDown");
        press(item(menu, label), "Enter");
      }
      expect(location.pathname).toBe(path);
      expect(history.length).toBe(entries + 1);
      // The row says that the page is in the menu, and the menu says which one it is.
      await vi.waitFor(async () => { expect((await trigger()).getAttribute("aria-current")).toBe("true"); });
      expect(texts(await nav(), "void-dropdown-menu-item[aria-current=page]")).toEqual([label]);
      expect((await nav()).querySelector("void-nav-links [aria-current]")).toBeNull();
    }
  }
});

it.each([
  ["wide", false, ["Apps", "Submit"], ["My submissions", "Admin", "Sign out"]],
  ["narrow", true, ["Apps"], ["Submit", "My submissions", "Admin", "Sign out"]],
] as const)("primary_nav_overflow_menu_keeps_header_within_four_controls_and_reaches_sign_out (%s)", async (_, matches, links, items) => {
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches }));
  let refuse = true;
  let isSignedIn = true;
  const calls = serveAdmin(({ path }) => {
    if (path === "/auth/logout") {
      if (refuse) return [500];
      isSignedIn = false;
      return [204];
    }
    return path === "/api/v1/me" && !isSignedIn ? [200, { authenticated: false }] : undefined;
  });
  const logouts = () => calls.filter(({ path }) => path === "/auth/logout").length;
  const bar = await find(show("armory-app"), "void-nav-bar");
  const trigger = await find(bar, "[aria-label='More actions']");
  expect(texts(bar, "void-nav-links > a")).toEqual(links);
  expect(inline(bar).length).toBeLessThanOrEqual(4);
  expect(texts(bar, "void-dropdown-menu-item")).toEqual(items);

  // ArrowUp opens the menu at its last item.
  press(trigger, "ArrowUp");
  const signOut = item(bar, "Sign out");
  await vi.waitFor(() => { expect(document.activeElement).toBe(signOut); });
  press(signOut, "Enter");
  // A refusal shows in the menu, which stays open for it.
  await vi.waitFor(() => { expect(signOut.textContent.trim()).toBe("Sign out failed, try again"); });
  expect(bar.querySelector("void-dropdown-menu")?.hasAttribute("open")).toBe(true);
  expect(logouts()).toBe(1);

  refuse = false;
  signOut.click();
  await vi.waitFor(() => { expect(bar.textContent).toContain("Sign in with GitHub"); });
  expect(logouts()).toBe(2);
  expect(bar.querySelector("void-dropdown-menu")).toBeNull();
  expect(inline(bar).filter((element) => !element.querySelector("a")).length).toBeLessThanOrEqual(4);
});

it("catalog_and_queue_pill_rows_cap_visible_items_with_overflow_summary", async () => {
  const commands = (count: number) => Array.from({ length: count }, (_, i) => ({ name: `c${String(i)}`, description: "x" }));
  const warnings = (...codes: string[]) => codes.map((code) => ({ code, message: code }));
  serve(({ path }) => {
    if (path.includes("categories")) return [200, { categories: [] }];
    if (path.includes("/admin/submissions")) {
      return [200, page([
        warnings("image_changed", "env_changed", "volumes_changed", "icon_changed", "verification_failed"),
        warnings("image_changed", "env_changed", "volumes_changed"),
      ].map((list, i) => ({ submission: { id: `s${String(i)}`, status: "pending", revision: 1, app: exampleManifest() }, warnings: list })))];
    }
    return [200, page([5, 2].map((count) => ({ app: { ...exampleManifest(`app-${String(count)}`), commands: commands(count) } })))];
  });

  const rows = async (tag: string) => {
    const element = show(tag);
    await find(element, ".pills");
    return [...element.querySelectorAll(".pills")].map((row) => ({ pills: texts(row, "void-badge"), more: texts(row, ".muted") }));
  };
  expect(await rows("armory-catalog")).toEqual([
    { pills: ["productivity", "/c0", "/c1"], more: ["+3 more"] },
    { pills: ["productivity", "/c0", "/c1"], more: [] },
  ]);
  // What is wrong comes before what only changed, so it is never among the hidden ones.
  expect(await rows("armory-queue")).toEqual([
    { pills: ["Verification failed", "Image", "Variables"], more: ["+2 more"] },
    { pills: ["Image", "Variables", "Volumes"], more: [] },
  ]);
});
