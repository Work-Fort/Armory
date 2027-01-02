// SPDX-License-Identifier: Apache-2.0
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { base64Url } from "../../src/worker/session";
import { sha256Hex } from "../../src/worker/wire";
import { addAccount, addAdmin, block, COOKIE, ISSUER, keyOf, ORIGIN, send, signIn, subjectOf } from "./client";
import {
  ACCESS_TOKEN, ALICE, callback, CLIENT_ID, CLIENT_SECRET, configuration, mockIssuer, oidcBindings as bindings, signInAs, start,
  type Answers,
} from "./issuer";

const DAY = 24 * 60 * 60 * 1000;

afterEach(() => {
  vi.restoreAllMocks();
});

const sessions = async () =>
  (await env.DB.prepare("SELECT s.*, a.subject FROM sessions AS s JOIN accounts AS a ON a.id = s.account_id").all()).results;
const accounts = async () => (await env.DB.prepare("SELECT * FROM accounts ORDER BY id").all()).results;

describe("GET /auth/login", () => {
  it("sends the browser to the issuer with state, nonce and PKCE", async () => {
    mockIssuer();
    const { location, setCookie, cookie, state } = await start();
    expect(location.origin + location.pathname).toBe(`${ISSUER}/authorize`);
    const [, verifier = "", nonce] = cookie.split(".");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    expect(Object.fromEntries(location.searchParams)).toEqual({
      tenant: "1", response_type: "code", client_id: CLIENT_ID, redirect_uri: `${ORIGIN}/auth/callback`, scope: "openid profile email",
      state, nonce, code_challenge: base64Url(new Uint8Array(digest)), code_challenge_method: "S256",
    });
    expect(setCookie).toMatch(
      /^__Host-armory_sign_in=[\w-]{43}\.[\w-]{43}\.[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/,
    );
    const next = await start();
    expect(next.state).not.toBe(state);
    expect(next.cookie.split(".")[2]).not.toBe(nonce);
  });

  it("answers 503 until the client is set up, and with an address that is not safe", async () => {
    vi.spyOn(console, "error").mockReturnValue();
    for (const path of ["/auth/login", "/auth/callback"]) {
      for (const change of [{ OIDC_CLIENT_ID: "" }, { OIDC_CLIENT_SECRET: undefined }, { OIDC_ISSUER: "" }, { OIDC_ISSUER: "http://id.test" }]) {
        const response = await send(path, { bindings: { ...bindings, ...change } });
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ code: "sign_in_unavailable" });
      }
    }
  });

  it("goes nowhere if the configuration is another issuer's or not safe", async () => {
    vi.spyOn(console, "error").mockReturnValue();
    for (const change of [
      { issuer: "https://evil.test" }, { issuer: `${ISSUER}/` }, { authorization_endpoint: "http://id.test/a" }, { token_endpoint: undefined },
      { jwks_uri: "javascript:alert(1)" },
    ]) {
      mockIssuer({ configuration: { ...configuration, ...change } });
      const response = await send("/auth/login", { bindings });
      expect(response.status, JSON.stringify(change)).toBe(502);
      expect(await response.json()).toMatchObject({ code: "issuer_error" });
    }
  });

  it("limits sign-ins when the limiter is bound", async () => {
    const limit = vi.fn(() => Promise.resolve({ success: false }));
    for (const path of ["/auth/login", "/auth/callback"]) {
      const response = await send(path, {
        bindings: { ...bindings, SIGN_IN_RATE_LIMITER: { limit } },
        headers: { "CF-Connecting-IP": "192.0.2.1" },
      });
      expect(response.status).toBe(429);
      expect(limit).toHaveBeenLastCalledWith({ key: "192.0.2.1" });
    }
  });

  it("allows only the methods that it has", async () => {
    for (const [path, method, allow] of [["/auth/login", "PUT", "GET, POST"], ["/auth/callback", "POST", "GET"]] as const) {
      const response = await send(path, { method });
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe(allow);
    }
  });
});

