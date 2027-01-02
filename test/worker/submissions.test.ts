// SPDX-License-Identifier: Apache-2.0
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { exampleManifest } from "../fixtures/example-app";
import { addAdmin, block, keyOf, ORIGIN, send, signIn, subjectOf, type SendOptions } from "./client";

const NOW = "2026-12-26T12:00:00.000Z";
const SHA = "ab".repeat(32);
const PATH = "/api/v1/submissions";

interface Submission {
  id: string;
  status: string;
  revision: number;
  app: { id: string; version: string; icon_url?: string };
  note?: string;
}
interface Problem {
  code: string;
  detail: string;
  errors?: { location?: string; message: string }[];
}

const manifest = (name = "slate", version = "0.1.0") => ({ ...exampleManifest(name), version });

const create = (token: string, app: unknown = manifest(), more: object = {}, options: SendOptions = {}) =>
  send(PATH, { method: "POST", token, json: { app, ...more }, ...options });
const edit = (token: string, id: string, app: unknown, more: object = {}, options: SendOptions = {}) =>
  send(`${PATH}/${id}`, { method: "PUT", token, json: { app, ...more }, ...options });
const withdraw = (token: string, id: string) => send(`${PATH}/${id}/withdraw`, { method: "POST", token });

async function submissionOf(response: Response, status = 200): Promise<Submission> {
  const text = await response.text();
  expect(response.status, text).toBe(status);
  return (JSON.parse(text) as { submission: Submission }).submission;
}
const created = async (response: Promise<Response>) => submissionOf(await response, 201);

async function refused(response: Promise<Response>, status: number, code: string): Promise<Problem> {
  const answer = await response;
  const problem = await answer.json<Problem>();
  expect([answer.status, problem.code], JSON.stringify(problem)).toEqual([status, code]);
  return problem;
}

const addApp = (id: string, owner: number, status = "published", icon: string | null = null) =>
  env.DB.prepare(
    `INSERT INTO apps (id, owner_account, owner_github_login, manifest_json, category, label, tagline,
       description, icon_sha256, icon_ext, status, published_revision_id, created_at, updated_at)
     VALUES (?, ?, 'x', '{}', 'c', 'l', 't', 'd', ?, 'png', ?, 'rev_0', ?, ?)`,
  )
    .bind(id, owner, icon, status, NOW, NOW)
    .run();
const addIcon = (uploader: number, sha256 = SHA) =>
  env.DB.batch([
    env.DB.prepare("INSERT INTO icons VALUES (?, 'png', 'image/png', x'00', 1, ?, ?)").bind(sha256, uploader, NOW),
    env.DB.prepare("INSERT INTO icon_uploads VALUES (?, ?, ?)").bind(sha256, uploader, NOW),
  ]);
const count = (table: string) => env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>("n");
const revisions = async (id: string) =>
  (
    await env.DB.prepare("SELECT * FROM submission_revisions WHERE submission_id = ? ORDER BY revision_number")
      .bind(id)
      .all<{ revision_number: number; manifest_json: string; note: string | null; icon_sha256: string | null }>()
  ).results;

describe("access", () => {
  const routes = [
    ["POST", PATH], ["PUT", `${PATH}/sub_1`], ["POST", `${PATH}/sub_1/withdraw`],
    ["GET", `${PATH}/mine`], ["GET", `${PATH}/sub_1`],
  ] as const;

  it.each(routes)("%s %s needs a session that is not blocked", async (method, path) => {
    const json = method === "GET" ? undefined : { app: manifest() };
    await refused(send(path, { method, json }), 401, "unauthenticated");
    const token = await signIn(1);
    await block(1);
    await refused(send(path, { method, token, json }), 403, "blocked");
    expect(await count("submissions")).toBe(0);
  });

  it("refuses every change without this site's Origin", async () => {
    const token = await signIn(1);
    const { id } = await created(create(token));
    for (const origin of [null, "null", "https://evil.test"]) {
      for (const [method, path] of [
        ["POST", PATH], ["PUT", `${PATH}/${id}`], ["POST", `${PATH}/${id}/withdraw`],
        // Not routes, but a later one must be covered too.
        ["DELETE", `${PATH}/${id}`], ["PATCH", "/api/v1/later"],
      ] as const) {
        await refused(
          send(path, { method, token, origin, json: { app: manifest("other") } }), 403, "origin_mismatch",
        );
      }
    }
    expect(await submissionOf(await send(`${PATH}/${id}`, { token }))).toMatchObject({ status: "pending", revision: 1 });
    expect(await count("submissions")).toBe(1);
  });

  it("answers 405 for other methods and 404 for unknown paths", async () => {
    const token = await signIn(1);
    const allowed = async (method: string, path: string) =>
      (await send(path, { method, token })).headers.get("Allow");
    expect(await allowed("GET", PATH)).toBe("POST");
    expect(await allowed("DELETE", `${PATH}/sub_1`)).toBe("GET, HEAD, PUT");
    expect(await allowed("GET", `${PATH}/sub_1/withdraw`)).toBe("POST");
    await refused(send(`${PATH}/sub_1/other`, { token }), 404, "not_found");
  });
});

