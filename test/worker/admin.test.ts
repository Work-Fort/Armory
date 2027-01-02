// SPDX-License-Identifier: Apache-2.0
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exampleManifest } from "../fixtures/example-app";
import { addAccount, addAdmin, block, ISSUER, keyOf, ORIGIN, send, signIn, subjectOf, type SendOptions } from "./client";
import { addScan } from "./scans";

const ADMIN = "/api/v1/admin";
const ROOT = 100;
const bindings = { ADMIN_SUBJECTS: subjectOf(ROOT) };
const SHA = "ab".repeat(32);

interface Submission {
  id: string;
  status: string;
  revision: number;
  review_note?: string;
}
interface Review {
  submission: Submission & { app: { id: string } };
  published_app?: { version: string; icon_url?: string };
  warnings: { code: string; message: string }[];
}
interface AuditEntry {
  action: string;
  target_type: string;
  target_id: string;
  actor_github_id: string;
  actor_github_login: string;
  details: Record<string, unknown>;
}

const USERS = { 1: "alice", 2: "bob", 3: "Carol" };
let root: string;
let outgoing: { mock: { calls: Parameters<typeof fetch>[] } };

beforeEach(async () => {
  // Nobody is looked up anywhere else. Any outgoing request fails the test.
  outgoing = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected request"));
  root = await signIn(ROOT, "root");
});
afterEach(() => {
  expect(outgoing.mock.calls).toEqual([]);
  vi.restoreAllMocks();
});

/** How audit entries and lists show a user. */
const identity = (id: number, handle: string) => ({ key: keyOf(id), handle });
const query = (id: number) => `?${new URLSearchParams(keyOf(id)).toString()}`;

const call = (token: string | undefined, method: string, path: string, json?: unknown, more: SendOptions = {}) =>
  send(path, { method, token, json, bindings, ...more });
const post = (path: string, json: unknown, token = root) => call(token, "POST", ADMIN + path, json);
const remove = (path: string, token = root) => call(token, "DELETE", ADMIN + path);
const read = async <T>(path: string, token = root) => {
  const response = await call(token, "GET", ADMIN + path);
  expect(response.status, path).toBe(200);
  return response.json<T>();
};

async function refused(response: Promise<Response>, status: number, code: string) {
  const answer = await response;
  const problem = await answer.json<{ code: string; detail: string; errors?: { location: string }[] }>();
  expect([answer.status, problem.code], JSON.stringify(problem)).toEqual([status, code]);
  return problem;
}
async function submissionOf(response: Promise<Response>, status = 200) {
  const answer = await response;
  const text = await answer.text();
  expect(answer.status, text).toBe(status);
  return (JSON.parse(text) as { submission: Submission }).submission;
}
const empty = async (response: Promise<Response>) => {
  const answer = await response;
  expect(answer.status, await answer.text()).toBe(204);
};

/** The warnings about an app that nothing was tested of. */
const UNVERIFIED = ["linux/amd64", "linux/arm64"].map((platform) => ({
  code: "verification_missing", message: `Not verified: ${platform}`,
}));

const manifest = (name = "slate", version = "0.1.0") => ({ ...exampleManifest(name), version });
const submit = (token: string, app = manifest(), more: object = {}) =>
  submissionOf(call(token, "POST", "/api/v1/submissions", { app, ...more }), 201);
const edit = (token: string, id: string, app: unknown) =>
  submissionOf(call(token, "PUT", `/api/v1/submissions/${id}`, { app }));
/** Approves what has a clean scan. */
const approve = async (id: string, revision = 1, token = root) => {
  await addScan(id);
  return post(`/submissions/${id}/approve`, { revision }, token);
};
const reject = (id: string, revision = 1) => post(`/submissions/${id}/reject`, { revision, reason: "no" });
const publish = async (token: string, app = manifest()) => {
  const { id } = await submit(token, app);
  await submissionOf(approve(id));
  return id;
};
const statusOf = (id: string) =>
  env.DB.prepare("SELECT status, review_note, reviewed_by_account AS by FROM submissions WHERE id = ?").bind(id).first();
