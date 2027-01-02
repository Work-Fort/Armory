// SPDX-License-Identifier: Apache-2.0
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { fromJson, type DescMessage, type JsonObject, type JsonValue } from "@bufbuild/protobuf";
import {
  AdminSubmissionReviewSchema, GetVerificationResponseSchema, ListCandidateRegressionsResponseSchema,
  ListVerificationsResponseSchema, MicrofrontendVerificationReportSchema, toWireJson,
} from "@workfort/proto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index";
import { canonicalBindings, evidenceBindings } from "../../src/worker/evidence-bindings";
import { SEMVER } from "../../src/worker/manifest";
import { trustedSuites } from "../../src/worker/verification-report";
import { store, type Ingest } from "../../src/worker/verifications";
import { sha256Hex } from "../../src/worker/wire";
import { exampleManifest } from "../fixtures/example-app";
import { parseCatalog } from "../fixtures/scope-catalog";
import {
  readVectors, storedRecord, type ReadRequest, type ReadView, type StoredRecord,
} from "../fixtures/verification-read-vectors";
import { VECTOR_STORE, vectorSuites } from "../fixtures/verification-vectors";
import { addAccount, addAdmin, block, ORIGIN, send, signIn } from "./client";
import { addScan } from "./scans";
import { publicDigests } from "./public";

const NOW = "2026-12-29T04:00:00.000Z";
const ADMIN = 1;
const TOKEN = "test-token-1";
const suitesJson = JSON.stringify(vectorSuites);
const bindings: Partial<Cloudflare.Env> = {
  VERIFICATION_INGEST_TOKENS: TOKEN,
  VERIFICATION_TRUSTED_SUITES_JSON: suitesJson,
  VERIFICATION_EVIDENCE_STORES: VECTOR_STORE,
  VERIFICATION_EVIDENCE_SIGNING_CONFIG_JSON: JSON.stringify({
    // The path of the vectors' links has the name of the store.
    [VECTOR_STORE]: {
      endpoint: "https://storage.example", bucket: VECTOR_STORE, access_key_id: "x", secret_access_key: "x",
    },
  }),
};

/** The report members that Armory reads from a stored record. */
const reportJson = (record: StoredRecord) => ({
  missing_coverage: record.missing_coverage.map((gap) => ({ ...gap, reason: "MISSING_COVERAGE_REASON_NOT_DECLARED" })),
  // ProtoJSON allows the number of an enum value too: that of the second kind is 2.
  findings: record.findings.map((kind) => ({
    kind: kind === "VISUAL_SUGGESTION" ? 2 : `VERIFICATION_FINDING_KIND_${kind}`, code: "x", message: "x",
  })),
  shared_packages: record.shared_packages.map(({ name, loaded }) => ({ name, loaded: loaded.map((version) => ({ version })) })),
});

const addRecord = (input: Partial<StoredRecord>, text?: string) => {
  const r = storedRecord(input);
  const report = text ?? (r.report_text === undefined ? JSON.stringify(reportJson(r)) : readVectors.report_texts[r.report_text]);
  return env.DB.prepare(
    `INSERT INTO verification_records (id, submission_id, submission_revision_id, revision, run_id, attempt_id,
       report_type, report_digest, outcome, shell_channel, shell_version, shell_digest, suite_version, suite_digest,
       platform_manifest_digest, platform, manifest_digest, journeys_digest, fixtures_digest, report_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'x', ?, ?, ?, ?)`,
  ).bind(
    r.id, r.submission_id, r.submission_revision_id, r.revision, r.run_id, r.attempt_id, r.report_type,
    r.report_digest, r.outcome, r.shell_channel, r.shell_version, r.shell_digest, r.suite_version, r.suite_digest,
    r.platform_manifest_digest, r.platform, r.journeys_digest ?? null, r.fixtures_digest ?? null, report, r.created_at,
  ).run();
};