describe("POST /api/v1/submissions", () => {
  it("creates a pending submission with revision 1", async () => {
    const token = await signIn(1, "octocat");
    await addIcon(1);
    const submission = await created(create(token, manifest(), { note: "First\nversion", icon_sha256: SHA }));
    expect(submission).toEqual({
      id: expect.stringMatching(/^sub_[0-9a-f-]{36}$/) as string,
      status: "pending",
      revision: 1,
      app: { ...manifest(), tags: [], icon_url: `${ORIGIN}/icons/${SHA}.png` },
      note: "First\nversion",
      icon_sha256: SHA,
      submitter_github_id: "1",
      submitter_github_login: "octocat",
      submitter_account: { key: keyOf(1), handle: "octocat" },
      created_at: expect.stringMatching(/Z$/) as string,
      updated_at: expect.stringMatching(/Z$/) as string,
      verifications: [],
    });
    expect(await revisions(submission.id)).toMatchObject([{ revision_number: 1, note: "First\nversion", icon_ext: "png" }]);
    expect(await count("apps")).toBe(0);
  });

  it("names every invalid value", async () => {
    const token = await signIn(1);
    const app = { ...manifest(), container: { ...manifest().container, image: "ghcr.io/x/y:1.0" } };
    const problem = await refused(
      create(token, app, { note: "\u202e", icon_sha256: "x", expected_revision: 1 }), 422, "invalid_manifest",
    );
    expect(problem.errors?.map(({ location }) => location)).toEqual([
      "body", "body.app.container.image", "body.note", "body.icon_sha256",
    ]);
    await refused(create(token, manifest(), { note: "x".repeat(1001) }), 422, "invalid_submission");
    await refused(create(token, manifest(), { icon_sha256: null }), 422, "invalid_submission");
    await refused(create(token, null, {}, { json: {} }), 422, "invalid_manifest");
    for (const json of [[], null, "x"]) {
      await refused(create(token, null, {}, { json }), 422, "invalid_submission");
    }
    for (const body of ["", "{", new Uint8Array([0x22, 0xff, 0x22])]) {
      await refused(send(PATH, { method: "POST", token, body }), 400, "invalid_json");
    }
    expect(await count("submissions")).toBe(0);
    expect(await count("submission_revisions")).toBe(0);
  });

  it("caps the body at 64 KiB, with or without a Content-Length", async () => {
    const token = await signIn(1);
    const text = JSON.stringify({ app: manifest() });
    const full = text + " ".repeat(64 * 1024 - new TextEncoder().encode(text).length);
    const stream = (body: string) => new Response(body).body ?? undefined;
    await refused(send(PATH, { method: "POST", token, body: `${full} ` }), 413, "body_too_large");
    await refused(send(PATH, { method: "POST", token, body: stream(`${full} `) }), 413, "body_too_large");
    await created(send(PATH, { method: "POST", token, body: stream(full) }));
  });

  it("keeps reserved names for admins", async () => {
    const token = await signIn(1);
    const problem = await refused(create(token, manifest("scope")), 422, "invalid_manifest");
    expect(problem.errors?.[0]?.location).toBe("body.app.name");
    await created(create(token, manifest("scope"), {}, { bindings: { ADMIN_SUBJECTS: subjectOf(1) } }));
  });

  it("accepts only icons of the publisher or of the app", async () => {
    const [owner, other, admin] = [await signIn(1), await signIn(2), await signIn(3)];
    await addAdmin(3);
    await addIcon(9);
    await addApp("slate", 1, "published", SHA);
    await refused(create(other, manifest("other"), { icon_sha256: SHA }), 422, "invalid_submission");
    await refused(create(owner, manifest("other"), { icon_sha256: SHA }), 422, "invalid_submission");
    await refused(create(owner, manifest(), { icon_sha256: "cd".repeat(32) }), 422, "invalid_submission");
    const { id } = await created(create(owner, manifest(), { icon_sha256: SHA }));
    await withdraw(owner, id);
    await created(create(admin, manifest(), { icon_sha256: SHA }));
  });

  it.each(["published", "delisted"])("keeps the name of a %s app for its owner and admins", async (status) => {
    const [owner, other, admin] = [await signIn(1), await signIn(2), await signIn(3)];
    await addAdmin(3);
    await addApp("slate", 1, status);
    await refused(create(other), 403, "not_owner");
    const { id } = await created(create(owner, manifest("slate", "0.2.0")));
    await refused(create(admin), 409, "pending_exists");
    await withdraw(owner, id);
    await created(create(admin));
    await refused(create(owner), 409, "pending_exists");
    // The published version stays as it was.
    expect(await env.DB.prepare("SELECT manifest_json, status FROM apps").first()).toEqual({ manifest_json: "{}", status });
  });

  it("doesn't let the pending submission of a blocked admin hold up the owner", async () => {
    const [owner, admin] = [await signIn(1), await signIn(3)];
    await addAdmin(3);
    await addApp("slate", 1);
    await created(create(admin));
    await refused(create(owner), 409, "pending_exists");
    await block(3);
    await created(create(owner));
  });

  it("allows one pending submission per publisher for a new name", async () => {
    const [first, second] = [await signIn(1), await signIn(2)];
    const { id } = await created(create(first));
    const problem = await refused(create(first), 409, "pending_exists");
    expect(problem.detail).toContain(id);
    const loser = await created(create(second));

    // The first one is approved. The other's old submission can't block the owner.
    await env.DB.exec("UPDATE submissions SET status = 'approved' WHERE submitter_account = 1");
    await addApp("slate", 1);
    await refused(edit(second, loser.id, manifest()), 403, "not_owner");
    await created(create(first, manifest("slate", "0.2.0")));
    expect((await submissionOf(await withdraw(second, loser.id))).status).toBe("withdrawn");
  });

  it("allows 5 pending submissions, also when they arrive together", async () => {
    const token = await signIn(1);
    const answers = await Promise.all(Array.from({ length: 9 }, (_, i) => create(token, manifest(`app-${String(i)}`))));
    expect(answers.map(({ status }) => status).sort()).toEqual([201, 201, 201, 201, 201, 429, 429, 429, 429]);
    await refused(create(token, manifest("more")), 429, "too_many_pending");
    expect(await count("submissions")).toBe(5);
    expect(await count("submission_revisions")).toBe(5);
    await created(create(await signIn(2), manifest("more")));
  });

  it("allows 10 submissions in 24 hours, whatever became of them", async () => {
    const token = await signIn(1);
    for (let i = 0; i < 8; i++) {
      const { id } = await created(create(token, manifest(`app-${String(i)}`)));
      await withdraw(token, id);
    }
    const answers = await Promise.all(Array.from({ length: 5 }, (_, i) => create(token, manifest(`late-${String(i)}`))));
    expect(answers.map(({ status }) => status).sort()).toEqual([201, 201, 429, 429, 429]);
    await refused(create(token, manifest("more")), 429, "daily_limit");
    expect(await count("submission_revisions")).toBe(10);

    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const day = 24 * 60 * 60 * 1000;
    const age = (time: string) => env.DB.prepare("UPDATE submissions SET created_at = ? WHERE app_id = 'app-0'").bind(time).run();
    await age(ago(day - 60_000));
    await refused(create(token, manifest("more")), 429, "daily_limit");
    await age(ago(day + 1000));
    await created(create(token, manifest("more")));
  });
});