const app = (id = "slate") => env.DB.prepare("SELECT * FROM apps WHERE id = ?").bind(id).first();
const version = () => env.DB.prepare("SELECT version FROM catalog_meta").first<number>("version");
const log = async () => (await read<{ items: AuditEntry[] }>("/audit-log")).items;

/** What the public API shows, without the edge cache. */
async function live() {
  for (const path of ["/catalog.json", "/api/v1/apps?q=example&category=&page=1&limit=24"]) {
    await caches.default.delete(ORIGIN + path);
  }
  const { default: worker } = await import("../../src/worker/index");
  const { createExecutionContext, waitOnExecutionContext } = await import("cloudflare:test");
  const get = async <T>(path: string) => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(new Request<unknown, IncomingRequestCfProperties>(ORIGIN + path), env, ctx);
    await waitOnExecutionContext(ctx);
    return response.json<T>();
  };
  const catalog = await get<{ updated_at: string; apps: { id: string; version: string }[] }>("/catalog.json");
  const found = await get<{ items: { app: { id: string } }[] }>("/api/v1/apps?q=example");
  return {
    updatedAt: catalog.updated_at,
    apps: catalog.apps.map(({ id, version }) => `${id}@${version}`),
    found: found.items.map((item) => item.app.id),
  };
}

describe("access", () => {
  const routes = [
    ["GET", "/submissions"], ["GET", "/submissions/sub_1"], ["POST", "/submissions/sub_1/approve"],
    ["POST", "/submissions/sub_1/reject"], ["POST", "/apps/slate/delist"], ["POST", "/apps/slate/transfer-owner"],
    ["GET", "/admins"], ["POST", "/admins"], ["DELETE", "/admins/1"], ["GET", "/blocked-publishers"],
    ["POST", "/blocked-publishers"], ["DELETE", "/blocked-publishers/1"], ["GET", "/audit-log"],
    // Not a route, but a later one must be covered too.
    ["GET", "/later"],
  ] as const;

  it.each(routes)("%s %s is only for admins", async (method, path) => {
    const json = method === "GET" ? undefined : {};
    await refused(call(undefined, method, ADMIN + path, json), 401, "unauthenticated");
    await refused(call(await signIn(1), method, ADMIN + path, json), 403, "not_admin");
    if (method !== "GET") {
      for (const origin of [null, "https://evil.test"]) {
        await refused(call(root, method, ADMIN + path, json, { origin }), 403, "origin_mismatch");
      }
    }
  });

  it("reads admin rights on every request", async () => {
    const token = await signIn(3);
    await addAdmin(3);
    await read("/submissions", token);
    await empty(remove("/admins/3"));
    await refused(call(token, "GET", `${ADMIN}/submissions`), 403, "not_admin");
  });

  it("answers 405 and 404 to admins", async () => {
    expect((await call(root, "PUT", `${ADMIN}/admins`)).headers.get("Allow")).toBe("GET, HEAD, POST, DELETE");
    for (const path of ["/later", "/admins/x", "/admins/0", "/apps/Bad/delist"]) {
      await refused(remove(path), 404, "not_found");
    }
  });
});