interface SubmissionOptions {
  app?: string;
  submitter?: number;
  status?: string;
  /** The IDs of its revisions. */
  revisions: string[];
  platforms?: string[];
}

async function addSubmission(id: string, { app = "example-app", submitter = 10, status = "approved", revisions, platforms }: SubmissionOptions) {
  const manifest = exampleManifest(app);
  if (platforms) manifest.container.platforms = platforms;
  await addAccount(submitter, "example-org");
  return env.DB.batch([
    env.DB.prepare(
      `INSERT INTO submissions (id, app_id, submitter_account, status, latest_revision,
         created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, app, submitter, status, revisions.length, NOW, NOW),
    ...revisions.map((revision, i) =>
      env.DB.prepare(
        `INSERT INTO submission_revisions (id, submission_id, revision_number, manifest_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).bind(revision, id, i + 1, JSON.stringify(manifest), NOW),
    ),
  ]);
}

const addApp = (id: string, owner: number, revision: string, status = "published") =>
  env.DB.prepare(
    `INSERT INTO apps (id, owner_account, owner_github_login, manifest_json, category, label, tagline,
       description, status, published_revision_id, created_at, updated_at)
     VALUES (?, ?, 'x', ?, 'c', 'l', 't', 'd', ?, ?, ?, ?)`,
  ).bind(id, owner, JSON.stringify(exampleManifest(id)), status, revision, NOW, NOW).run();

/** The JSON of a message without what the wire helpers leave out. */
const wire = (schema: DescMessage, json: JsonValue) => toWireJson(schema, fromJson(schema, json)) as JsonObject;

/** Armory's own default stands in for that of the vectors' server. */
const withOwnLimit = (path: string, response: JsonObject) => (path.includes("limit=") ? response : { ...response, limit: 24 });

