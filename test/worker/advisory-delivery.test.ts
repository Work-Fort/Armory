// SPDX-License-Identifier: Apache-2.0
import { createScheduledController } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deliverAdvisories } from "../../src/worker/advisory-mail";
import worker from "../../src/worker/index";
import { addAccount, addressOf, block, keyOf, send, signIn } from "./client";
import { APP, critical, release, rescan, type PublishedRelease } from "./releases";
import { finding } from "./scans";
import { post, publisher, read, refused } from "./workflows";

const SERVICE = "https://mail.test/send";
const TOKEN = "mail-token-that-nobody-may-see";
const mailing: Partial<Cloudflare.Env> = {
  EMAIL_CONFIG_JSON: JSON.stringify({ kind: "http", url: SERVICE, token: TOKEN, from: "WorkFort Apps <apps@mail.test>" }),
};
const PUBLISHER = addressOf(1);
const WATCHLIST = "/api/v1/watchlist";
const ENTRY = { entry_kind: "CATALOG_ENTRY_KIND_CONTAINER_APP", entry_id: APP };

interface Sent { from: string; to: string[]; subject: string; text: string; key: string | null }
let sent: Sent[];
let status: number;
let logged: () => string;

beforeEach(() => {
  [sent, status] = [[], 200];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const request = input as Request;
    if (request.url !== SERVICE || request.headers.get("Authorization") !== `Bearer ${TOKEN}`) throw new Error("unexpected request");
    sent.push({ ...(await request.json<Omit<Sent, "key">>()), key: request.headers.get("Idempotency-Key") });
    return new Response(null, { status });
  });
  const spies = (["log", "info", "warn", "error"] as const).map((name) => vi.spyOn(console, name).mockReturnValue());
  logged = () => JSON.stringify(spies.map(({ mock }) => mock.calls.map((call) => call.map(String))));
});
afterEach(() => {
  expect(logged()).not.toMatch(/@mail\.test|that-nobody-may-see/);
  vi.restoreAllMocks();
});

const recipients = () => sent.flatMap(({ to }) => to).sort();
const watch = async (token: string, entry: object = ENTRY) => { expect((await send(WATCHLIST, { method: "POST", token, json: entry })).status).toBe(204); };
const unwatch = (token: string, entry: Record<string, string> = ENTRY) =>
  send(`${WATCHLIST}?${new URLSearchParams(entry).toString()}`, { method: "DELETE", token });
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);
const deliver = (now?: Date) => deliverAdvisories({ ...env, ...mailing }, 100, now);
const states = async () =>
  (await env.DB.prepare("SELECT recipient_sub AS sub, reason, status FROM advisory_deliveries ORDER BY recipient_sub").all()).results;
const isPublic = async () => (await Promise.all(["/catalog.json", "/advisories.json", `/api/v1/apps/${APP}`].map((path) => read(path).then((r) => r.text())))).join("");