describe("the review queue", () => {
  it("lists by status, the longest waiting first", async () => {
    const [alice, bob] = [await signIn(1, "alice"), await signIn(2, "bob")];
    const first = await submit(alice, manifest("one"));
    const second = await submit(bob, manifest("two"));
    const third = await submit(bob, manifest("three"));
    await env.DB.prepare("UPDATE submissions SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").bind(second.id).run();
    await env.DB.prepare("UPDATE submissions SET created_at = '2026-01-02T00:00:00.000Z' WHERE id = ?").bind(first.id).run();
    const ids = async (query: string) => {
      const { items, total } = await read<{ items: Review[]; total: number }>(`/submissions${query}`);
      return [total, ...items.map(({ submission }) => submission.id)];
    };
    expect(await ids("")).toEqual([3, second.id, first.id, third.id]);
    expect(await ids("?status=pending&limit=1&page=2")).toEqual([3, first.id]);
    await submissionOf(approve(first.id));
    await submissionOf(reject(second.id));
    expect(await ids("?status=approved")).toEqual([1, first.id]);
    expect(await ids("?status=rejected")).toEqual([1, second.id]);
    const problem = await refused(call(root, "GET", `${ADMIN}/submissions?status=x&page=0`), 400, "invalid_query");
    expect(problem.errors?.map(({ location }) => location)).toEqual(["query.page", "query.status"]);
  });

  it("shows the published app, what changed and whose image it is", async () => {
    const owner = await signIn(1, "Example-Org");
    const reviewOf = async (id: string) => (await read<{ review: Review }>(`/submissions/${id}`)).review;
    const { id } = await submit(owner);
    const fresh = await reviewOf(id);
    expect(fresh).toMatchObject({ submission: { id, revision: 1, app: manifest() }, warnings: UNVERIFIED });
    expect(fresh.published_app).toBeUndefined();
    await submissionOf(approve(id));

    await env.DB.prepare("INSERT INTO icons VALUES (?, 'png', 'image/png', x'00', 1, 1, 'x')").bind(SHA).run();
    await env.DB.prepare("INSERT INTO icon_uploads VALUES (?, 1, 'x')").bind(SHA).run();
    const next = manifest("slate", "0.2.0");
    next.container.image = next.container.image.replace("ghcr.io/example-org", "docker.io/mallory");
    next.container.env.pop();
    next.container.volumes.pop();
    const update = await submit(owner, next, { icon_sha256: SHA });
    const review = await reviewOf(update.id);
    expect(review.published_app).toEqual({ ...manifest(), tags: [] });
    expect(review.warnings.map(({ code }) => code)).toEqual([
      "registry_owner_mismatch", "image_changed", "env_changed", "volumes_changed", "icon_changed",
      "verification_missing", "verification_missing",
    ]);
    expect((await read<{ items: Review[] }>("/submissions")).items).toEqual([review]);
    await refused(call(root, "GET", `${ADMIN}/submissions/sub_x`), 404, "not_found");
  });
});