/** A public path, never from the cache. */
async function open(path: string, more: Partial<Cloudflare.Env> = {}) {
  // The list is cached under its complete query.
  await caches.default.delete(ORIGIN + (path === "/api/v1/apps" ? `${path}?q=&category=&page=1&limit=24` : path));
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request<unknown, IncomingRequestCfProperties>(ORIGIN + path), { ...env, ...bindings, ...more }, ctx,
  );
  await waitOnExecutionContext(ctx);
  expect(response.status, path).toBe(200);
  return response;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("reading results", () => {
  const { state, steps } = readVectors.reads;
  const tokens = new Map<number, string>();
  const links = new Map<string, string>();
  const tokenOf = (user: number | null) => (user === null ? undefined : tokens.get(user));

  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const id of state.admins) await addAdmin(id);
    for (const id of state.blocked) await block(id);
    for (const id of [1, 10, 20, 30, 40]) tokens.set(id, await signIn(id));
    for (const { id, app_id, submitter, status, revision } of state.submissions) {
      const revisions = Array.from({ length: revision }, (_, i) => `rev_${id.slice(4)}_${String(i + 1)}`);
      await addSubmission(id, { app: app_id, submitter, status, revisions });
    }
    for (const { id, owner, published_revision_id } of state.apps) await addApp(id, owner, published_revision_id);
    for (const record of state.records) {
      await addRecord(record);
      const { id, run_id, attempt_id } = storedRecord(record);
      const bound = state.bindings.filter((item) => item.run_id === run_id && item.attempt_id === attempt_id);
      await env.DB.prepare("INSERT INTO verification_evidence_bindings VALUES (?, ?, 'x', ?)")
        .bind(id, canonicalBindings(bound), NOW).run();
    }
  });

  const request = ({ caller, credential, method, path, origin, body }: ReadRequest) =>
    send(path, {
      method, token: tokenOf(caller), bindings, body,
      origin: origin === undefined ? null : origin === state.origin ? ORIGIN : origin,
      headers: credential === undefined ? undefined : { Authorization: `Bearer ${TOKEN}` },
    });

  async function answers(step: ReadRequest) {
    const response = await request(step);
    const json = await response.json<JsonObject>();
    expect([step.id, response.status, json.code]).toEqual([step.id, step.status, step.code]);
    if (response.status !== 200) return;
    const { report_text, ...wanted } = step.response ?? {};
    if (step.path.endsWith("/url")) {
      // The vectors have a simpler link: https://storage.example/<store>/<key>?expires=<expires_at>.
      const { url, ...rest } = json as { url: string } & JsonObject;
      const { origin, pathname } = new URL(url);
      const { url: wantedUrl, ...wantedRest } = wanted as { url: string } & JsonObject;
      expect([step.id, origin + pathname, rest]).toEqual([step.id, wantedUrl.split("?")[0], wantedRest]);
      links.set(step.id, url);
    } else if (typeof report_text === "string") {
      const bytes = new TextEncoder().encode(readVectors.report_texts[report_text]);
      wanted.report = btoa(String.fromCharCode(...bytes));
      expect(wire(GetVerificationResponseSchema, json), step.id).toEqual(wanted);
    } else {
      expect(wire(ListVerificationsResponseSchema, json), step.id).toEqual(withOwnLimit(step.path, wanted));
    }
  }

  async function views({ id, view, caller, submission_id, verifications }: ReadView) {
    const [method = "", route = ""] = view.split(" ");
    const isAdmin = route.startsWith("/api/v1/admin/");
    const path = route.replace("{id}", submission_id) + (view === "GET /api/v1/admin/submissions" ? "?status=approved" : "");
    const json = {
      PUT: { app: exampleManifest() }, approve: { revision: 2 }, reject: { revision: 2, reason: "x" },
    }[method === "PUT" ? method : (path.split("/").at(-1) ?? "")];
    const response = await send(path, { method, token: tokenOf(caller), json, bindings });
    if (method !== "GET") {
      // An approved submission takes no change, so this has no Submission. See the test of pending ones.
      expect([id, response.status], id).toEqual([id, 409]);
      expect(await response.text()).not.toContain("ver_");
      return;
    }
    type Item = { id: string; verifications: { id: string }[] };
    const body = await response.json<{ submission?: Item; items?: (Item & { submission: Item })[]; review?: { submission: Item } }>();
    const found = isAdmin
      ? (body.review?.submission ?? body.items?.map(({ submission }) => submission).find((item) => item.id === submission_id))
      : (body.submission ?? body.items?.find((item) => item.id === submission_id));
    expect([id, found?.verifications.map((summary) => summary.id)]).toEqual([id, verifications]);
  }

  it("answers every step as Proto demands", async () => {
    let count = 0;
    for (const step of steps) {
      if ("now" in step) vi.useFakeTimers({ toFake: ["Date"], now: new Date(step.now) });
      if ("transfer" in step) {
        const { app_id, owner } = step.transfer;
        await env.DB.prepare("UPDATE apps SET owner_account = ? WHERE id = ?").bind(owner, app_id).run();
      } else if ("view" in step) {
        await views(step);
      } else if ("path" in step) {
        await answers(step);
      } else {
        // The storage counts from the time in the link.
        const query = new URL(links.get(step.follow) ?? "").searchParams;
        const signed = (query.get("X-Amz-Date") ?? "").replace(/^(....)(..)(..T..)(..)/, "$1-$2-$3:$4:");
        const expires = Date.parse(signed) + Number(query.get("X-Amz-Expires")) * 1000;
        expect([step.id, Date.now() < expires]).toEqual([step.id, step.works]);
      }
      count++;
    }
    expect([count, steps.length]).toEqual([75, 75]);
  });

  it("is strict about queries, and refuses them before it looks for anything", async () => {
    const token = tokenOf(10);
    const list = "/api/v1/submissions/sub_9/verifications";
    for (const path of [
      ...["revision=", "revision=01", "revision=4294967296", "revision=1.0", "revision=1&revision=2", "shell_channel=",
        "shell_channel=Stable", "page=0", "page=", "limit=51", "limit=x", "other=1"].map((query) => `${list}?${query}`),
      "/api/v1/verifications/ver_9?x", "/api/v1/verifications/ver_2?report=1",
    ]) {
      const response = await send(path, { token });
      expect([path, response.status, (await response.json<{ code: string }>()).code]).toEqual([path, 400, "invalid_query"]);
    }
    for (const query of ["shell_version=", "revision=1", "page=0", "shell_version=1.0.0&shell_version=2.0.0"]) {
      const response = await send(`/api/v1/admin/verifications/regressions?${query}`, { token: tokenOf(ADMIN) });
      expect([query, response.status]).toEqual([query, 400]);
    }
    expect((await send(`${list}?revision=4294967295`, { token })).status).toBe(404);
  });

  it("gives the same answer for what is missing and what is private", async () => {
    const answer = async (path: string, method = "GET") => {
      const response = await send(path, { token: tokenOf(20), method });
      return [response.status, await response.text()];
    };
    expect(await answer("/api/v1/verifications/ver_2")).toEqual(await answer("/api/v1/verifications/ver_9"));
    expect(await answer("/api/v1/submissions/sub_1/verifications")).toEqual(await answer("/api/v1/submissions/sub_9/verifications"));
    expect(await answer("/api/v1/verifications/ver_2/evidence/ev-0/url", "POST"))
      .toEqual(await answer("/api/v1/verifications/ver_9/evidence/ev-0/url", "POST"));
    expect((await send("/api/v1/verifications/ver_2/evidence/%zz/url", { token: tokenOf(10), method: "POST" })).status).toBe(404);
  });

  it("never lets the ingest credential read, and answers HEAD", async () => {
    const headers = { Authorization: `Bearer ${TOKEN}` };
    for (const path of ["/api/v1/submissions/sub_1/verifications", "/api/v1/verifications/ver_2", "/api/v1/admin/verifications/regressions"]) {
      expect((await send(path, { headers, bindings })).status, path).toBe(401);
      expect((await send(path, { token: tokenOf(ADMIN), method: "HEAD" })).status, path).toBe(200);
    }
  });

  it("shows a damaged report as incomplete, never as a clean pass", async () => {
    // Its record says that it passed, but its text is empty.
    const response = await send("/api/v1/submissions/sub_3", { token: tokenOf(10) });
    const { submission } = await response.json<{ submission: { verifications: unknown[] } }>();
    expect(submission.verifications).toMatchObject([{ id: "ver_6", missing_coverage_checks: ["other"] }]);
  });
});