describe("TestAdvisoryDelivery", () => {
  let first: PublishedRelease;
  beforeEach(async () => {
    first = await release("1.0.0", "1");
  });

  it("sends to the verified publisher and the verified watchers, and to nobody else", async () => {
    await watch(await signIn(2, "bob"));
    await watch(await signIn(3, "unverified", undefined, null));
    await signIn(4, "did-not-opt-in");
    const changedMind = await signIn(5, "opted-out");
    await watch(changedMind);
    expect((await unwatch(changedMind)).status).toBe(204);
    await watch(await signIn(6, "other-kind").then(async (token) => (await release("1.0.0", "3", 60, { name: "other", token: await signIn(7) }), token)), { ...ENTRY, entry_id: "other" });

    await rescan(first, 30, [critical()], mailing);
    expect(recipients()).toEqual([PUBLISHER, addressOf(2)]);
    expect(sent.every(({ to }) => to.length === 1)).toBe(true);
    for (const { from, subject, text } of sent) {
      expect(from).toBe("WorkFort Apps <apps@mail.test>");
      expect(subject).toBe("Security problem in Example App 1.0.0");
      expect(text).toContain("openssl lets a remote caller run code. Update it.");
      expect(text).toContain("CVE-2027-0001");
      // Nothing that only the scanner knows, and nobody else's name or address.
      expect(text).not.toMatch(/sha256:|evidence|run_|@|alice|bob|subject-/);
    }
    expect(await states()).toEqual([
      { sub: "subject-1", reason: "publisher", status: "sent" }, { sub: "subject-2", reason: "watchlist", status: "sent" },
    ]);
    expect(await isPublic()).not.toMatch(/mail\.test|watch/);
  });

  it("sends each mail once, however often the scan or the cron trigger runs", async () => {
    await watch(publisher); // They publish it too, which makes no second mail.
    await watch(await signIn(2));
    await rescan(first, 30, [critical()], mailing);
    await rescan(first, 29, [critical()], mailing);
    await worker.scheduled(createScheduledController(), { ...env, ...mailing });
    await Promise.all([deliver(later(60)), deliver(later(60))]);
    expect(recipients()).toEqual([PUBLISHER, addressOf(2)]);

    // Gone and back again is no news about the same release.
    await rescan(first, 20, [], mailing);
    await rescan(first, 15, [critical()], mailing);
    expect(sent).toHaveLength(2);
    // Another problem is, and so is another release.
    await rescan(first, 10, [critical(), critical("CVE-2027-0002")], mailing);
    expect(sent).toHaveLength(4);
    const second = await release("1.1.0", "2", 9);
    await rescan(second, 5, [critical()], mailing);
    expect(sent.slice(4).map(({ subject }) => subject)).toEqual(Array(2).fill("Security problem in Example App 1.1.0"));
    expect(new Set(sent.map(({ key }) => key)).size).toBe(6);
  });

  it("is one mail for each advisory, release and recipient in D1 too", async () => {
    await rescan(first, 30, [critical()]);
    const copy = `INSERT INTO advisory_deliveries SELECT advisory_id, entry_digest, recipient_iss, recipient_sub, 'x', kind, entry_id,
      release_version, reason, status, attempts, claimed_at, created_at, finished_at FROM advisory_deliveries`;
    await expect(env.DB.prepare(copy).run()).rejects.toThrow(/UNIQUE/);
  });

  it("checks again right before it sends: opted out, no longer verified, or no longer the owner", async () => {
    const [bob] = [await signIn(2), await signIn(3)];
    await watch(bob);
    await watch(await signIn(3));
    // No mail service yet, so they wait.
    await rescan(first, 30, [critical()]);
    expect((await states()).map(({ status: state }) => state)).toEqual(["pending", "pending", "pending"]);
    await unwatch(bob);
    await addAccount(3, undefined, null);
    await addAccount(4);
    expect((await post(`apps/${APP}/transfer-owner`, { account: keyOf(4) })).status).toBe(204);
    await deliver();
    expect(sent).toEqual([]);
    expect((await states()).map(({ status: state }) => state)).toEqual(["skipped", "skipped", "skipped"]);
  });

  it("sends nothing any more once an admin accepted the problem", async () => {
    await rescan(first, 30, [critical()]);
    expect((await post(`submissions/${first.id}/approve`, { revision: 1, security_waiver_reason: "Not used." })).status).toBe(200);
    await deliver();
    expect(sent).toEqual([]);
  });

  it("tries again after a failure with the same key, and gives up when it is refused", async () => {
    await watch(await signIn(2));
    status = 503;
    await rescan(first, 30, [critical()], mailing);
    expect(sent).toHaveLength(2);
    status = 200;
    await deliver(); // Too early: another Worker could still be sending them.
    expect(sent).toHaveLength(2);
    await deliver(later(11));
    expect(sent).toHaveLength(4);
    expect(new Set(sent.map(({ key }) => key)).size).toBe(2);
    expect((await states()).map(({ status: state }) => state)).toEqual(["sent", "sent"]);

    status = 422;
    await rescan(first, 10, [critical(), critical("CVE-2027-0002")], mailing);
    await deliver(later(60));
    expect(sent).toHaveLength(6);
  });

  it("sends nothing for what is not critical or was never published", async () => {
    await rescan(first, 30, [finding("HIGH")], mailing);
    expect(await states()).toEqual([]);
  });

  it("sends nothing without a valid configuration, and the scan is stored all the same", async () => {
    await rescan(first, 30, [critical()], { EMAIL_CONFIG_JSON: `{"kind":"http","token":"${TOKEN}"` });
    expect(sent).toEqual([]);
    expect(logged()).toContain("EMAIL_CONFIG_JSON is not valid");
  });
});

describe("/api/v1/watchlist", () => {
  it("is only for the signed-in user, and each sees only their own", async () => {
    for (const method of ["GET", "POST", "DELETE"]) {
      await refused(send(WATCHLIST, { method, json: method === "POST" ? ENTRY : undefined }), 401, "unauthenticated");
    }
    await release("1.0.0", "1");
    const [bob, carol] = [await signIn(2), await signIn(3)];
    await refused(send(WATCHLIST, { method: "POST", token: bob, json: ENTRY, origin: "https://evil.test" }), 403, "origin_mismatch");
    await watch(bob);
    await watch(bob);
    const list = async (token: string) => (await send(WATCHLIST, { token })).json();
    expect(await list(bob)).toEqual({ items: [{ ...ENTRY, created_at: expect.stringMatching(/Z$/) as string }], total: 1, page: 1, limit: 24 });
    expect(await list(carol)).toMatchObject({ items: [], total: 0 });
    expect((await unwatch(carol)).status).toBe(204);
    expect(await list(bob)).toMatchObject({ total: 1 });
    expect((await unwatch(bob)).status).toBe(204);
    expect((await unwatch(bob)).status).toBe(204);
    expect(await list(bob)).toMatchObject({ total: 0 });
  });

  it("takes only what was published once, also if it is delisted or the user is blocked", async () => {
    const token = await signIn(2);
    await refused(send(WATCHLIST, { method: "POST", token, json: ENTRY }), 404, "not_found");
    for (const wrong of [{}, { ...ENTRY, entry_kind: "CATALOG_ENTRY_KIND_REMOTE_MCP" }, { ...ENTRY, entry_id: "Bad ID" }, { ...ENTRY, email: "x@mail.test" }]) {
      await refused(send(WATCHLIST, { method: "POST", token, json: wrong }), 422, "invalid_request");
    }
    await release("1.0.0", "1");
    await post(`apps/${APP}/delist`, { reason: "x" });
    await block(2);
    await watch(token);
  });
});