describe("approving", () => {
  it("publishes the revision, with the catalog version, search and audit entry", async () => {
    const alice = await signIn(1, "alice");
    const { id } = await submit(alice);
    expect(await live()).toMatchObject({ apps: [], found: [] });
    await addScan(id);
    const answer = await submissionOf(post(`/submissions/${id}/approve`, { revision: 1, note: "Nice" }));
    expect(answer).toMatchObject({ id, status: "approved", revision: 1, review_note: "Nice" });
    expect(await app()).toMatchObject({
      owner_account: 1, status: "published", label: "Example App",
      category: "productivity", tagline: manifest().tagline, description: manifest().description,
      published_revision_id: await env.DB.prepare("SELECT id FROM submission_revisions").first("id"),
    });
    expect(await version()).toBe(2);
    const now = await live();
    expect(now).toMatchObject({ apps: ["slate@0.1.0"], found: ["slate"] });
    expect(Math.abs(Date.now() - Date.parse(now.updatedAt))).toBeLessThan(60_000);
    expect(await log()).toEqual([
      {
        id: expect.stringMatching(/^aud_/) as string,
        created_at: now.updatedAt,
        actor_github_id: "100",
        actor_github_login: "root",
        actor_account: identity(ROOT, "root"),
        action: "approve",
        target_type: "submission",
        target_id: id,
        details: {
          revision: 1, note: "Nice", app_id: "slate", submitter_issuer: ISSUER, submitter_subject: subjectOf(1),
          submitter_handle: "alice", submitter_github_id: "1", submitter_github_login: "alice",
          rejected_submissions: [], security_scan_id: expect.stringMatching(/^scan_/) as string,
        },
      },
    ]);
  });

  it("refuses a revision that the publisher replaced, and changes nothing", async () => {
    const alice = await signIn(1);
    const { id } = await submit(alice);
    await edit(alice, id, manifest("slate", "0.2.0"));
    for (const revision of [1, 3]) await refused(approve(id, revision), 409, "stale_revision");
    await refused(reject(id, 1), 409, "stale_revision");
    expect([await app(), await version(), await log()]).toEqual([null, 1, []]);
    expect(await statusOf(id)).toMatchObject({ status: "pending" });
    await submissionOf(approve(id, 2));
    expect((await live()).apps).toEqual(["slate@0.2.0"]);
    await refused(approve(id, 2), 409, "not_pending");
    await refused(reject(id, 2), 409, "not_pending");
    await refused(approve("sub_x"), 404, "not_found");
  });

  it("happens once when two admins approve together", async () => {
    const { id } = await submit(await signIn(1));
    await addScan(id);
    const now = () => post(`/submissions/${id}/approve`, { revision: 1 });
    const answers = await Promise.all([now(), now(), reject(id)]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409, 409]);
    expect(await log()).toHaveLength(1);
  });

  it("undoes everything if one statement fails", async () => {
    const { id } = await submit(await signIn(1));
    await env.DB.exec("CREATE TRIGGER fail BEFORE UPDATE ON catalog_meta BEGIN SELECT RAISE(ABORT, 'broken'); END");
    vi.spyOn(console, "error").mockReturnValue();
    await refused(approve(id), 500, "internal_error");
    expect([await app(), await version(), await log()]).toEqual([null, 1, []]);
    expect(await statusOf(id)).toMatchObject({ status: "pending" });
  });

  it("checks again that the submitter is not blocked", async () => {
    const { id } = await submit(await signIn(1));
    await block(1);
    await refused(approve(id), 409, "blocked");
    expect([await app(), await log()]).toEqual([null, []]);
    await submissionOf(reject(id));
  });

  it("lets the first approval of a new name win and closes the others", async () => {
    const [alice, bob, carol] = [await signIn(1), await signIn(2), await signIn(3)];
    await addAdmin(3);
    const winner = await submit(alice);
    const loser = await submit(bob);
    const admins = await submit(carol, manifest("slate", "0.0.1"));
    const other = await submit(bob, manifest("other"));
    await submissionOf(approve(winner.id));
    for (const { id } of [loser, admins]) {
      expect(await statusOf(id)).toEqual({
        status: "rejected", review_note: "Another submission for this app was approved.", by: ROOT,
      });
      await refused(approve(id), 409, "not_pending");
    }
    expect(await statusOf(other.id)).toMatchObject({ status: "pending" });
    const rejected = (await log())[0]?.details.rejected_submissions as string[];
    expect(rejected.sort()).toEqual([loser.id, admins.id].sort());
    expect(await app()).toMatchObject({ owner_account: 1 });
  });

  it("checks again that the app belongs to the submitter, unless they are an admin", async () => {
    const [alice, bob, carol] = [await signIn(1), await signIn(2), await signIn(3)];
    await addAdmin(3);
    const { id } = await submit(bob);
    await publish(alice);
    // As if it had been missed when the other one was approved.
    await env.DB.prepare("UPDATE submissions SET status = 'pending' WHERE id = ?").bind(id).run();
    await refused(approve(id), 409, "not_owner");
    await submissionOf(reject(id));

    const update = await submit(carol, manifest("slate", "0.2.0"));
    await env.DB.exec("DELETE FROM admins");
    await refused(approve(update.id), 409, "not_owner");
    await addAdmin(3);
    const before = await app();
    await submissionOf(approve(update.id));
    // An admin's update never takes the app from its owner.
    expect(await app()).toMatchObject({
      owner_account: 1, created_at: before?.created_at,
    });
    expect((await live()).apps).toEqual(["slate@0.2.0"]);
    expect((await live()).found).toEqual(["slate"]);

    const byRoot = await submit(root, manifest("slate", "0.3.0"));
    await submissionOf(approve(byRoot.id));
    expect(await app()).toMatchObject({ owner_account: 1 });
  });

  it("names every invalid value", async () => {
    const { id } = await submit(await signIn(1));
    const invalid = async (path: string, json: unknown) =>
      (await refused(post(`/submissions/${id}/${path}`, json), 422, "invalid_request")).errors?.map(
        ({ location }) => location,
      );
    expect(await invalid("approve", { revision: "1", note: "", x: 1 })).toEqual(["body", "body.revision", "body.note"]);
    expect(await invalid("approve", {})).toEqual(["body.revision"]);
    expect(await invalid("reject", { revision: 0 })).toEqual(["body.revision", "body.reason"]);
    expect(await invalid("reject", { revision: 1, reason: "  " })).toEqual(["body.reason"]);
    expect(await invalid("reject", [])).toBeUndefined();
    await refused(call(root, "POST", `${ADMIN}/submissions/${id}/approve`, undefined, { body: "{" }), 400, "invalid_json");
    expect(await statusOf(id)).toMatchObject({ status: "pending" });
  });
});