describe("submissions", () => {
  interface Answer { submission: { revision: number; verifications: { id: string }[] } }
  const idsOf = async (response: Promise<Response>) => {
    const answer = await response;
    const text = await answer.text();
    expect(answer.status, text).toBe(200);
    return (JSON.parse(text) as Answer).submission.verifications.map(({ id }) => id);
  };
  const record = (id: string) => ({ id, run_id: id, attempt_id: "att_1", report_digest: "x", created_at: NOW });

  it("have the results of their current revision in the answer to every change", async () => {
    const [admin, publisher] = [await signIn(ADMIN), await signIn(10)];
    await addAdmin(ADMIN);
    for (const id of ["sub_1", "sub_2", "sub_3"]) {
      await addSubmission(id, { app: `app-${id.slice(4)}`, status: "pending", revisions: [`rev_${id}`] });
      await addRecord({ ...record(`ver_${id}`), submission_id: id, submission_revision_id: `rev_${id}`, revision: 1 });
    }
    const post = (path: string, token: string, json?: unknown) => send(path, { method: "POST", token, json });
    await addScan("sub_1");
    expect(await idsOf(post("/api/v1/admin/submissions/sub_1/approve", admin, { revision: 1 }))).toEqual(["ver_sub_1"]);
    expect(await idsOf(post("/api/v1/admin/submissions/sub_2/reject", admin, { revision: 1, reason: "x" }))).toEqual(["ver_sub_2"]);
    // An edit starts without results.
    const edit = { method: "PUT", token: publisher, json: { app: exampleManifest("app-3") } };
    expect(await idsOf(send("/api/v1/submissions/sub_3", edit))).toEqual([]);
    const revision = await env.DB.prepare("SELECT id FROM submission_revisions WHERE submission_id = 'sub_3' AND revision_number = 2").first<string>("id");
    await addRecord({ ...record("ver_new"), submission_id: "sub_3", submission_revision_id: revision ?? "", revision: 2 });
    expect(await idsOf(post("/api/v1/submissions/sub_3/withdraw", publisher))).toEqual(["ver_new"]);
  });

  it("never have a verification in the app, not even a published one", async () => {
    const admin = await signIn(ADMIN);
    await addAdmin(ADMIN);
    await addSubmission("sub_1", { revisions: ["rev_1"] });
    await addApp("example-app", 10, "rev_1");
    await addRecord({ ...record("ver_1"), submission_id: "sub_1", submission_revision_id: "rev_1", revision: 1 });
    expect(await (await open("/api/v1/apps/example-app")).json()).toHaveProperty("app.app.verification.platforms");
    const { review } = await (await send("/api/v1/admin/submissions/sub_1", { token: admin }))
      .json<{ review: { submission: { app: object }; published_app: object } }>();
    expect(review.submission.app).toEqual({ ...exampleManifest(), tags: [] });
    expect(review.published_app).toEqual({ ...exampleManifest(), tags: [] });
  });
});

