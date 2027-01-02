// SPDX-License-Identifier: Apache-2.0
import { applyD1Migrations, createExecutionContext, reset, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import { exampleManifest } from "../fixtures/example-app";
import { addAccount, block, ISSUER, ORIGIN, send, signIn, subjectOf } from "./client";
import { ALICE, callback, mockIssuer, oidcBindings, signInAs, start } from "./issuer";
import { addScan } from "./scans";

const OWNER = 583231;
const LINK = { LEGACY_GITHUB_LINKS: `7=someone-else, ${String(OWNER)}=${ALICE.sub}` };
const NOW = "2026-12-26T12:00:00Z";

afterEach(() => {
  vi.restoreAllMocks();
});

const appOf = (version = "0.1.0", name = "slate") => ({ ...exampleManifest(name), version });
const submit = (token: string, app = appOf(), bindings: Partial<Cloudflare.Env> = {}) =>
  send("/api/v1/submissions", { method: "POST", token, json: { app }, bindings });
const codeOf = async (response: Promise<Response>) => {
  const answer = await response;
  return answer.ok ? answer.status : [answer.status, (await answer.json<{ code: string }>()).code];
};
const idOf = async (response: Promise<Response>) => (await (await response).json<{ submission: { id: string } }>()).submission.id;
const row = (sql: string) => env.DB.prepare(sql).first();

/** What a visitor without any cookie gets. */
async function visit(path: string) {
  await caches.default.delete(ORIGIN + path);
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request<unknown, IncomingRequestCfProperties>(ORIGIN + path), env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
const PUBLIC = [
  "/catalog.json", "/advisories.json", "/api/v1/apps", "/api/v1/apps/slate", "/api/v1/categories", "/api/v1/workflows", "/api/v1/workflow-categories",
];

async function publish(token: string, app = appOf()) {
  const id = await idOf(submit(token, app));
  await addScan(id);
  const root = await signIn(100);
  const response = await send(`/api/v1/admin/submissions/${id}/approve`, {
    method: "POST", token: root, json: { revision: 1 }, bindings: { ADMIN_SUBJECTS: subjectOf(100) },
  });
  expect(response.status, await response.clone().text()).toBe(200);
}

describe("TestPublisherAccountBoundary", () => {
  it("refuses a user of another realm or issuer, at the sign-in and with a session", async () => {
    vi.spyOn(console, "error").mockReturnValue();
    for (const iss of ["https://id.test/realms/other", "https://evil.test/realms/armory", `${ISSUER}/`]) {
      mockIssuer({ claims: { iss } });
      const { cookie, state } = await start();
      expect(await codeOf(callback(`code=c&state=${state}`, cookie)), iss).toEqual([502, "issuer_error"]);
    }
    expect(await row("SELECT count(*) AS n FROM accounts")).toEqual({ n: 0 });

    // The same subject at another issuer is somebody else.
    const token = await signInAs();
    await env.DB.prepare("UPDATE accounts SET issuer = 'https://id.test/realms/other'").run();
    expect(await codeOf(submit(token))).toEqual([401, "unauthenticated"]);
    await signInAs();
    expect(await row("SELECT count(*) AS n FROM accounts")).toEqual({ n: 2 });
  });

  it("gives nothing to another account with the same address, handle or name", async () => {
    await publish(await signInAs());
    const thief = await signInAs({ sub: "thief" });
    expect(await env.DB.prepare("SELECT count(*) AS n, count(DISTINCT verified_email) AS addresses FROM accounts WHERE subject <> ?").bind(subjectOf(100)).first())
      .toEqual({ n: 2, addresses: 1 });
    expect(await codeOf(submit(thief, appOf("0.2.0")))).toEqual([403, "not_owner"]);
    expect(await (await send("/api/v1/submissions/mine", { token: thief })).json()).toMatchObject({ items: [] });
    // Neither admin rights nor the link of an older user follow any of them.
    for (const ADMIN_SUBJECTS of ["alice", "alice@mail.test", ALICE.sub]) {
      expect(await codeOf(send("/api/v1/admin/admins", { token: thief, bindings: { ADMIN_SUBJECTS } }))).toEqual([403, "not_admin"]);
    }
  });

  it("refuses to publish without a verified address, until the issuer says that it is verified", async () => {
    for (const claims of [{ email_verified: false }, { email_verified: "true" }, { email_verified: true, email: undefined }]) {
      const token = await signInAs(claims);
      expect(await codeOf(submit(token)), JSON.stringify(claims)).toEqual([403, "email_unverified"]);
      expect(await codeOf(send("/api/v1/icons", { method: "POST", token, body: "x" }))).toEqual([403, "email_unverified"]);
      expect(await codeOf(send("/api/v1/workflow-submissions", { method: "POST", token, json: {} }))).toEqual([403, "email_unverified"]);
      expect(await (await send("/api/v1/me", { token })).json()).toMatchObject({ authenticated: true });
    }
    const token = await signInAs();
    const id = await idOf(submit(token));
    // It can also be lost again.
    await signInAs({ email_verified: false });
    expect(await codeOf(send(`/api/v1/submissions/${id}`, { method: "PUT", token, json: { app: appOf("0.2.0") } }))).toEqual([403, "email_unverified"]);
  });

  it("denies a blocked account every write at once, also in a session from before the block", async () => {
    const token = await signIn(1);
    const id = await idOf(submit(token));
    await block(1);
    for (const [method, path] of [
      ["POST", "/api/v1/submissions"], ["PUT", `/api/v1/submissions/${id}`], ["POST", "/api/v1/icons"], ["POST", "/api/v1/workflow-submissions"],
    ] as const) {
      expect(await codeOf(send(path, { method, token, json: { app: appOf() } })), path).toEqual([403, "blocked"]);
    }
  });

  it("lets any author with a verified account publish, without a GitHub identity or anything that costs money", async () => {
    const token = await signInAs({ sub: "self-hosted-author" });
    await publish(token);
    expect(await (await visit("/api/v1/apps/slate")).json()).toMatchObject({ app: { owner_login: "", owner_handle: "alice", owner_display_name: "Alice A." } });
    expect(await row("SELECT github_user_id, github_login FROM accounts WHERE subject = 'self-hosted-author'")).toEqual({ github_user_id: null, github_login: null });
  });

  it("answers every public address without a session, and never says how to reach or find an owner", async () => {
    await publish(await signInAs());
    for (const path of PUBLIC) {
      const response = await visit(path);
      expect([response.status, response.headers.get("Access-Control-Allow-Origin")], path).toEqual([200, "*"]);
      const all = (await response.text()) + JSON.stringify([...response.headers]);
      for (const secret of ["mail.test", "email", ALICE.sub, ISSUER, "subject"]) expect(all, `${path}: ${secret}`).not.toContain(secret);
    }
  });

  it("keeps the address out of the audit log and the answers to admins", async () => {
    await publish(await signInAs());
    const root = await signIn(100);
    const lists = await Promise.all(["audit-log", "submissions?status=approved", "admins", "blocked-publishers"].map((list) =>
      send(`/api/v1/admin/${list}`, { token: root, bindings: { ADMIN_SUBJECTS: subjectOf(100) } }).then((response) => response.text())));
    expect(lists.join("")).toContain(ALICE.sub);
    expect(lists.join("")).not.toContain("mail.test");
    expect(JSON.stringify((await env.DB.prepare("SELECT * FROM audit_log").all()).results)).not.toContain("mail.test");
  });

  describe("an owner from before accounts", () => {
    /** The data of GitHub users, as the migrations before accounts stored it. */
    async function migrate() {
      await reset();
      const first = env.TEST_MIGRATIONS.findIndex(({ name }) => name.startsWith("0012"));
      await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, first));
      const manifest = JSON.stringify(appOf());
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO apps (id, owner_github_id, owner_github_login, manifest_json, category, label, tagline, description, status,
             published_revision_id, created_at, updated_at) VALUES ('slate', ?, 'old-name', ?, 'c', 'l', 't', 'd', 'published', 'rev_1', ?, ?)`,
        ).bind(OWNER, manifest, NOW, NOW),
        env.DB.prepare(
          `INSERT INTO submissions (id, app_id, submitter_github_id, submitter_github_login, status, created_at, updated_at, reviewed_by_github_id)
           VALUES ('sub_1', 'slate', ?, 'alice-gh', 'approved', '2026-12-27T12:00:00Z', ?, 9)`,
        ).bind(OWNER, NOW),
        env.DB.prepare("INSERT INTO submission_revisions (id, submission_id, revision_number, manifest_json, created_at) VALUES ('rev_1', 'sub_1', 1, ?, ?)").bind(manifest, NOW),
        env.DB.prepare("INSERT INTO blocked_publishers VALUES (8, 'mallory', 'spam', 9, ?)").bind(NOW),
        env.DB.prepare("INSERT INTO admins VALUES (?, 'alice-gh', 9, ?)").bind(OWNER, NOW),
        env.DB.prepare("INSERT INTO sessions VALUES ('hash', ?, 'alice-gh', ?, '2999-01-01T00:00:00Z')").bind(OWNER, NOW),
      ]);
      await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    }

    it("is known by the GitHub ID with the latest login, keeps everything and has no session", async () => {
      await migrate();
      expect((await env.DB.prepare("SELECT id, issuer, subject, github_user_id, github_login, verified_email FROM accounts ORDER BY id").all()).results).toEqual([
        { id: 8, issuer: null, subject: null, github_user_id: 8, github_login: "mallory", verified_email: null },
        { id: OWNER, issuer: null, subject: null, github_user_id: OWNER, github_login: "alice-gh", verified_email: null },
      ]);
      expect(await row("SELECT count(*) AS n FROM sessions")).toEqual({ n: 0 });
      expect(await row("SELECT account_id, reason FROM blocked_publishers")).toEqual({ account_id: 8, reason: "spam" });
      expect(await (await visit("/api/v1/apps/slate")).json()).toMatchObject({ app: { owner_login: "alice-gh" } });
    });

    it("gets their apps back only through the link that the operator verified", async () => {
      await migrate();
      // Having the same names or address is no proof.
      const stranger = await signInAs({ sub: "stranger", preferred_username: "alice-gh" }, LINK);
      expect(await codeOf(submit(stranger, appOf("0.2.0")))).toEqual([403, "not_owner"]);
      const unlinked = await signInAs({}, {});
      expect(await codeOf(submit(unlinked, appOf("0.2.0")))).toEqual([403, "not_owner"]);

      const owner = await signInAs({}, LINK);
      expect(await (await send("/api/v1/me", { token: owner })).json()).toMatchObject({
        user: { github_user_id: String(OWNER), github_login: "alice-gh", account: { key: { subject: ALICE.sub } }, is_admin: false },
      });
      expect(await codeOf(submit(owner, appOf("0.2.0")))).toBe(201);
      expect(await (await send("/api/v1/submissions/mine", { token: owner })).json()).toMatchObject({ total: 2 });
      expect((await (await visit("/api/v1/apps/slate")).json<{ app: object }>()).app).toMatchObject({ owner_login: "alice-gh", owner_handle: "alice" });
      // Admin rights are granted to the account itself, never taken along.
      expect(await row("SELECT count(*) AS n FROM admins")).toEqual({ n: 0 });
      expect((await env.DB.prepare("SELECT target_id, target_issuer, details_json ->> '$.linked_github_id' AS github FROM audit_log WHERE action = 'link_github'").all()).results)
        .toEqual([{ target_id: ALICE.sub, target_issuer: ISSUER, github: String(OWNER) }]);
      await signInAs({}, LINK);
      expect(await row("SELECT count(*) AS n FROM audit_log WHERE action = 'link_github'")).toEqual({ n: 1 });
    });

    it("stays blocked after the link", async () => {
      await migrate();
      const token = await signInAs({ sub: "mallory-new" }, { LEGACY_GITHUB_LINKS: "8=mallory-new" });
      expect(await codeOf(submit(token))).toEqual([403, "blocked"]);
      expect(await row("SELECT reason FROM blocked_publishers")).toEqual({ reason: "spam" });
    });

    it("is not linked by a configuration that names two subjects or two users", async () => {
      await migrate();
      const id = String(OWNER);
      for (const links of [`${id}=${ALICE.sub},${id}=other`, `${id}=${ALICE.sub},8=${ALICE.sub}`, `${ALICE.sub}=${id}`, `0${id}=${ALICE.sub}`, `=${ALICE.sub}`]) {
        await signInAs({}, { LEGACY_GITHUB_LINKS: links });
        expect(await row("SELECT github_user_id FROM accounts WHERE subject IS NOT NULL"), links).toEqual({ github_user_id: null });
      }
      expect(await row("SELECT owner_account FROM apps")).toEqual({ owner_account: OWNER });
    });

    it("gets no admin rights and can't be made an admin before they have an account", async () => {
      await migrate();
      const root = await signIn(100);
      const answer = send("/api/v1/admin/admins", {
        method: "POST", token: root, json: { github_user_id: String(OWNER), github_login: "alice-gh" }, bindings: { ADMIN_SUBJECTS: subjectOf(100) },
      });
      expect(await codeOf(answer)).toEqual([409, "account_required"]);
    });
  });

  it("keeps the results of scans to the service that makes them, whoever is signed in", async () => {
    await addAccount(1);
    const token = await signIn(1);
    const response = await send("/api/v1/security-scans", {
      method: "POST", token, json: {}, bindings: { ...oidcBindings, ADMIN_SUBJECTS: subjectOf(1), SECURITY_SCAN_INGEST_TOKENS: "machine" },
    });
    expect(response.status).toBe(401);
  });
});
