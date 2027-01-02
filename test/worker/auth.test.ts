// SPDX-License-Identifier: Apache-2.0
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { base64Url } from "../../src/worker/session";
import { sha256Hex } from "../../src/worker/wire";
import { addAdmin, block, COOKIE, ORIGIN, send, signIn } from "./client";

const GITHUB_TOKEN = "gho_must-never-be-kept";
const bindings = { GITHUB_CLIENT_ID: "client-1", GITHUB_CLIENT_SECRET: "app-secret" };
const DAY = 24 * 60 * 60 * 1000;

interface GitHubAnswers {
  token?: unknown;
  user?: unknown;
  status?: number;
}

/** Stands in for GitHub. Any other outgoing request fails the test. */
function mockGitHub({
  token = { access_token: GITHUB_TOKEN, token_type: "bearer", scope: "" },
  user = { id: 583231, login: "octocat", email: "private@example.org" },
  status = 200,
}: GitHubAnswers = {}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    if (input === "https://github.com/login/oauth/access_token") return Promise.resolve(Response.json(token));
    if (input === "https://api.github.com/user") return Promise.resolve(Response.json(user, { status }));
    return Promise.reject(new Error("unexpected request"));
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

/** GET /auth/github, and what the browser takes from it to the callback. */
async function start(base = ORIGIN, query = "") {
  const response = await send(`/auth/github${query}`, { bindings, base });
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("Location") ?? "");
  const setCookie = response.headers.get("Set-Cookie") ?? "";
  return {
    location,
    setCookie,
    cookie: setCookie.split(";")[0] ?? "",
    state: location.searchParams.get("state") ?? "",
  };
}

const callback = (query: string, cookie?: string, base = ORIGIN) =>
  send(`/auth/github/callback?${query}`, { bindings, cookie, base });

const sessions = async () =>
  (await env.DB.prepare("SELECT * FROM sessions").all()).results;