describe("rejecting", () => {
  it("tells the publisher why and leaves the catalog alone", async () => {
    const alice = await signIn(1, "alice");
    const { id } = await submit(alice);
    const answer = await submissionOf(post(`/submissions/${id}/reject`, { revision: 1, reason: "Broken image" }));
    expect(answer).toMatchObject({ status: "rejected", review_note: "Broken image" });
    expect(await submissionOf(call(alice, "GET", `/api/v1/submissions/${id}`))).toEqual(answer);
    expect([await app(), await version()]).toEqual([null, 1]);
    expect(await log()).toMatchObject([
      { action: "reject", target_id: id, details: { revision: 1, reason: "Broken image", app_id: "slate" } },
    ]);
  });
});

describe("delisting", () => {
  it("hides the app, keeps the name with its owner and warns when it comes back", async () => {
    const [alice, bob] = [await signIn(1, "example-org"), await signIn(2)];
    await publish(alice);
    expect((await live()).found).toEqual(["slate"]);
    await empty(post("/apps/slate/delist", { reason: "Mines coins" }));
    expect(await live()).toMatchObject({ apps: [], found: [] });
    expect(await env.DB.prepare("SELECT count(*) AS n FROM apps_fts").first("n")).toBe(0);
    expect(await app()).toMatchObject({ status: "delisted", owner_account: 1, delist_reason: "Mines coins" });
    expect(await version()).toBe(3);
    expect((await log())[0]).toMatchObject({
      action: "delist", target_type: "app", target_id: "slate", details: { reason: "Mines coins" },
    });
    await refused(post("/apps/slate/delist", { reason: "again" }), 409, "not_published");
    await refused(post("/apps/unknown/delist", { reason: "x" }), 404, "not_found");
    await refused(post("/apps/slate/delist", {}), 422, "invalid_request");
    expect([await version(), (await log()).length]).toEqual([3, 2]);

    await refused(call(bob, "POST", "/api/v1/submissions", { app: manifest() }), 403, "not_owner");
    const { id } = await submit(alice, manifest("slate", "0.2.0"));
    const { review } = await read<{ review: Review }>(`/submissions/${id}`);
    expect(review.warnings).toEqual([
      { code: "previously_delisted", message: "This app was delisted: Mines coins" },
      ...UNVERIFIED,
    ]);
    expect(review.published_app).toBeUndefined();
    await submissionOf(approve(id));
    expect(await app()).toMatchObject({ status: "published", delist_reason: null });
    expect(await live()).toMatchObject({ apps: ["slate@0.2.0"], found: ["slate"] });
  });
});

describe("delisting an app with pending submissions", () => {
  it("rejects them, so none can be approved without the warning", async () => {
    const [alice, carol] = [await signIn(1), await signIn(3)];
    await publish(alice);
    const update = await submit(alice, manifest("slate", "0.2.0"));
    const other = await submit(alice, manifest("other"));
    // As if it had been sent together with the first one.
    const { id } = await submit(carol, manifest("third"));
    await env.DB.prepare("UPDATE submissions SET app_id = 'slate' WHERE id = ?").bind(id).run();

    await empty(post("/apps/slate/delist", { reason: "Mines coins" }));
    for (const rejected of [update.id, id]) {
      expect(await statusOf(rejected)).toEqual({ status: "rejected", review_note: "The app was delisted.", by: ROOT });
      await refused(approve(rejected), 409, "not_pending");
    }
    expect(await statusOf(other.id)).toMatchObject({ status: "pending" });
    expect(await app()).toMatchObject({ status: "delisted" });
    const rejected = (await log())[0]?.details.rejected_submissions as string[];
    expect(rejected.sort()).toEqual([update.id, id].sort());
  });
});

