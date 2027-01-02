// SPDX-License-Identifier: Apache-2.0
// The web app keeps nothing in the browser: what must last belongs in the
// Worker's database. This fails on any use of the browser's storage.
import { render } from "lit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../web/src/app";
import { navigate } from "../../web/src/lib/router";
import { session } from "../../web/src/lib/session";
import { signInButton } from "../../web/src/lib/view";
import { exampleWorkflow, fullBundle } from "../fixtures/workflow-vectors";
import { find, serve, show } from "./setup";

const FORBIDDEN =
  /\b(?:localStorage|sessionStorage|indexedDB|caches|cookieStore|openDatabase)\b|\bdocument\s*(?:\??\.\s*|(?:\?\.\s*)?\[\s*["'`])cookie\b/g;

const files = import.meta.glob<string>(["../../web/src/**/*", "../../web/public/**/*", "../../web/index.html"], {
  query: "?raw",
  import: "default",
  eager: true,
});

const STORES = ["localStorage", "sessionStorage", "indexedDB", "caches", "cookieStore", "openDatabase"];

describe("TestNoBrowserStorage", () => {
  it("finds every way to reach the storage", () => {
    for (const code of [
      ...STORES.flatMap((name) => [`${name}.x`, `window.${name}`, `globalThis?.${name}`, `self["${name}"]`, `const { ${name} } = window`]),
      "document.cookie = 'a=b'", "window.document?.cookie", "document['cookie']", 'document?.["cookie"]', "document\n  .cookie",
    ]) {
      expect(code.match(FORBIDDEN), code).toHaveLength(1);
    }
    for (const code of ["cached", "a cookie", "storage", "documents.cookie"]) expect(code.match(FORBIDDEN), code).toBeNull();
  });

  it("is not in the source of the web app", () => {
    expect(Object.keys(files)).toEqual(expect.arrayContaining(["../../web/index.html", "../../web/src/main.ts", "../../web/src/lib/session.ts"]));
    const found = Object.entries(files).flatMap(([file, text]) =>
      [...text.matchAll(FORBIDDEN)].map((use) => `${file}:${String(text.slice(0, use.index).split("\n").length)} ${use[0]}`));
    expect(found).toEqual([]);
  });

  describe("while the app runs", () => {
    const touched: string[] = [];
    let restore: (() => void)[] = [];

    /** Makes any access fail, and remembers it in case the app catches the error. */
    const forbid = (target: object, name: string) => {
      const original = Object.getOwnPropertyDescriptor(target, name);
      const fail = () => {
        touched.push(name);
        throw new Error(`${name} was used`);
      };
      Object.defineProperty(target, name, { configurable: true, get: fail, set: fail });
      restore.push(() => {
        if (original) Object.defineProperty(target, name, original);
        else Reflect.deleteProperty(target, name);
      });
    };

    const stay = (event: Event) => { event.preventDefault(); };

    beforeEach(() => {
      touched.length = 0;
      for (const name of STORES) forbid(window, name);
      forbid(document, "cookie");
      vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: false }));
      // The sign-in link leaves the app, which the test must not.
      addEventListener("click", stay);
    });

    afterEach(() => {
      removeEventListener("click", stay);
      for (const undo of restore) undo();
      restore = [];
      session.known = false;
      session.user = undefined;
    });

    it("notices an access", () => {
      for (const name of STORES) expect(() => Reflect.get(window, name) as unknown, name).toThrow("was used");
      expect(() => document.cookie).toThrow("was used");
      expect(touched).toEqual([...STORES, "cookie"]);
    });

    it("signs in from any page without storing where to return", async () => {
      serve(() => [200, { authenticated: false }]);
      history.replaceState(null, "", "/submit?from=abc");
      const app = show("armory-app");
      const link = await find(app, "void-nav-bar a[href^='/auth/github']");
      const hrefs = () => [...app.querySelectorAll("a[href^='/auth/github']")].map((a) => a.getAttribute("href"));
      await vi.waitFor(() => { expect(hrefs()).toEqual(Array(2).fill("/auth/github?return_to=%2Fsubmit%3Ffrom%3Dabc")); });
      link.click();
      navigate("/");
      await vi.waitFor(() => { expect(hrefs()).toEqual(["/auth/github"]); });
      expect(touched).toEqual([]);
    });

    it("links to the sign-in with the page to return to", () => {
      const hrefAt = (path: string) => {
        history.replaceState(null, "", path);
        const root = document.createElement("div");
        render(signInButton(), root);
        return root.querySelector("a")?.getAttribute("href");
      };
      expect(hrefAt("/")).toBe("/auth/github");
      expect(hrefAt("/?q=a%26b&page=2")).toBe("/auth/github?return_to=%2F%3Fq%3Da%2526b%26page%3D2");
      expect(hrefAt("/my-submissions")).toBe("/auth/github?return_to=%2Fmy-submissions");
      expect(hrefAt("/workflows/purchases/steps")).toBe("/auth/github?return_to=%2Fworkflows%2Fpurchases%2Fsteps");
      expect(touched).toEqual([]);
    });

    it("shows every page to a signed-in admin", async () => {
      serve(({ path }) => path === "/api/v1/me"
        ? [200, { authenticated: true, user: { github_user_id: "7", github_login: "me", is_admin: true, is_blocked: false } }]
        : [500]);
      const app = show("armory-app");
      await find(app, ".user");
      for (const [path, tag] of [
        ["/", "armory-catalog"], ["/apps/hello", "armory-detail"], ["/submit", "armory-submit"],
        ["/my-submissions", "armory-mine"], ["/workflows", "armory-workflows"], ["/workflows/purchases", "armory-workflow"],
        ["/submit/workflow", "armory-submit-workflow"], ["/my-submissions/workflows", "armory-mine-workflows"],
        ["/admin", "armory-queue"], ["/admin/workflows", "armory-workflow-queue"],
        ["/admin/workflows/abc", "armory-workflow-review"],
      ] as const) {
        navigate(path);
        await find(app, `main ${tag}`);
      }
      expect(touched).toEqual([]);
    });

    it("shows a workflow, its preview and its lists", async () => {
      const workflow = {
        ...exampleWorkflow("purchases"),
        bundle_digest: fullBundle.bundle_digest,
        bundle_size_bytes: fullBundle.bundle_size_bytes,
        bundle_url: `https://armory.test/workflows/sha256/${fullBundle.bundle_digest.replace("sha256:", "")}.json`,
      };
      vi.stubGlobal("fetch", (path: string) => Promise.resolve(
        path === "/api/v1/me" ? Response.json({ authenticated: false })
          : path.startsWith("/workflows/sha256/") ? new Response(fullBundle.canonical)
            : Response.json({ workflow: { workflow, owner_login: "me" } })));
      history.replaceState(null, "", "/workflows/purchases");
      const app = show("armory-app");
      await find(app, "armory-workflow-preview");
      for (const list of ["steps", "permissions", "instructions"]) {
        navigate(`/workflows/purchases/${list}`);
        await vi.waitFor(() => {
          expect(app.querySelector("armory-workflow-preview")).toBeNull();
          expect(app.querySelector("void-nav-bar a[href^='/auth/github']")?.getAttribute("href")).toContain(list);
        });
      }
      expect(touched).toEqual([]);
    });
  });
});
