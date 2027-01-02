// SPDX-License-Identifier: Apache-2.0
// A workflow on its way from the Workflows app to its publisher's account.
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { ClaimWorkflowHandoffResponseSchema, CreateWorkflowHandoffResponseSchema } from "@workfort/proto";
import { fromJson, type JsonObject, type JsonValue } from "@bufbuild/protobuf";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import { CLIENT_MAX, clientOf, TOTAL_MAX } from "../../src/worker/workflow-handoffs";
import { bundleWith, exampleWorkflow, fullBundle, minimalBundle } from "../fixtures/workflow-vectors";
import { block, ISSUER, ORIGIN, send, signIn } from "./client";
import { ALICE, callback, configuration, mockIssuer, oidcBindings, signInAs } from "./issuer";
import { finding, found, addScan } from "./scans";
import { admin, count, FULL, PATH, publisher, refused, submissionOf, submit, type Problem } from "./workflows";

const HANDOFFS = "/api/v1/workflow-handoffs";
const METADATA = {
  name: "Purchases", summary: "Ask, decide and order", description: "First line.\nSecond line.", category: "approvals",
  tags: ["buying"], version: "1.0.0", source_repo: "https://example.org/purchases",
};

afterEach(() => {
  vi.restoreAllMocks();
});

interface Options { method?: string; body?: BodyInit; headers?: Record<string, string>; bindings?: Partial<Cloudflare.Env> }

/** What another site or program sends. Every answer must be open to any origin, and never with credentials. */
async function leave(json: unknown, { method = "POST", body = JSON.stringify(json), headers = {}, bindings = {} }: Options = {}) {
  const ctx = createExecutionContext();
  const request = new Request<unknown, IncomingRequestCfProperties>(ORIGIN + HANDOFFS, {
    method, headers: { Origin: "https://fort.example", "CF-Connecting-IP": "192.0.2.1", ...headers }, ...(method === "POST" && { body }),
  });
  const response = await worker.fetch(request, { ...env, ...bindings }, ctx);
  await waitOnExecutionContext(ctx);
  expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
  expect(response.headers.has("Access-Control-Allow-Credentials")).toBe(false);
  expect(response.headers.has("Set-Cookie")).toBe(false);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return response;
}

async function token(json: object = { bundle: FULL, metadata: METADATA }, options?: Options) {
  const response = await leave(json, options);
  expect(response.status, await response.clone().text()).toBe(201);
  return (await response.json<{ handoff_token: string }>()).handoff_token;
}

const claim = (handoff_token: unknown, session: string | undefined = publisher, more: object = {}) =>
  send(`${HANDOFFS}/claim`, { method: "POST", json: { handoff_token }, ...(session && { token: session }), ...more });
async function claimed(handoff: string, session = publisher) {
  const response = await claim(handoff, session);
  expect(response.status, await response.clone().text()).toBe(201);
  return response.headers.get("Location") ?? "";
}
const expire = (table: string) => env.DB.prepare(`UPDATE ${table} SET expires_at = '2026-01-01T00:00:00.000Z'`).run();
const nothingPublic = async () => {
  for (const table of ["workflow_submissions", "workflow_submission_revisions", "workflow_bundles", "workflows"]) expect(await count(table), table).toBe(0);
};