describe("transferring an app", () => {
  const transfer = (json: object, id = "slate") => post(`/apps/${id}/transfer-owner`, json);
  const BOB = { github_user_id: "2", github_login: "BOB" };

  it("changes the owner and rejects the old one's pending submissions", async () => {
    const [alice, bob] = [await signIn(1, "alice"), await signIn(2, "bob")];
    await publish(alice);
    const { id } = await submit(alice, manifest("slate", "0.2.0"));
    const other = await submit(alice, manifest("other"));
    await empty(transfer(BOB));
    expect(await app()).toMatchObject({ owner_account: 2 });
    expect(await statusOf(id)).toEqual({
      status: "rejected", review_note: "The app was transferred to another owner.", by: ROOT,
    });
    expect(await statusOf(other.id)).toMatchObject({ status: "pending" });
    expect((await log())[0]).toMatchObject({
      action: "transfer_owner", target_type: "app", target_id: "slate",
      details: {
        from_issuer: ISSUER, from_subject: subjectOf(1), from_handle: "alice", from_github_id: "1", from_github_login: "alice",
        to_issuer: ISSUER, to_subject: subjectOf(2), to_handle: "bob", to_github_id: "2", to_github_login: "bob",
        rejected_submissions: [id],
      },
    });
    await refused(call(alice, "POST", "/api/v1/submissions", { app: manifest() }), 403, "not_owner");
    await publish(bob, manifest("slate", "0.3.0"));
    expect(await app()).toMatchObject({ owner_account: 2 });
  });

  it("refuses the wrong user, a blocked one, the owner and an unknown app", async () => {
    await publish(await signIn(1, "alice"));
    await addAccount(2, "bob");
    await refused(transfer({ github_user_id: 2, github_login: "alice" }), 409, "login_mismatch");
    await refused(transfer({ github_user_id: 1, github_login: "alice" }), 409, "already_owner");
    await refused(transfer(BOB, "unknown"), 404, "not_found");
    await refused(transfer({ account: keyOf(1) }), 409, "already_owner");
    await refused(transfer({ github_user_id: 5, github_login: "example-org" }), 422, "invalid_request");
    // Not in Proto.
    await refused(transfer({ ...BOB, reason: "Sold" }), 422, "invalid_request");
    await block(2);
    await refused(transfer(BOB), 409, "blocked");
    expect(await app()).toMatchObject({ owner_account: 1 });
    expect(await log()).toHaveLength(1);
  });
});

describe("how a request names a user", () => {
  const targets = ["/admins", "/blocked-publishers"] as const;
  const body = (user: object, path: string) => ({ ...user, ...(path === "/admins" ? {} : { reason: "spam" }) });
  const locations = async (path: string, user: object) =>
    (await refused(post(path, body(user, path)), 422, "invalid_request")).errors?.map(({ location }) => location);
  beforeEach(async () => {
    for (const [id, login] of Object.entries(USERS)) await addAccount(Number(id), login);
  });

  it.each(targets)("applies to POST %s", async (path) => {
    const github = (id: unknown, login: unknown) => ({ github_user_id: id, github_login: login });
    await refused(post(path, body(github(2, "alice"), path)), 409, "login_mismatch");
    expect(await locations(path, github(404, "alice"))).toEqual(["body.github_user_id"]);
    expect(await locations(path, github(1.5, ""))).toEqual(["body.github_user_id", "body.github_login"]);
    for (const id of [0, -1, "1/../2", "01", null]) await locations(path, github(id, "a"));
    expect(await locations(path, {})).toEqual(["body.github_user_id", "body.github_login"]);

    const account = keyOf(1);
    expect(await locations(path, { account, ...github(1, "alice") })).toEqual(["body.account"]);
    expect(await locations(path, { account, github_login: "alice" })).toEqual(["body.account"]);
    for (const wrong of ["x", null, [], { ...account, handle: "alice" }]) {
      expect(await locations(path, { account: wrong }), JSON.stringify(wrong)).toEqual(["body.account"]);
    }
    for (const issuer of [undefined, "", "https://evil.test", `${ISSUER}/`]) {
      expect(await locations(path, { account: { ...account, issuer } }), issuer).toEqual(["body.account.issuer"]);
    }
    for (const subject of [undefined, "", " ", 1, "x".repeat(256), "a\nb"]) {
      expect(await locations(path, { account: { ...account, subject } })).toEqual(["body.account.subject"]);
    }
    expect(await log()).toEqual([]);
  });

  it.each(targets)("takes an account that never signed in at POST %s, and removes it by its key", async (path) => {
    const stranger = { issuer: ISSUER, subject: "never seen/é" };
    await empty(post(path, body({ account: stranger }, path)));
    expect((await log())[0]).toMatchObject({ target_type: "user", target_id: stranger.subject, target_account: stranger });
    expect((await read<{ items: object[] }>(path)).items).toContainEqual(expect.objectContaining({ account: { key: stranger } }));
    const named = `?${new URLSearchParams(stranger).toString()}`;
    await empty(remove(path + named));
    await refused(remove(path + named), 404, "not_found");
    for (const wrong of ["", `?subject=x`, `?issuer=https://evil.test&subject=x`, `?issuer=${encodeURIComponent(ISSUER)}`]) {
      await refused(remove(path + wrong), 422, "invalid_request");
    }
  });
});