describe("GET /auth/callback", () => {
  it("signs in, and keeps neither a token of the issuer nor its own", async () => {
    const issuer = mockIssuer();
    const log = (["log", "error", "warn", "info"] as const).map((name) => vi.spyOn(console, name));
    const { cookie, state } = await start();
    const response = await callback(`code=c0de&state=${state}&iss=${encodeURIComponent(ISSUER)}`, cookie);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/");

    const exchange = issuer.mock.calls.find(([input]) => input === configuration.token_endpoint)?.[1];
    expect(Object.fromEntries(new URLSearchParams(exchange?.body as URLSearchParams))).toEqual({
      grant_type: "authorization_code", code: "c0de", redirect_uri: `${ORIGIN}/auth/callback`, code_verifier: cookie.split(".")[1],
    });
    expect(new Headers(exchange?.headers).get("Authorization")).toBe(`Basic ${btoa("armory+client:s3cret%3A%2F%2B%25")}`);

    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(2);
    const token = /^__Host-armory_session=([\w-]{43}); Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800$/.exec(
      cookies[0] ?? "",
    )?.[1];
    expect(cookies[1]).toBe("__Host-armory_sign_in=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");

    const rows = await sessions();
    expect(rows).toMatchObject([{ token_hash: await sha256Hex(token ?? ""), subject: ALICE.sub }]);
    const { created_at: created, expires_at: expires } = rows[0] as Record<string, string>;
    expect(Date.parse(expires ?? "") - Date.parse(created ?? "")).toBe(7 * DAY);
    expect(await accounts()).toMatchObject([{
      issuer: ISSUER, subject: ALICE.sub, handle: "alice", display_name: "Alice A.", verified_email: "alice@mail.test", github_user_id: null, github_login: null,
    }]);

    const kept = JSON.stringify([rows, await accounts(), [...response.headers], log.map(({ mock }) => mock.calls)]);
    for (const secret of [ACCESS_TOKEN, "eyJ", CLIENT_SECRET]) expect(kept).not.toContain(secret);
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(await (await send("/api/v1/me", { token })).json()).toEqual({
      authenticated: true,
      user: {
        github_user_id: "0", github_login: "", is_admin: false, is_blocked: false, email_verified: true,
        account: { key: { issuer: ISSUER, subject: ALICE.sub }, handle: "alice", display_name: "Alice A." },
      },
    });
  });

  it("puts the secret in the body for an issuer that wants it there", async () => {
    const issuer = mockIssuer({ configuration: { ...configuration, token_endpoint_auth_methods_supported: ["client_secret_post"] } });
    const { cookie, state } = await start();
    expect((await callback(`code=c&state=${state}`, cookie)).status).toBe(302);
    const exchange = issuer.mock.calls.find(([input]) => input === configuration.token_endpoint)?.[1];
    expect(Object.fromEntries(new URLSearchParams(exchange?.body as URLSearchParams))).toMatchObject({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET });
    expect(new Headers(exchange?.headers).has("Authorization")).toBe(false);
  });

  it("asks for the user if the ID token says nothing of the address, and believes only answers about them", async () => {
    const claims = { email: undefined, email_verified: undefined, name: undefined };
    for (const [userinfo, email] of [
      [{ sub: ALICE.sub, email: "a@mail.test", email_verified: true, name: "From there" }, "a@mail.test"],
      [{ sub: "other", email: "b@mail.test", email_verified: true }, null],
      [{ sub: ALICE.sub, email: "c@mail.test", email_verified: "true" }, null],
    ] as const) {
      const issuer = mockIssuer({ claims, userinfo });
      const { cookie, state } = await start();
      expect((await callback(`code=c&state=${state}`, cookie)).status).toBe(302);
      expect(await accounts()).toMatchObject([{ subject: ALICE.sub, verified_email: email }]);
      issuer.mockRestore();
    }
  });

  it("updates the names and the address at the next sign-in, and keeps no name that looks like an address", async () => {
    await signInAs();
    await signInAs({ preferred_username: "alice@mail.test", name: "Alice\u202e", email: "new@mail.test, x@evil.test" });
    expect(await accounts()).toMatchObject([{ subject: ALICE.sub, handle: null, display_name: null, verified_email: null }]);
    await signInAs({ email_verified: false });
    expect(await accounts()).toMatchObject([{ handle: "alice", verified_email: null }]);
    expect(await accounts()).toHaveLength(1);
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
    mockIssuer();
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
    mockIssuer();
    for (const path of [
      "", "submit", "//evil.com", "///evil.com", "https://evil.com", "/\\evil.com", "\\\\evil.com", "javascript:alert(1)",
      "/.//evil.com", "/x/..//evil.com", "/./\\evil.com", "/\t/evil.com", "/\n/evil.com", "/submit\r\nX-Evil: 1", "/\0", "/\u0085",
      " //evil.com", `/${"x".repeat(512)}`, `/${"é".repeat(511)}`,
    ]) {
      expect(await endsAt(encodeURIComponent(path)), JSON.stringify(path)).toBe("/");
    }
  });

  it("checks the path in the cookie again", async () => {
    mockIssuer();
    for (const kept of ["//evil.com", "%2F%2Fevil.com", "https%3A%2F%2Fevil.com", "%2F%5Cevil.com", "%2F%0A%2Fevil.com", "%", ""]) {
      const { cookie, state } = await start();
      const response = await callback(`code=c&state=${state}`, `${cookie}.${kept}`);
      expect(response.headers.get("Location"), kept).toBe("/");
    }
  });

  it("refuses a wrong, missing or reused state without asking the issuer", async () => {
    mockIssuer();
    const { cookie, state } = await start();
    const other = await start();
    const issuer = mockIssuer();
    issuer.mockClear();
    for (const [query, sent] of [
      [`code=c&state=${other.state}`, cookie],
      ["code=c", cookie],
      ["code=c&state=", "__Host-armory_sign_in=.."],
      ["code=c&state=", "__Host-armory_sign_in="],
      [`code=c&state=${state}`, undefined],
      // The name that only counts on localhost.
      [`code=c&state=${state}`, cookie.replace("__Host-", "")],
    ] as const) {
      const response = await callback(query, sent);
      expect(response.status, query).toBe(400);
      expect(await response.json()).toMatchObject({ code: "invalid_state" });
      expect(response.headers.getSetCookie()).toEqual([expect.stringMatching(/^__Host-armory_sign_in=;.*Max-Age=0$/)]);
    }
    expect(issuer).not.toHaveBeenCalled();
    expect(await sessions()).toEqual([]);
  });

  const attempt = async (query = "code=c", answers: Answers = {}) => {
    mockIssuer(answers);
    const { cookie, state } = await start();
    const response = await callback(`${query}&state=${state}`, cookie);
    return response.status === 302 ? 302 : [response.status, (await response.json<{ code: string }>()).code];
  };

  it("does not sign in when the user or the issuer refuses", async () => {
    const log = vi.spyOn(console, "error").mockReturnValue();
    expect(await attempt("error=access_denied")).toEqual([400, "sign_in_refused"]);
    expect(await attempt(`code=c&iss=${encodeURIComponent("https://evil.test")}`)).toEqual([400, "wrong_issuer"]);
    for (const answers of [
      { token: { error: "invalid_grant" } }, { token: null }, { token: { id_token: "x" } }, { token: { id_token: "a.b.c" } }, { status: 401 },
    ]) {
      expect(await attempt("code=c", answers), JSON.stringify(answers)).toEqual([502, "issuer_error"]);
    }
    expect([await sessions(), await accounts()]).toEqual([[], []]);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/mail\.test|eyJ/);
  });

  it("takes only a valid ID token: its signature, issuer, audience, times, nonce and subject", async () => {
    vi.spyOn(console, "error").mockReturnValue();
    const now = Math.floor(Date.now() / 1000);
    for (const answers of [
      { signing: { key: "stranger" } }, { signing: { header: { alg: "none" } } }, { signing: { header: { alg: "HS256" } } },
      { signing: { header: { kid: "k2" } } }, { signing: { header: { crit: ["x"] } } },
      ...[
        { iss: "https://evil.test" }, { iss: `${ISSUER}/` }, { iss: undefined }, { aud: "other" }, { aud: [CLIENT_ID, "other"] },
        { aud: [CLIENT_ID, "other"], azp: "other" }, { azp: "other" }, { aud: undefined }, { exp: now - 120 }, { exp: undefined },
        { exp: String(now + 300) }, { iat: now + 600 }, { iat: undefined }, { nbf: now + 600 }, { nonce: "x" }, { nonce: undefined },
        { sub: undefined }, { sub: "" }, { sub: 7 }, { sub: "x".repeat(256) },
      ].map((claims) => ({ claims })),
    ] as Answers[]) {
      expect(await attempt("code=c", answers), JSON.stringify(answers)).toEqual([502, "issuer_error"]);
    }
    expect([await sessions(), await accounts()]).toEqual([[], []]);
    for (const claims of [{ aud: [CLIENT_ID] }, { aud: [CLIENT_ID, "other"], azp: CLIENT_ID }, { exp: now - 30 }]) {
      expect(await attempt("code=c", { claims }), JSON.stringify(claims)).toBe(302);
    }
  });

  it("replaces the browser's old session and removes expired ones", async () => {
    mockIssuer();
    const old = await signIn(1);
    await signIn(2, "gone", "2026-01-01T00:00:00.000Z");
    await signIn(3);
    const { cookie, state } = await start();
    await callback(`code=c&state=${state}`, `${cookie}; ${COOKIE}=${old}`);
    expect((await sessions()).map((row) => row.subject).sort()).toEqual([ALICE.sub, subjectOf(3)]);
  });

  it("uses plain cookies on http://localhost only", async () => {
    mockIssuer();
    const base = "http://localhost:8787";
    const { cookie, setCookie, state } = await start(base);
    expect(setCookie).toMatch(/^armory_sign_in=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600$/);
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
    (await send("/api/v1/me", { token, bindings: { ADMIN_SUBJECTS: admins } })).json();
  const user = (is_admin: boolean, is_blocked: boolean) => ({
    authenticated: true,
    user: {
      github_user_id: "7", github_login: "hubot", account: { key: keyOf(7), handle: "hubot" }, is_admin, is_blocked, email_verified: true,
    },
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

  it("takes the first admins from ADMIN_SUBJECTS, by exact subject", async () => {
    const token = await signIn(7, "hubot");
    for (const subjects of ["subject-7", "x, subject-7", " subject-7 ,"]) expect(await me(token, subjects), subjects).toEqual(user(true, false));
    for (const subjects of ["", "subject-77", "7", "hubot", "user7@mail.test", "Subject-7", "subject-7 x", `${ISSUER}/subject-7`]) {
      expect(await me(token, subjects), subjects).toEqual(user(false, false));
    }
  });

  it("ends every session of another issuer", async () => {
    await addAccount(7, "hubot");
    const token = await signIn(7, "hubot");
    for (const issuer of ["https://other.test", "", undefined]) {
      const response = await send("/api/v1/me", { token, bindings: { OIDC_ISSUER: issuer, ADMIN_SUBJECTS: subjectOf(7) } });
      expect(await response.json(), issuer).toEqual({ authenticated: false });
    }
  });
});