describe("comparisons", () => {
  it.each(readVectors.comparisons)("$id", async (vector) => {
    const token = await signIn(ADMIN);
    await addAdmin(ADMIN);
    await addSubmission("sub_1", { status: "pending", revisions: ["rev_1_1", "rev_1_2"], platforms: vector.platforms });
    for (const record of vector.records) await addRecord(record);
    const response = await send("/api/v1/admin/submissions/sub_1", { token });
    const { review } = await response.json<{ review: JsonObject }>();
    const message = fromJson(AdminSubmissionReviewSchema, review);
    const { submission, verificationComparisons, warnings } = message;
    expect(submission?.verifications.map(({ id }) => id)).toEqual(vector.verifications);
    expect(verificationComparisons.map(({ candidate, baseline, result }) => ({
      candidate: candidate?.id, ...(baseline && { baseline: baseline.id }), result,
    }))).toEqual(vector.comparisons);
    const words = (code: string, platform: string) => `${code} ${platform}`;
    expect(warnings.map(({ code, message: text }) => words(code, text.split(": ")[1] ?? "")).sort())
      .toEqual(vector.warnings.map(({ code, platform }) => words(code, platform)).sort());
    if (vector.review) {
      expect(toWireJson(AdminSubmissionReviewSchema, fromJson(AdminSubmissionReviewSchema, {
        submission: { verifications: (review.submission as JsonObject).verifications ?? [] },
        verification_comparisons: review.verification_comparisons ?? [],
      }))).toEqual(vector.review);
    }
  });
});

describe("candidate regressions", () => {
  it("answers every query as Proto demands", async () => {
    const token = await signIn(ADMIN);
    await addAdmin(ADMIN);
    for (const { id, status, published_revision_id } of readVectors.regressions.apps) {
      const letter = id.slice(4);
      await addSubmission(`sub_${letter}`, { app: id, revisions: [`rev_${letter}_1`, `rev_${letter}_2`] });
      await addApp(id, 10, published_revision_id, status);
    }
    for (const record of readVectors.regressions.records) await addRecord(record);
    for (const { id, query, response } of readVectors.regressions.queries) {
      const answer = await send(`/api/v1/admin/verifications/regressions${query && `?${query}`}`, { token });
      expect(answer.status, id).toBe(200);
      expect(wire(ListCandidateRegressionsResponseSchema, await answer.json<JsonObject>()), id).toEqual(withOwnLimit(query, response));
    }
  });
});