describe("admins", () => {
  const CAROL = { github_user_id: "3", github_login: "carol" };
  beforeEach(async () => {
    for (const [id, login] of Object.entries(USERS)) await addAccount(Number(id), login);
  });

  it("adds and removes them with audit entries", async () => {
    await empty(post("/admins", CAROL));
    const carol = await signIn(3, "Carol");
    expect(await read("/admins", carol)).toEqual({
      items: [
        { github_user_id: "100", github_login: "root", account: identity(ROOT, "root"), is_bootstrap: true },
        {
          github_user_id: "3", github_login: "Carol", account: identity(3, "Carol"), is_bootstrap: false,
          added_by_github_id: "100", added_by_account: identity(ROOT, "root"),
          created_at: expect.stringMatching(/Z$/) as string,
        },
      ],
      total: 2, page: 1, limit: 24,
    });
    expect(await read("/admins?limit=1&page=2")).toMatchObject({ items: [{ github_user_id: "3" }], total: 2 });
    await refused(post("/admins", CAROL), 409, "already_admin");
    await empty(remove("/admins/3"));
    await refused(remove("/admins/3"), 404, "not_found");
    expect(await log()).toMatchObject([
      { action: "remove_admin", target_type: "user", target_id: subjectOf(3), target_account: keyOf(3), details: { github_login: "Carol" } },
      { action: "add_admin", target_type: "user", target_id: subjectOf(3), target_account: keyOf(3), details: { github_login: "Carol" } },
    ]);
  });

  it("lets those from the table add and remove others from it, but not change the configured ones", async () => {
    await empty(post("/admins", CAROL));
    const carol = await signIn(3, "Carol");
    const bob = await signIn(2, "bob");
    await refused(call(bob, "GET", `${ADMIN}/admins`), 403, "not_admin");
    await empty(post("/admins", { github_user_id: "2", github_login: "bob" }, carol));
    expect(await read("/admins", bob)).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ github_user_id: "2", added_by_github_id: "3" })]) as unknown, total: 3,
    });
    // Also the admin who added them.
    await empty(remove("/admins/3", bob));
    await refused(call(carol, "GET", `${ADMIN}/admins`), 403, "not_admin");

    const configured = { github_user_id: ROOT, github_login: "root" };
    await refused(remove(`/admins/${String(ROOT)}`, bob), 409, "bootstrap_admin");
    await refused(post("/admins", configured, bob), 409, "bootstrap_admin");
    await refused(post("/blocked-publishers", { ...configured, reason: "x" }, bob), 409, "bootstrap_admin");
    expect(await read("/admins")).toMatchObject({ items: [{ github_user_id: "100" }, { github_user_id: "2" }], total: 2 });
    expect(await log()).toMatchObject([
      { action: "remove_admin", actor_github_id: "2", target_id: subjectOf(3), details: { github_login: "Carol" } },
      { action: "add_admin", actor_github_id: "3", target_id: subjectOf(2), details: { github_login: "bob" } },
      { action: "add_admin", actor_github_id: "100", target_id: subjectOf(3), details: { github_login: "Carol" } },
    ]);
  });

  it("can't change those from the configuration, or add a blocked user", async () => {
    await refused(remove(`/admins/${String(ROOT)}`), 409, "bootstrap_admin");
    await refused(post("/admins", { github_user_id: ROOT, github_login: "root" }), 409, "bootstrap_admin");
    await block(3);
    await refused(post("/admins", CAROL), 409, "blocked");
    expect(await log()).toEqual([]);
  });
});