/** POST /auth/login, and what the browser takes from it to the callback. */
async function begin(query: string, options: { json?: unknown; token?: string }) {
  const response = await send(`/auth/login${query}`, { method: "POST", bindings: oidcBindings, ...options });
  const location = new URL(response.headers.get("Location") ?? "https://none.test");
  return {
    response, location, nonce: location.searchParams.get("nonce") ?? "", state: location.searchParams.get("state") ?? "",
    cookie: (response.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "",
  };
}
async function finish({ state, cookie, nonce }: { state: string; cookie: string; nonce: string }, claims: object = {}) {
  mockIssuer({ claims: { nonce, ...claims } });
  const response = await callback(`code=c&state=${state}`, cookie);
  expect(response.status, await response.clone().text()).toBe(302);
  return {
    path: response.headers.get("Location") ?? "",
    session: /armory_session=([\w-]{43});/.exec(response.headers.getSetCookie().join())?.[1] ?? "",
  };
}

describe("TestWorkflowPublisherBoundary", () => {
  describe("leaving a workflow", () => {
    it("answers with a token and its end only, and stores only the token's hash", async () => {
      const response = await leave({ bundle: FULL, metadata: METADATA });
      const json = await response.json<JsonObject>();
      expect(response.status).toBe(201);
      expect(Object.keys(json).sort()).toEqual(["expires_at", "handoff_token"]);
      const { handoffToken, expiresAt } = fromJson(CreateWorkflowHandoffResponseSchema, json);
      expect(handoffToken).toMatch(/^[\w-]{43}$/);
      expect(Math.abs(Date.parse(expiresAt) - Date.now() - 15 * 60_000)).toBeLessThan(10_000);
      const rows = JSON.stringify((await env.DB.prepare("SELECT * FROM workflow_handoffs").all()).results);
      expect(rows).not.toContain(handoffToken);
      expect(rows).not.toContain("192.0.2.1");
      await nothingPublic();
      // No method reads them.
      for (const method of ["GET", "PUT", "DELETE"]) expect((await leave(undefined, { method })).status).toBe(405);
      const preflight = await leave(undefined, { method: "OPTIONS" });
      expect([preflight.status, preflight.headers.get("Access-Control-Allow-Methods"), preflight.headers.get("Access-Control-Allow-Headers")])
        .toEqual([204, "POST", "Content-Type"]);
    });

    it("refuses everything that is not a shareable workflow before it stores anything", async () => {
      const tooLong = bundleWith(["description"], "x".repeat(520 * 1024));
      const secret = `sk-ant-${"a1".repeat(20)}`;
      const bad: [string, unknown][] = [
        ["no object", []], ["null", null], ["empty", {}], ["an unknown key", { bundle: FULL, extra: 1 }],
        ["a bundle that is no text", { bundle: fullBundle.bundle }], ["an archive", { bundle: "PK\u0003\u0004" }],
        ["a blob", { bundle: "AAAA".repeat(1000) }], ["another JSON", { bundle: '{"a":1}' }], ["another form", { bundle: ` ${FULL}` }],
        ["more than 512 KiB", { bundle: tooLong }],
        ["a binding to a Fort", { bundle: bundleWith(["team_id"], "t") }],
        ["a secret", { bundle: bundleWith(["description"], secret) }],
        ["a hidden character", { bundle: bundleWith(["description"], "a\u202eb") }],
        ...Object.entries({
          name: "x".repeat(121), summary: "two\nlines", description: "x".repeat(4001), category: "x".repeat(65), version: 1,
          tags: Array<string>(33).fill("x"), source_repo: "https://example.org/x?token=1", license: "MIT", sourceRepo: "https://example.org",
        }).map(([key, value]): [string, unknown] => [`metadata.${key}`, { bundle: FULL, metadata: { [key]: value } }]),
        ["a long tag", { bundle: FULL, metadata: { tags: ["x".repeat(65)] } }],
        ["a secret in the metadata", { bundle: FULL, metadata: { description: secret } }],
        ["a hidden character in the metadata", { bundle: FULL, metadata: { name: "a\u200bb" } }],
        ["a user in the address", { bundle: FULL, metadata: { source_repo: "https://a:b@example.org/x" } }],
        ["no metadata object", { bundle: FULL, metadata: "x" }], ["null as metadata", { bundle: FULL, metadata: null }],
      ];
      for (const [why, json] of bad) {
        const response = await leave(json);
        expect([response.status, (await response.json<Problem>()).code], why).toEqual([422, "invalid_handoff"]);
      }
      for (const body of ["", "not JSON", new Uint8Array([0xff, 0xfe, 0x00])]) expect((await leave(undefined, { body })).status).toBe(422);
      expect((await leave(undefined, { body: "x".repeat(1536 * 1024 + 1) })).status).toBe(413);
      expect(await count("workflow_handoffs")).toBe(0);
    });

    it("takes no credentials", async () => {
      for (const headers of [{ Cookie: `__Host-armory_session=${publisher}` }, { Authorization: "Bearer x" }]) {
        const response = await leave({ bundle: FULL }, { headers: headers as unknown as Record<string, string> });
        expect(await response.json()).toMatchObject({ status: 400, code: "credentials_refused" });
      }
      expect(await count("workflow_handoffs")).toBe(0);
    });

    it("limits how often one client asks, how much it stores and how much there is", async () => {
      const limit = vi.fn(() => Promise.resolve({ success: false }));
      const limited = await leave({ bundle: FULL }, { bindings: { HANDOFF_RATE_LIMITER: { limit } } });
      expect([limited.status, limited.headers.get("Retry-After")]).toEqual([429, "60"]);
      expect(limit).toHaveBeenCalledWith({ key: "192.0.2.1" });

      const small = { bundle: minimalBundle.canonical };
      const answers = await Promise.all(Array.from({ length: CLIENT_MAX + 2 }, () => leave(small)));
      expect(answers.filter(({ status }) => status === 201)).toHaveLength(CLIENT_MAX);
      expect(answers.filter(({ status }) => status === 429)).toHaveLength(2);
      await token(small, { headers: { "CF-Connecting-IP": "192.0.2.2" } });
      // What has ended makes room, also before the cron trigger ran.
      await expire("workflow_handoffs");
      await token(small);
      expect(await count("workflow_handoffs")).toBe(1);

      await env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(TOTAL_MAX)})
         INSERT INTO workflow_handoffs (token_hash, client_hash, bundle, created_at, expires_at)
         SELECT 'h' || i, 'c' || i, '', '2026', '2999' FROM n`,
      ).run();
      expect((await leave(small, { headers: { "CF-Connecting-IP": "192.0.2.3" } })).status).toBe(429);
    });

    it("counts a whole IPv6 network as one client", () => {
      for (const address of ["2001:db8:0:1::1", "2001:DB8:0:1:ffff::", "2001:0db8::1:2:3:4:5"]) expect(clientOf(address), address).toBe("2001:db8:0:1");
      expect(clientOf("2001:db8::1")).toBe("2001:db8:0:0");
      expect(clientOf("::1")).toBe("0:0:0:0");
      expect(clientOf("192.0.2.1")).toBe("192.0.2.1");
    });
  });

  describe("claiming it", () => {
    it("gives exactly what was left to one account, once, and publishes nothing", async () => {
      const handoff = await token();
      const location = await claimed(handoff);
      expect(location).toMatch(/^\/api\/v1\/workflow-drafts\/wdraft_[\w-]{36}$/);
      expect(await count("workflow_handoffs")).toBe(0);
      // A reload reads it again. Nobody else can, also no admin.
      for (let i = 0; i < 2; i++) {
        const draft = fromJson(ClaimWorkflowHandoffResponseSchema, await (await send(location, { token: publisher })).json<JsonValue>());
        expect(draft.bundle).toBe(FULL);
        expect(draft.metadata).toMatchObject({ name: "Purchases", sourceRepo: METADATA.source_repo, tags: ["buying"] });
      }
      for (const other of [await signIn(2), admin]) await refused(send(location, { token: other }), 404, "not_found");
      await refused(send(location), 401, "unauthenticated");
      await refused(claim(handoff), 404, "handoff_not_found");
      await nothingPublic();
    });

    it("lets only one of two claims at the same time have it", async () => {
      const handoff = await token();
      const answers = await Promise.all([claim(handoff), claim(handoff, await signIn(2))]);
      expect(answers.map(({ status }) => status).sort()).toEqual([201, 404]);
      expect(await count("workflow_drafts")).toBe(1);
    });

    it("refuses one that has ended, whether or not it was deleted", async () => {
      const handoff = await token();
      await expire("workflow_handoffs");
      await refused(claim(handoff), 404, "handoff_not_found");
      expect(await count("workflow_drafts")).toBe(0);
    });

    it("is for this site and publishers only, and a refusal doesn't use the token up", async () => {
      const handoff = await token();
      await refused(claim(handoff, publisher, { origin: "https://fort.example" }), 403, "origin_mismatch");
      await refused(claim(handoff, publisher, { origin: null }), 403, "origin_mismatch");
      await refused(send(`${HANDOFFS}/claim`, { method: "POST", json: { handoff_token: handoff } }), 401, "unauthenticated");
      await refused(send(`${HANDOFFS}/claim?handoff_token=${handoff}`, { method: "POST", token: publisher, json: {} }), 422, "invalid_request");
      for (const wrong of ["", "x", 1, null, `${handoff}x`]) await refused(claim(wrong), 422, "invalid_request");
      const blocked = await signIn(5);
      await block(5);
      await refused(claim(handoff, blocked), 403, "blocked");
      await claimed(handoff);
    });

    it("keeps the newest ten drafts of an account", async () => {
      const first = await claimed(await token());
      let last = "";
      for (let i = 0; i < 10; i++) last = await claimed(await token());
      expect(await count("workflow_drafts")).toBe(10);
      expect((await send(last, { token: publisher })).status).toBe(200);
      expect((await send(first, { token: publisher })).status).toBe(404);
    });
  });

  describe("signing in first", () => {
    it("takes the handoff through the sign-in, and the draft is there afterwards", async () => {
      const handoff = await token();
      mockIssuer();
      const started = await begin("", { json: { handoff_token: handoff } });
      expect(started.response.status).toBe(201);
      expect(started.location.origin + started.location.pathname).toBe(`${ISSUER}/authorize`);
      expect(started.location.href + started.cookie).not.toContain(handoff);
      expect(started.location.searchParams.has("prompt")).toBe(false);
      // The sign-in used the token up.
      await refused(claim(handoff), 404, "handoff_not_found");
      await refused(Promise.resolve((await begin("", { json: { handoff_token: handoff } })).response), 404, "handoff_not_found");

      const { path, session } = await finish(started);
      expect(path).toMatch(/^\/submit-workflow\?draft=wdraft_[\w-]{36}$/);
      const draft = await send(`/api/v1/workflow-drafts/${path.split("=")[1] ?? ""}`, { token: session });
      expect(await draft.json()).toMatchObject({ bundle: FULL, metadata: { name: "Purchases" } });
      expect(await count("workflow_handoffs")).toBe(0);
      await nothingPublic();
    });

    it("gives nothing to another browser, or after the handoff has ended", async () => {
      mockIssuer();
      const started = await begin("", { json: { handoff_token: await token() } });
      expect((await callback(`code=c&state=${started.state}`)).status).toBe(400);
      expect((await signInAs()).length).toBe(43);
      expect(await count("workflow_drafts")).toBe(0);
      await expire("workflow_handoffs");
      expect((await finish(started)).path).toBe("/submit-workflow?handoff=ended");
      expect(await count("workflow_drafts")).toBe(0);
    });

    it("leaves the token as it is if the sign-in can't start", async () => {
      vi.spyOn(console, "error").mockReturnValue();
      const handoff = await token();
      const json = { handoff_token: handoff };
      await refused(send("/auth/login", { method: "POST", json }), 503, "sign_in_unavailable");
      mockIssuer({ configuration: {} });
      await refused(send("/auth/login", { method: "POST", json, bindings: oidcBindings }), 502, "issuer_error");
      await refused(send("/auth/login", { method: "POST", json, bindings: oidcBindings, origin: "https://fort.example" }), 403, "origin_mismatch");
      await claimed(handoff);
    });

    it("moves a draft to another account, only from its owner and only when that account has signed in", async () => {
      const id = (await claimed(await token())).split("/").at(-1) ?? "";
      const path = `/api/v1/workflow-drafts/${id}`;
      mockIssuer();
      await refused(Promise.resolve((await begin(`?draft=${id}`, {})).response), 401, "unauthenticated");
      await refused(Promise.resolve((await begin(`?draft=${id}`, { token: await signIn(2) })).response), 404, "handoff_not_found");
      const started = await begin(`?draft=${id}`, { token: publisher });
      expect([started.response.status, started.location.searchParams.get("prompt")]).toEqual([201, "login"]);
      expect((await send(path, { token: publisher })).status).toBe(200);
      const { path: next, session } = await finish(started, { sub: "another" });
      expect(next).toBe(`/submit-workflow?draft=${id}`);
      expect((await send(path, { token: session })).status).toBe(200);
      await refused(send(path, { token: publisher }), 404, "not_found");

      mockIssuer({ configuration: { ...configuration, prompt_values_supported: ["login", "select_account"] } });
      const chosen = await begin(`?draft=${id}`, { token: session });
      expect(chosen.location.searchParams.get("prompt")).toBe("select_account");
    });
  });

  describe("sending it", () => {
    it("publishes nothing before, and then the draft is gone in the same step", async () => {
      const id = (await claimed(await token())).split("/").at(-1) ?? "";
      await nothingPublic();
      const sendIt = (workflow: JsonObject, session = publisher) =>
        send(`${PATH}?draft=${id}`, { method: "POST", token: session, json: { workflow, bundle: FULL } });
      await refused(sendIt(exampleWorkflow("purchases", { version: "1" })), 422, "invalid_manifest");
      // Somebody else can send their own workflow, but not use up this draft.
      await submissionOf(sendIt(exampleWorkflow("other"), await signIn(2)), 201);
      expect(await count("workflow_drafts")).toBe(1);
      await submissionOf(sendIt(exampleWorkflow()), 201);
      expect(await count("workflow_drafts")).toBe(0);
    });

    it("keeps the draft when a limit refuses the submission", async () => {
      await submissionOf(submit(), 201);
      const id = (await claimed(await token())).split("/").at(-1) ?? "";
      await refused(send(`${PATH}?draft=${id}`, { method: "POST", token: publisher, json: { workflow: exampleWorkflow(), bundle: FULL } }), 409, "pending_exists");
      expect(await count("workflow_drafts")).toBe(1);
    });

    it("still takes the file without a handoff", async () => {
      await submissionOf(submit(), 201);
    });

    it("shows the progress to the account that sent it only, also not to an admin or to one with the same address", async () => {
      const own = await signInAs();
      const { id } = await submissionOf(submit(exampleWorkflow(), {}, own), 201);
      const others = [await signInAs({ sub: "same-address" }), await signIn(2), admin];
      expect(ALICE.email).toBe("alice@mail.test");
      for (const other of others) {
        await refused(send(`${PATH}/${id}`, { token: other }), 404, "not_found");
        await refused(send(`${PATH}/${id}/withdraw`, { method: "POST", token: other }), 404, "not_found");
      }
      expect((await send(`${PATH}/${id}`, { token: own })).status).toBe(200);
      expect(await submissionOf(send(`${PATH}/${id}/withdraw`, { method: "POST", token: own }))).toMatchObject({ status: "withdrawn" });
    });

    it("can be withdrawn after the check found a problem, but not once it is in the store", async () => {
      const { id } = await submissionOf(submit(), 201);
      await addScan(id, found(finding("CRITICAL")));
      await env.DB.prepare("UPDATE workflow_submissions SET status = 'rejected' WHERE id = ?").bind(id).run();
      const withdraw = () => send(`${PATH}/${id}/withdraw`, { method: "POST", token: publisher });
      expect(await submissionOf(withdraw())).toMatchObject({ status: "withdrawn" });
      await env.DB.prepare("UPDATE workflow_submissions SET status = 'approved' WHERE id = ?").bind(id).run();
      await refused(withdraw(), 409, "not_pending");
    });
  });

  it("deletes what has ended every hour", async () => {
    await claimed(await token());
    await token();
    await worker.scheduled(createScheduledController(), env);
    expect([await count("workflow_handoffs"), await count("workflow_drafts")]).toEqual([1, 1]);
    await expire("workflow_handoffs");
    await expire("workflow_drafts");
    await worker.scheduled(createScheduledController(), env);
    expect([await count("workflow_handoffs"), await count("workflow_drafts")]).toEqual([0, 0]);
  });
});