describe("GET /auth/github", () => {
  it("sends the browser to GitHub with state and PKCE, and without a scope", async () => {
    const { location, setCookie, cookie, state } = await start();
    expect(location.origin + location.pathname).toBe("https://github.com/login/oauth/authorize");
    expect([...location.searchParams.keys()].sort()).toEqual([
      "client_id", "code_challenge", "code_challenge_method", "redirect_uri", "state",
    ]);
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/github/callback`);
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(setCookie).toMatch(
      /^__Host-armory_oauth=[\w-]{43}\.[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/,
    );
    const verifier = cookie.split(".")[1] ?? "";
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    expect(location.searchParams.get("code_challenge")).toBe(base64Url(new Uint8Array(digest)));
    expect((await start()).state).not.toBe(state);
  });

  it("answers 503 until the OAuth app is set up", async () => {
    for (const path of ["/auth/github", "/auth/github/callback"]) {
      const response = await send(path);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: "sign_in_unavailable" });
    }
  });

  it("limits sign-ins when the limiter is bound", async () => {
    const limit = vi.fn(() => Promise.resolve({ success: false }));
    for (const path of ["/auth/github", "/auth/github/callback"]) {
      const response = await send(path, {
        bindings: { ...bindings, SIGN_IN_RATE_LIMITER: { limit } },
        headers: { "CF-Connecting-IP": "192.0.2.1" },
      });
      expect(response.status).toBe(429);
      expect(limit).toHaveBeenLastCalledWith({ key: "192.0.2.1" });
    }
  });

  it("allows only GET", async () => {
    for (const path of ["/auth/github", "/auth/github/callback"]) {
      const response = await send(path, { method: "POST" });
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("GET");
    }
  });
});

describe("GET /auth/github/callback", () => {
  it("signs in, and keeps neither the GitHub token nor its own", async () => {
    const github = mockGitHub();
    const log = [vi.spyOn(console, "log"), vi.spyOn(console, "error")];
    const { cookie, state } = await start();
    const response = await callback(`code=c0de&state=${state}`, cookie);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/");

    const [exchange, profile] = github.mock.calls;
    const sent = new URLSearchParams(exchange?.[1]?.body as URLSearchParams);
    expect(Object.fromEntries(sent)).toEqual({
      client_id: "client-1",
      client_secret: "app-secret",
      code: "c0de",
      redirect_uri: `${ORIGIN}/auth/github/callback`,
      code_verifier: cookie.split(".")[1],
    });
    expect(new Headers(profile?.[1]?.headers).get("Authorization")).toBe(`Bearer ${GITHUB_TOKEN}`);
    expect(github).toHaveBeenCalledTimes(2);

    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(2);
    const token = /^__Host-armory_session=([\w-]{43}); Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800$/.exec(
      cookies[0] ?? "",
    )?.[1];
    expect(cookies[1]).toBe("__Host-armory_oauth=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");

    const rows = await sessions();
    expect(rows).toMatchObject([
      { token_hash: await sha256Hex(token ?? ""), github_user_id: 583231, github_login: "octocat" },
    ]);
    const { created_at: created, expires_at: expires } = rows[0] as Record<string, string>;
    expect(Date.parse(expires ?? "") - Date.parse(created ?? "")).toBe(7 * DAY);

    const kept = JSON.stringify([rows, [...response.headers], log.map(({ mock }) => mock.calls)]);
    expect(kept).not.toContain(GITHUB_TOKEN);
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(await (await send("/api/v1/me", { token })).json()).toMatchObject({ authenticated: true });
  });

  /** Where a whole sign-in with this return_to ends. */
  const endsAt = async (returnTo: string) => {
    const { cookie, setCookie, state, location } = await start(ORIGIN, `?return_to=${returnTo}`);
    expect(setCookie.length, returnTo).toBeLessThan(4096);
    expect(location.href, returnTo).not.toContain("return_to");
    const response = await callback(`code=c&state=${state}`, cookie);
    expect(response.status, returnTo).toBe(302);
    return response.headers.get("Location");
  };

  it("goes back to the page where the sign-in started", async () => {
    mockGitHub();
    expect(await endsAt("/submit?from=abc")).toBe("/submit?from=abc");
    for (const [path, expected = path] of [
      ["/submit?edit=sub_1&from=abc"],
      ["/?q=v1.2;a,b&category=media"],
      ["/apps/hello.world"],
      ["/?q=100%25&next=https://evil.example"],
      ["/?q=é", "/?q=%C3%A9"],
      [`/${"x".repeat(511)}`],
    ] as const) {
      expect(await endsAt(encodeURIComponent(path)), path).toBe(expected);
    }
  });

  it("never goes to another site", async () => {
    mockGitHub();
    for (const path of [
      "", "submit", "//evil.com", "///evil.com", "https://evil.com", "/\\evil.com", "\\\\evil.com", "javascript:alert(1)",
      "/.//evil.com", "/x/..//evil.com", "/./\\evil.com", "/\t/evil.com", "/\n/evil.com", "/submit\r\nX-Evil: 1", "/\0", "/\u0085",
      " //evil.com", `/${"x".repeat(512)}`, `/${"é".repeat(511)}`,
    ]) {
      expect(await endsAt(encodeURIComponent(path)), JSON.stringify(path)).toBe("/");
    }
  });

  it("checks the path in the cookie again", async () => {
    mockGitHub();
    for (const kept of ["//evil.com", "%2F%2Fevil.com", "https%3A%2F%2Fevil.com", "%2F%5Cevil.com", "%2F%0A%2Fevil.com", "%", ""]) {
      const { cookie, state } = await start();
      const response = await callback(`code=c&state=${state}`, `${cookie}.${kept}`);
      expect(response.headers.get("Location"), kept).toBe("/");
    }
  });

  it("refuses a wrong, missing or reused state without asking GitHub", async () => {
    const github = mockGitHub();
    const { cookie, state } = await start();
    const other = await start();
    for (const [query, sent] of [
      [`code=c&state=${other.state}`, cookie],
      ["code=c", cookie],
      ["code=c&state=", "__Host-armory_oauth=."],
      ["code=c&state=", "__Host-armory_oauth="],
      [`code=c&state=${state}`, undefined],
      // The name that only counts on localhost.
      [`code=c&state=${state}`, cookie.replace("__Host-", "")],
    ] as const) {
      const response = await callback(query, sent);
      expect(response.status, query).toBe(400);
      expect(await response.json()).toMatchObject({ code: "invalid_state" });
      expect(response.headers.getSetCookie()).toEqual([expect.stringMatching(/^__Host-armory_oauth=;.*Max-Age=0$/)]);
    }
    expect(github).not.toHaveBeenCalled();
    expect(await sessions()).toEqual([]);
  });

  it("does not sign in when the user or GitHub refuses", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const attempt = async (query = "code=c") => {
      const { cookie, state } = await start();
      const response = await callback(`${query}&state=${state}`, cookie);
      return [response.status, (await response.json<{ code: string }>()).code];
    };
    expect(await attempt("error=access_denied")).toEqual([400, "sign_in_refused"]);
    for (const answers of [
      { token: { error: "bad_verification_code" } },
      { token: null },
      { status: 401 },
      { user: { login: "octocat" } },
      { user: { id: "583231", login: "octocat" } },
      { user: { id: 0, login: "octocat" } },
    ]) {
      mockGitHub(answers);
      expect(await attempt(), JSON.stringify(answers)).toEqual([502, "github_error"]);
    }
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("down"));
    expect(await attempt()).toEqual([502, "github_error"]);
    expect(await sessions()).toEqual([]);
  });

  it("replaces the browser's old session and removes expired ones", async () => {
    mockGitHub();
    const old = await signIn(1);
    await signIn(2, "gone", "2026-01-01T00:00:00.000Z");
    await signIn(3);
    const { cookie, state } = await start();
    await callback(`code=c&state=${state}`, `${cookie}; ${COOKIE}=${old}`);
    expect((await sessions()).map((row) => row.github_user_id).sort()).toEqual([3, 583231]);
  });

  it("uses plain cookies on http://localhost only", async () => {
    mockGitHub();
    const base = "http://localhost:8787";
    const { cookie, setCookie, state } = await start(base);
    expect(setCookie).toMatch(/^armory_oauth=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600$/);
    const response = await callback(`code=c&state=${state}`, cookie, base);
    expect(response.headers.getSetCookie()[0]).toMatch(/^armory_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax;/);
    expect((await start("http://armory.test")).setCookie).toContain("; Secure;");
  });
});

describe("POST /auth/logout", () => {
  it("ends the session in D1 and in the browser", async () => {
    const token = await signIn(1);
    const other = await signIn(1);
    const response = await send("/auth/logout", { method: "POST", token });
    expect(response.status).toBe(204);
    expect(response.headers.get("Set-Cookie")).toBe(`${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
    expect(await sessions()).toHaveLength(1);
    expect(await (await send("/api/v1/me", { token })).json()).toEqual({ authenticated: false });
    expect(await (await send("/api/v1/me", { token: other })).json()).toMatchObject({ authenticated: true });
    expect((await send("/auth/logout", { method: "POST" })).status).toBe(204);
  });

  it("is not a GET, and needs this site's Origin", async () => {
    const token = await signIn(1);
    const get = await send("/auth/logout", { token });
    expect(get.status).toBe(405);
    expect(get.headers.get("Allow")).toBe("POST");
    for (const origin of [null, "null", "https://evil.test", "http://armory.test", `${ORIGIN}.evil.test`]) {
      const response = await send("/auth/logout", { method: "POST", token, origin });
      expect(response.status, String(origin)).toBe(403);
      expect(await response.json()).toMatchObject({ code: "origin_mismatch" });
    }
    expect(await sessions()).toHaveLength(1);
  });
});

describe("GET /api/v1/me", () => {
  const me = async (token?: string, admins?: string) =>
    (await send("/api/v1/me", { token, bindings: { ADMIN_GITHUB_IDS: admins } })).json();
  const user = (is_admin: boolean, is_blocked: boolean) => ({
    authenticated: true,
    // email_verified is for accounts, which Armory does not have yet.
    user: { github_user_id: "7", github_login: "hubot", is_admin, is_blocked, email_verified: false },
  });

  it("knows nobody without a valid, unexpired session", async () => {
    const expired = await signIn(7, "hubot", new Date(Date.now() - 1).toISOString());
    const valid = await signIn(7, "hubot", new Date(Date.now() + 60_000).toISOString());
    const [row] = await sessions();
    for (const token of [undefined, "", "x", "x".repeat(43), expired, String(row?.token_hash)]) {
      expect(await me(token), token).toEqual({ authenticated: false });
    }
    expect(await me(valid)).toEqual(user(false, false));
    expect((await send("/api/v1/submissions/mine", { token: expired })).status).toBe(401);
  });

  it("checks admin rights and blocks again on every request", async () => {
    const token = await signIn(7, "hubot");
    expect(await me(token)).toEqual(user(false, false));
    await addAdmin(7);
    await block(7);
    expect(await me(token)).toEqual(user(true, true));
    await env.DB.exec("DELETE FROM admins");
    await env.DB.exec("DELETE FROM blocked_publishers");
    expect(await me(token)).toEqual(user(false, false));
  });

  it("takes the first admins from ADMIN_GITHUB_IDS, by exact ID", async () => {
    const token = await signIn(7, "hubot");
    for (const ids of ["7", "1, 7", " 7 ,"]) expect(await me(token, ids), ids).toEqual(user(true, false));
    for (const ids of ["", "77", "1", "hubot", "07", "7.0", "7 8"]) {
      expect(await me(token, ids), ids).toEqual(user(false, false));
    }
  });
});