describe("blocked publishers", () => {
  it("stops the next submission, edit and upload until it is lifted", async () => {
    const alice = await signIn(1, "alice");
    const { id } = await submit(alice);
    const block = { github_user_id: "1", github_login: "alice", reason: "Spam" };
    await empty(post("/blocked-publishers", block));
    for (const [method, path] of [
      ["POST", "/api/v1/submissions"], ["PUT", `/api/v1/submissions/${id}`], ["POST", "/api/v1/icons"],
    ] as const) {
      await refused(call(alice, method, path, { app: manifest() }), 403, "blocked");
    }
    await refused(post("/blocked-publishers", block), 409, "already_blocked");
    expect(await read("/blocked-publishers")).toEqual({
      items: [
        {
          github_user_id: "1", github_login: "alice", account: identity(1, "alice"), reason: "Spam",
          blocked_by_github_id: "100", blocked_by_account: identity(ROOT, "root"),
          created_at: expect.stringMatching(/Z$/) as string,
        },
      ],
      total: 1, page: 1, limit: 24,
    });
    await empty(remove("/blocked-publishers/1"));
    await refused(remove("/blocked-publishers/1"), 404, "not_found");
    await edit(alice, id, manifest("slate", "0.2.0"));
    expect(await log()).toMatchObject([
      { action: "unblock_publisher", target_id: subjectOf(1), details: { github_login: "alice", blocked_for: "Spam" } },
      { action: "block_publisher", target_id: subjectOf(1), details: { github_login: "alice", reason: "Spam" } },
    ]);
  });

  it("never include an admin, who could lift their own block", async () => {
    const CAROL = { github_user_id: "3", github_login: "carol" };
    await addAccount(3, "Carol");
    await addAdmin(3);
    const problem = await refused(post("/blocked-publishers", { ...CAROL, reason: "x" }), 409, "is_admin");
    expect(problem.detail).toContain("remove them as admin first");
    expect(await env.DB.prepare("SELECT count(*) AS n FROM blocked_publishers").first("n")).toBe(0);
    await refused(
      post("/blocked-publishers", { github_user_id: ROOT, github_login: "root", reason: "x" }), 409, "bootstrap_admin",
    );
    expect(await log()).toEqual([]);

    await empty(remove(`/admins${query(3)}`));
    await empty(post("/blocked-publishers", { ...CAROL, reason: "x" }));
    // And a blocked user never becomes an admin.
    await refused(post("/admins", CAROL), 409, "blocked");
  });
});

describe("GET /api/v1/admin/audit-log", () => {
  it("pages from the newest entry", async () => {
    for (const [id, login] of [[1, "alice"], [2, "bob"], [3, "carol"]] as const) {
      await addAccount(id, login);
      await empty(post("/admins", { github_user_id: id, github_login: login }));
    }
    const page = async (query: string) => {
      const { items, total } = await read<{ items: AuditEntry[]; total: number }>(`/audit-log${query}`);
      return [total, ...items.map(({ target_id }) => target_id)];
    };
    expect(await page("?limit=2")).toEqual([3, subjectOf(3), subjectOf(2)]);
    expect(await page("?limit=2&page=2")).toEqual([3, subjectOf(1)]);
    await refused(call(root, "GET", `${ADMIN}/audit-log?limit=51`), 400, "invalid_query");
  });
});