describe("the catalog", () => {
  const { catalog, manifests, scope_catalog } = readVectors;
  const trust = { suites: trustedSuites(suitesJson), stores: new Set<string>() };
  const setVersion = (version: number) => env.DB.prepare("UPDATE catalog_meta SET version = ?").bind(version).run();
  const meta = () => env.DB.prepare("SELECT version, updated_at FROM catalog_meta").first<{ version: number; updated_at: string }>();

  /** Hands in a record at its own time, as if its report had been checked. */
  async function ingest(input: Partial<StoredRecord>, db = env.DB): Promise<Response> {
    const record = storedRecord(input);
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(record.created_at) });
    const manifest = await env.DB.prepare(
      `SELECT r.manifest_json FROM submissions AS s JOIN submission_revisions AS r
         ON r.submission_id = s.id AND r.revision_number = s.latest_revision WHERE s.id = ?`,
    ).bind(record.submission_id).first<string>("manifest_json");
    const json = {
      ...reportJson(record),
      outcome: `VERIFICATION_OUTCOME_${record.outcome.toUpperCase()}`,
      subject: {
        image: {
          platform: record.platform, platform_manifest_digest: record.platform_manifest_digest,
          index_digest: exampleManifest().container.image.split("@")[1],
        },
        manifest_digest: `sha256:${await sha256Hex(manifest ?? "")}`,
      },
      verifier: {
        shell_version: record.shell_version, shell_digest: record.shell_digest,
        shell_channel: `SHELL_CHANNEL_${record.shell_channel.toUpperCase()}`,
        suite_version: record.suite_version, suite_digest: record.suite_digest,
      },
    } as JsonObject;
    const request: Ingest = {
      submission_id: record.submission_id, expected_revision: record.revision, run_id: record.run_id,
      attempt_id: record.attempt_id, report_type: record.report_type, report_digest: record.report_digest,
      report: new Uint8Array(), bindings: await evidenceBindings([]),
    };
    const read = { report: fromJson(MicrofrontendVerificationReportSchema, json), text: JSON.stringify(json) };
    return store({ ...env, DB: db }, request, read, trust);
  }

  /** CatalogApp.verification in all three public answers. */
  async function published(): Promise<JsonValue> {
    interface Entry { verification?: JsonValue }
    const { apps } = await (await open("/catalog.json")).json<{ apps: Entry[] }>();
    const { items } = await (await open("/api/v1/apps")).json<{ items: { app: Entry }[] }>();
    expect(items.map(({ app }) => app)).toEqual(apps);
    if (apps.length === 0) return null;
    const { app: detail } = await (await open("/api/v1/apps/example-app")).json<{ app: { app: Entry } }>();
    expect(detail.app).toEqual(apps[0]);
    // Armory writes times with milliseconds.
    return JSON.parse(JSON.stringify(apps[0]?.verification ?? null).replaceAll(".000Z", "Z")) as JsonValue;
  }

  const setUp = async () => {
    await addSubmission("sub_1", { revisions: ["rev_1_1", "rev_1_2"] });
    await addApp("example-app", 10, catalog.published_revision_id);
    await setVersion(catalog.version);
  };

  it("follows every step as Proto demands, and changes its version only with its content", async () => {
    await setUp();
    await addSubmission("sub_2", { status: "pending", revisions: ["rev_2_1"] });
    await addAdmin(ADMIN);
    const token = await signIn(ADMIN);
    const records = new Map(catalog.steps.flatMap(({ record }) => (record?.id === undefined ? [] : [[record.id, record] as const])));
    let etag = (await open("/catalog.json")).headers.get("ETag");
    expect(etag).toBe('"8-7"');
    for (const step of catalog.steps) {
      const before = await meta();
      // An admin acts a minute after the last record.
      if (step.publish ?? step.delist) vi.setSystemTime(Date.now() + 60_000);
      if (step.publish) {
        await addScan(step.publish.submission_id);
        const path = `/api/v1/admin/submissions/${step.publish.submission_id}/approve`;
        expect((await send(path, { method: "POST", token, json: { revision: 1 } })).status).toBe(200);
      } else if (step.delist) {
        const path = "/api/v1/admin/apps/example-app/delist";
        expect((await send(path, { method: "POST", token, json: { reason: "x" } })).status).toBe(204);
      } else if (step.retry !== undefined) {
        expect((await ingest(records.get(step.retry) ?? {})).status).toBe(200);
      } else if (step.id === "older-revision") {
        // It was stored while that revision was the latest.
        expect((await ingest(step.record ?? {})).status).toBe(409);
        await addRecord(step.record ?? {});
      } else {
        expect((await ingest(step.record ?? {})).status, step.id).toBe(201);
      }
      const after = await meta();
      expect({ id: step.id, verification: await published(), version: after?.version })
        .toEqual({ id: step.id, verification: step.verification, version: step.version });
      const isChanged = after?.version !== before?.version;
      expect(after?.updated_at !== before?.updated_at, step.id).toBe(isChanged);
      const next = (await open("/catalog.json")).headers.get("ETag");
      expect(next !== etag, step.id).toBe(isChanged);
      etag = next;
    }
  });

  /** Runs `change` once, before the next transaction. */
  function racing(change: () => Promise<unknown>): D1Database {
    let pending = true;
    return new Proxy(env.DB, {
      get(db, key) {
        const value: unknown = Reflect.get(db, key);
        if (key !== "batch") return typeof value === "function" ? (value.bind(db) as unknown) : value;
        return async (statements: D1PreparedStatement[]) => {
          if (pending) {
            pending = false;
            await change();
          }
          return db.batch(statements);
        };
      },
    });
  }
  const result = (id: string, more: Partial<StoredRecord> = {}) => ({
    id, run_id: id, attempt_id: "att_1", report_digest: `sha256:${id}`, created_at: NOW, ...more,
  });

  it("decides again if the catalog changed before the transaction", async () => {
    await setUp();
    // A later result that can't be published takes the place, so the first one changes nothing any more.
    const later = result("ver_b", { shell_version: "no version", created_at: "2026-12-29T05:00:00Z" });
    const outrun = racing(() => addRecord(later));
    expect((await ingest(result("ver_a"), outrun)).status).toBe(201);
    expect([await published(), (await meta())?.version]).toEqual([null, 7]);

    // The app is delisted meanwhile, and published again.
    const setStatus = (status: string) => env.DB.prepare("UPDATE apps SET status = ?").bind(status).run();
    const at = { created_at: "2026-12-29T06:00:00Z" };
    expect((await ingest(result("ver_c", at), racing(() => setStatus("delisted")))).status).toBe(201);
    expect((await meta())?.version).toBe(7);
    const again = { created_at: "2026-12-29T07:00:00Z" };
    expect((await ingest(result("ver_d", again), racing(() => setStatus("published")))).status).toBe(201);
    expect((await meta())?.version).toBe(8);
  });

  it("raises its version once for the same attempt at the same time", async () => {
    await setUp();
    const answers = await Promise.all(Array.from({ length: 5 }, () => ingest(result("ver_a"))));
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 200, 200, 200, 201]);
    expect((await meta())?.version).toBe(8);
  });

  it("takes only semantic versions", async () => {
    const { valid, invalid } = catalog.semantic_versions;
    expect(valid.filter((version) => !SEMVER.test(version))).toEqual([]);
    expect(invalid.filter((version) => SEMVER.test(version))).toEqual([]);
    await setUp();
    for (const platform of ["linux", "Linux/amd64", "linux/<b>", "linux/amd64/v8/x"]) {
      await addRecord(result(platform, { platform, platform_manifest_digest: platform }));
    }
    await addRecord(result("ver_text", { platform_manifest_digest: "damaged" }), "{");
    expect(await published()).toBeNull();
  });

  it("stays up while the trusted suites are misconfigured", async () => {
    await setUp();
    await addRecord(result("ver_a"));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = await open("/catalog.json", { VERIFICATION_TRUSTED_SUITES_JSON: "{" });
    expect(await response.json()).toMatchObject({ apps: [{ verification: { platforms: [{ outcome: "passed", shared_packages: [] }] } }] });
    expect(log).toHaveBeenCalled();
  });

  it("entry_digest_is_stable_across_verification_updates", async () => {
    await setUp();
    const digests = () => publicDigests("example-app", ORIGIN, bindings);
    const before = await digests();
    expect(before[0]).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(new Set(before).size).toBe(1);

    const candidate = { shell_channel: "candidate", shell_version: "0.81.0-rc.1" };
    const seen: unknown[] = [];
    for (const [i, more] of ([
      candidate, {}, { outcome: "failed" }, { ...candidate, outcome: "failed" }, { outcome: "inconclusive" },
    ] satisfies Partial<StoredRecord>[]).entries()) {
      const created_at = `2026-12-30T0${String(i)}:00:00Z`;
      const answer = await ingest(result(`run_${String(i)}`, { created_at, ...more }));
      expect(answer.status, JSON.stringify(more)).toBe(201);
      const entry = (await published()) as { platforms: { outcome: string }[] } | null;
      seen.push(entry?.platforms.map(({ outcome }) => outcome));
      expect(await digests(), JSON.stringify(more)).toEqual(before);
    }
    // The results did reach the catalog. Those of a candidate never do.
    expect(seen).toEqual([undefined, ["passed"], ["failed"], ["failed"], ["inconclusive"]]);

    await env.DB.exec("UPDATE catalog_meta SET version = version + 1, updated_at = '2027-01-01T00:00:00Z'");
    await env.DB.prepare("UPDATE apps SET icon_sha256 = ?, icon_ext = 'png'").bind("ab".repeat(32)).run();
    expect(await digests()).toEqual(before);
    expect(await publicDigests("example-app", "https://other.example", bindings)).toEqual(before);
  });

  it("is the same for a Scope that doesn't know the new field", async () => {
    const [added, without] = [parseCatalog(scope_catalog.with), parseCatalog(scope_catalog.without)];
    expect(added.warnings).toEqual([]);
    expect(added.catalog).toEqual(without.catalog);

    await setUp();
    const plain = parseCatalog(await (await open("/catalog.json")).json());
    await addRecord(result("ver_a"));
    const body = await (await open("/catalog.json")).json();
    expect(body).toHaveProperty("apps[0].verification");
    expect(parseCatalog(body)).toEqual(plain);
  });

  it("takes no verification from a publisher, whatever its value", async () => {
    const token = await signIn(10);
    let id = "";
    for (const { id: name, request, app, status, code } of manifests.inputs) {
      const [method, path] = request === "UpdateSubmissionRequest" ? ["PUT", `/api/v1/submissions/${id}`] : ["POST", "/api/v1/submissions"];
      const response = await send(path, { method, token, json: { app } });
      const json = await response.json<{ code?: string; submission?: { id: string } }>();
      expect([name, response.status, json.code]).toEqual([name, status, code]);
      if (json.submission) ({ id } = json.submission);
    }
    const { results } = await env.DB.prepare("SELECT manifest_json FROM submission_revisions").all<{ manifest_json: string }>();
    expect(results).toHaveLength(1);
    expect(results[0]?.manifest_json).not.toContain("verification");
    expect(JSON.parse(results[0]?.manifest_json ?? "")).toEqual(JSON.parse(manifests.manifest_text));
  });
});