describe("PUT /api/v1/submissions/:id", () => {
  it("adds a revision and keeps the earlier ones", async () => {
    const token = await signIn(1);
    await addIcon(1);
    const { id } = await created(create(token, manifest(), { note: "one", icon_sha256: SHA }));
    const [first] = await revisions(id);
    const edited = await submissionOf(await edit(token, id, manifest("slate", "0.2.0"), { expected_revision: 1 }));
    expect(edited).toMatchObject({ id, status: "pending", revision: 2, app: { version: "0.2.0" } });
    // Nothing is carried over from the revision before.
    expect(edited.note).toBeUndefined();
    expect(edited.app.icon_url).toBeUndefined();
    expect((await submissionOf(await edit(token, id, manifest("slate", "0.3.0")))).revision).toBe(3);
    const rows = await revisions(id);
    expect(rows.map(({ revision_number }) => revision_number)).toEqual([1, 2, 3]);
    expect(rows[0]).toEqual(first);
  });

  it("numbers simultaneous edits, and lets one win for the same expected revision", async () => {
    const token = await signIn(1);
    const { id } = await created(create(token));
    const plain = await Promise.all([1, 2, 3].map(() => edit(token, id, manifest())));
    expect(plain.map(({ status }) => status)).toEqual([200, 200, 200]);
    const based = await Promise.all([1, 2, 3].map(() => edit(token, id, manifest(), { expected_revision: 4 })));
    expect(based.map(({ status }) => status).sort()).toEqual([200, 409, 409]);
    await refused(edit(token, id, manifest(), { expected_revision: 4 }), 409, "stale_revision");
    expect((await revisions(id)).map(({ revision_number }) => revision_number)).toEqual([1, 2, 3, 4, 5]);
  });

  it("allows 20 revisions, also when the edits arrive together", async () => {
    const token = await signIn(1);
    const { id } = await created(create(token));
    for (let revision = 2; revision <= 18; revision++) {
      expect((await submissionOf(await edit(token, id, manifest()))).revision).toBe(revision);
    }
    const answers = await Promise.all([1, 2, 3, 4].map(() => edit(token, id, manifest())));
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 200, 429, 429]);
    await refused(edit(token, id, manifest("slate", "0.2.0")), 429, "too_many_revisions");
    await refused(edit(token, id, manifest(), { expected_revision: 20 }), 429, "too_many_revisions");
    expect((await revisions(id)).map(({ revision_number }) => revision_number)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
    expect(await submissionOf(await send(`${PATH}/${id}`, { token }))).toMatchObject({
      status: "pending", revision: 20, app: { version: "0.1.0" },
    });
    // The cap is per submission, and one that reached it can still be withdrawn.
    expect((await submissionOf(await withdraw(token, id))).status).toBe("withdrawn");
    const next = await created(create(token));
    expect((await submissionOf(await edit(token, next.id, manifest()))).revision).toBe(2);
  });

  it("refuses others, other apps, invalid bodies and finished submissions", async () => {
    const [token, other, admin] = [await signIn(1), await signIn(2), await signIn(3)];
    await addAdmin(3);
    const { id } = await created(create(token));
    await refused(edit(other, id, manifest()), 404, "not_found");
    await refused(edit(admin, id, manifest()), 404, "not_found");
    const problem = await refused(edit(token, id, manifest("other")), 422, "invalid_submission");
    expect(problem.errors?.[0]?.location).toBe("body.app.name");
    await refused(edit(token, id, {}), 422, "invalid_manifest");
    for (const expected_revision of [0, -1, 1.5, "1", null]) {
      await refused(edit(token, id, manifest(), { expected_revision }), 422, "invalid_submission");
    }
    for (const status of ["approved", "rejected", "withdrawn"]) {
      await env.DB.prepare("UPDATE submissions SET status = ?").bind(status).run();
      await refused(edit(token, id, manifest()), 409, "not_pending");
    }
    expect(await revisions(id)).toHaveLength(1);
  });
});

describe("POST /api/v1/submissions/:id/withdraw", () => {
  it("withdraws the caller's own pending submission once", async () => {
    const [token, other] = [await signIn(1), await signIn(2)];
    const { id } = await created(create(token));
    await refused(withdraw(other, id), 404, "not_found");
    expect(await submissionOf(await withdraw(token, id))).toMatchObject({ id, status: "withdrawn", revision: 1 });
    await refused(withdraw(token, id), 409, "not_pending");
    await refused(withdraw(token, "sub_unknown"), 404, "not_found");
    await created(create(token));
  });
});

describe("reading submissions", () => {
  it("lists only the caller's, newest first, with the latest revision and review note", async () => {
    const [token, other] = [await signIn(1), await signIn(2)];
    const mine = async (query = "") => (await send(`${PATH}/mine${query}`, { token })).json();
    expect(await mine()).toEqual({ items: [], total: 0, page: 1, limit: 24 });

    const old = await created(create(token, manifest("old")));
    const recent = await created(create(token, manifest("recent")));
    const theirs = await created(create(other, manifest("theirs")));
    await edit(token, old.id, manifest("old", "0.2.0"));
    await env.DB.prepare("UPDATE submissions SET created_at = ?, status = 'rejected', review_note = 'No' WHERE id = ?")
      .bind(NOW, old.id)
      .run();
    expect(await mine()).toMatchObject({
      total: 2,
      items: [
        { id: recent.id, status: "pending", revision: 1 },
        { id: old.id, status: "rejected", revision: 2, review_note: "No", app: { version: "0.2.0" } },
      ],
    });
    expect(await mine("?limit=1&page=2")).toMatchObject({ total: 2, page: 2, limit: 1, items: [{ id: old.id }] });
    await refused(send(`${PATH}/mine?limit=51`, { token }), 400, "invalid_query");
    expect((await submissionOf(await send(`${PATH}/${old.id}`, { token }))).app.version).toBe("0.2.0");
    await refused(send(`${PATH}/${theirs.id}`, { token }), 404, "not_found");
  });
});
