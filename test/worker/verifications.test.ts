// SPDX-License-Identifier: Apache-2.0
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/worker/wire";
import { exampleManifest } from "../fixtures/example-app";
import { VECTOR_STORE, vectors, vectorSuites, type VectorSubmission } from "../fixtures/verification-vectors";
import { addAdmin, send, signIn, type SendOptions } from "./client";

const PATH = "/api/v1/verifications";
const NOW = "2026-12-29T04:00:00.000Z";
const TOKEN = "test-token-1";
const MIB = 1024 * 1024;

const bindings: Partial<Cloudflare.Env> = {
  VERIFICATION_INGEST_TOKENS: TOKEN,
  VERIFICATION_EVIDENCE_STORES: VECTOR_STORE,
  VERIFICATION_TRUSTED_SUITES_JSON: JSON.stringify(vectorSuites),
};

type Body = Record<string, unknown>;
interface Verification {
  id: string;
  created_at: string;
  outcome: string;
  shell_channel: string;
}

const post = (json: unknown, { headers, bindings: more, ...options }: SendOptions = {}) =>
  send(PATH, {
    method: "POST",
    origin: null,
    json,
    headers: { Authorization: `Bearer ${TOKEN}`, ...headers },
    bindings: { ...bindings, ...more },
    ...options,
  });

async function refused(response: Promise<Response>, status: number, code: string) {
  const answer = await response;
  const problem = await answer.json<{ code: string; detail: string }>();
  expect([answer.status, problem.code], JSON.stringify(problem)).toEqual([status, code]);
  return problem;
}

async function verificationOf(response: Promise<Response>, status = 201): Promise<Verification> {
  const answer = await response;
  const text = await answer.text();
  expect(answer.status, text).toBe(status);
  return (JSON.parse(text) as { verification: Verification }).verification;
}

const digestOf = async (data: string | Uint8Array<ArrayBuffer>) => `sha256:${await sha256Hex(data)}`;

function base64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

const count = () => env.DB.prepare("SELECT count(*) AS n FROM verification_records").first<number>("n");

/**
 * The vectors name a submission's image beside its manifest. Armory reads it from
 * the manifest, so it is put in there, and the reports get the new digest.
 */
const storedManifest = ({ manifest, image }: VectorSubmission) =>
  JSON.stringify({ ...(JSON.parse(manifest) as object), container: { image } });

const allSubmissions = [
  ...vectors.ingest.submissions,
  ...vectors.ingest.steps.flatMap(({ submission }) => submission ?? []),
];

async function withStoredDigests(text: string): Promise<string> {
  let result = text;
  for (const submission of allSubmissions) {
    result = result.replaceAll(await digestOf(submission.manifest), await digestOf(storedManifest(submission)));
  }
  return result;
}

async function putSubmission(submission: VectorSubmission) {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO submissions (id, app_id, submitter_github_id, submitter_github_login, status,
         latest_revision, created_at, updated_at) VALUES (?1, ?1, 1, 'x', ?2, ?3, ?4, ?4)
       ON CONFLICT (id) DO UPDATE SET status = ?2, latest_revision = ?3`,
    ).bind(submission.id, submission.status, submission.revision, NOW),
    env.DB.prepare(
      `INSERT INTO submission_revisions (id, submission_id, revision_number, manifest_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(
      `rev_${submission.id}_${String(submission.revision)}`, submission.id, submission.revision,
      storedManifest(submission), NOW,
    ),
  ]);
}

const setStatus = (status: string) =>
  env.DB.prepare("UPDATE submissions SET status = ? WHERE id = 'sub_1'").bind(status).run();

type Step = (typeof vectors.ingest.steps)[number];

function insertBytes(bytes: Uint8Array<ArrayBuffer>, { after, hex }: { after: string; hex: string }) {
  const text = new TextDecoder().decode(bytes);
  expect(text.split(after)).toHaveLength(2);
  const at = new TextEncoder().encode(text.slice(0, text.indexOf(after) + after.length)).length;
  const added = (hex.match(/../g) ?? []).map((byte) => parseInt(byte, 16));
  return new Uint8Array([...bytes.subarray(0, at), ...added, ...bytes.subarray(at)]);
}

function padded(bytes: Uint8Array<ArrayBuffer>, size: number) {
  const result = new Uint8Array(size).fill(0x20);
  result.set(bytes);
  return result;
}

async function stepBody(step: Step): Promise<Body> {
  const bytesOf = (text: string) => {
    let bytes = new TextEncoder().encode(text);
    if (step.report_insert) bytes = insertBytes(bytes, step.report_insert);
    return step.report_size === undefined ? bytes : padded(bytes, step.report_size);
  };
  const text = vectors.report_texts[step.report_text ?? ""] ?? "";
  const bytes = bytesOf(await withStoredDigests(text));
  // One step has a wrong digest on purpose.
  const isRight = step.request?.report_digest === (await digestOf(bytesOf(text)));
  return {
    ...step.request,
    ...(isRight && { report_digest: await digestOf(bytes) }),
    report: base64(bytes),
  };
}

const bodyOf = (id: string) => stepBody(vectors.ingest.steps.find((step) => step.id === id) as Step);

/** The body of the first step with another report. */
async function withReport(change: (report: Record<string, never>) => void, more: Body = {}): Promise<Body> {
  const body = await bodyOf("first");
  const report = JSON.parse(atob(body.report as string)) as Record<string, never>;
  change(report);
  const bytes = new TextEncoder().encode(JSON.stringify(report));
  return { ...body, report: base64(bytes), report_digest: await digestOf(bytes), ...more };
}

const attempt = (attempt_id: string, channel = "STABLE") =>
  withReport((report: { run?: Body; verifier?: Body }) => {
    Object.assign(report.run ?? {}, { attempt_id });
    Object.assign(report.verifier ?? {}, { shell_channel: `SHELL_CHANNEL_${channel}` });
  }, { attempt_id });

const first = vectors.ingest.submissions[0] as VectorSubmission;

describe("contract vectors", () => {
  it("answers every ingest step as Proto demands", async () => {
    for (const submission of vectors.ingest.submissions) await putSubmission(submission);
    const ids = new Map<string, Verification>();
    let posts = 0;
    for (const step of vectors.ingest.steps) {
      if (step.submission) {
        await putSubmission(step.submission);
        continue;
      }
      posts++;
      const before = await count();
      const body = await stepBody(step);
      const answer = await post(body);
      const json = await answer.json<{ code?: string; verification?: Verification }>();
      const code = step.status === 404 ? "not_found" : step.code;
      expect([step.id, answer.status, json.code], JSON.stringify(json)).toEqual([step.id, step.status, code]);
      expect(await count(), step.id).toBe((before ?? 0) + (step.status === 201 ? 1 : 0));
      if (!step.record) continue;

      const { verification } = json;
      expect(verification, step.id).toEqual({
        ...step.record,
        report_digest: body.report_digest,
        id: expect.stringMatching(/^ver_[0-9a-f-]{36}$/) as string,
        created_at: expect.stringMatching(/^\d{4}-.*Z$/) as string,
      });
      const key = JSON.stringify([body.run_id, body.attempt_id]);
      if (verification && step.status === 201) ids.set(key, verification);
      else expect(verification, step.id).toEqual(ids.get(key));
    }
    // The other step of the 28 is an edit.
    expect([posts, vectors.ingest.steps.length]).toEqual([27, 28]);
    expect(await count()).toBe(ids.size);
  });
});

describe("records", () => {
  it("stores what was tested and the exact report", async () => {
    await putSubmission(first);
    const body = await bodyOf("first");
    const { id, created_at } = await verificationOf(post(body));
    const text = atob(body.report as string);
    const { subject, verifier } = JSON.parse(text) as {
      subject: { image: Body } & Body;
      verifier: Body;
    };
    const { report_digest, report_type } = body;
    expect(await env.DB.prepare("SELECT * FROM verification_records").first()).toEqual({
      id, created_at, report_digest, report_type,
      submission_id: "sub_1", submission_revision_id: "rev_sub_1_1", revision: 1,
      run_id: "run_1", attempt_id: "att_1", outcome: "passed", shell_channel: "stable",
      shell_version: verifier.shell_version, shell_digest: verifier.shell_digest,
      suite_version: verifier.suite_version, suite_digest: verifier.suite_digest,
      verifier_image_digest: verifier.verifier_image_digest,
      index_digest: subject.image.index_digest,
      platform_manifest_digest: subject.image.platform_manifest_digest, platform: "linux/amd64",
      manifest_digest: subject.manifest_digest, journeys_digest: subject.journeys_digest,
      fixtures_digest: subject.fixtures_digest,
      report_json: new TextDecoder().decode(Uint8Array.from(text, (char) => char.charCodeAt(0))),
    });
  });

  it("are append-only", async () => {
    await putSubmission(first);
    await verificationOf(post(await bodyOf("first")));
    await expect(env.DB.exec("UPDATE verification_records SET outcome = 'failed'")).rejects.toThrow(/append-only/);
    await expect(env.DB.exec("DELETE FROM verification_records")).rejects.toThrow(/append-only/);
    expect(await count()).toBe(1);
  });

  it("takes sweeps of both shells for an approved submission, and none for a closed one", async () => {
    await putSubmission(first);
    await setStatus("approved");
    const stable = await verificationOf(post(await attempt("sweep_1")));
    const candidate = await verificationOf(post(await attempt("sweep_2", "CANDIDATE")));
    expect([stable.shell_channel, candidate.shell_channel]).toEqual(["stable", "candidate"]);
    for (const status of ["rejected", "withdrawn"]) {
      await setStatus(status);
      await refused(post(await attempt("sweep_3")), 409, "submission_closed");
      await verificationOf(post(await attempt("sweep_1")), 200);
    }
    expect(await count()).toBe(2);
  });

  it("stores one record for simultaneous requests of an attempt", async () => {
    await putSubmission(first);
    const same = await bodyOf("first");
    const answers = await Promise.all(Array.from({ length: 5 }, () => post(same)));
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 200, 200, 200, 201]);
    const ids = await Promise.all(
      answers.map(async (answer) => (await answer.json<{ verification: Verification }>()).verification.id),
    );
    expect(new Set(ids).size).toBe(1);
  });

  /** Runs `change` after the submission was read and before the transaction. */
  const racing = (change: () => Promise<unknown>): D1Database =>
    new Proxy(env.DB, {
      get(db, key) {
        if (key === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            await change();
            return db.batch(statements);
          };
        }
        const value: unknown = Reflect.get(db, key);
        return typeof value === "function" ? (value.bind(db) as unknown) : value;
      },
    });

  it("checks the attempt and the submission again in the transaction", async () => {
    await putSubmission(first);
    const [same, other] = [await attempt("att_1"), await attempt("att_1", "CANDIDATE")];
    const store = (body: Body) => async () => { await verificationOf(post(body)); };
    await verificationOf(post(same, { bindings: { DB: racing(store(same)) } }), 200);

    const [second, conflicting] = [await attempt("att_2"), await attempt("att_2", "CANDIDATE")];
    await refused(post(second, { bindings: { DB: racing(store(conflicting)) } }), 409, "conflicting_retry");
    await refused(post(other), 409, "conflicting_retry");

    const third = await attempt("att_3");
    await refused(
      post(third, { bindings: { DB: racing(() => setStatus("withdrawn")) } }), 409, "submission_closed",
    );
    await setStatus("pending");
    await refused(
      post(third, { bindings: { DB: racing(() => putSubmission({ ...first, revision: 2 })) } }), 409, "stale_revision",
    );
    expect(await count()).toBe(2);
  });
});

describe("access", () => {
  it("needs a bearer token and never takes a session", async () => {
    await putSubmission(first);
    await addAdmin(1);
    const token = await signIn(1);
    const body = await bodyOf("first");
    for (const Authorization of ["", "Bearer", "Bearer ", `Basic ${TOKEN}`, TOKEN, `Bearer ${TOKEN} x`]) {
      const answer = await post(body, { headers: { Authorization } });
      expect(answer.headers.get("WWW-Authenticate"), Authorization).toBe("Bearer");
      await refused(Promise.resolve(answer), 401, "unauthenticated");
    }
    await refused(send(PATH, { method: "POST", token, json: body, bindings }), 401, "unauthenticated");
    await refused(post(body, { token, headers: { Authorization: "Bearer wrong" } }), 403, "forbidden");
    await refused(post(body, { headers: { Authorization: `Bearer ${token}` } }), 403, "forbidden");
    expect(await count()).toBe(0);
  });

  it("refuses everybody if no token is configured", async () => {
    for (const VERIFICATION_INGEST_TOKENS of [undefined, "", " , ,"]) {
      await refused(post({}, { bindings: { VERIFICATION_INGEST_TOKENS } }), 403, "forbidden");
    }
  });

  it("takes each of several tokens, with or without an Origin", async () => {
    await putSubmission(first);
    const rotating = { VERIFICATION_INGEST_TOKENS: `${TOKEN}, test-token-2` };
    const headers = { Authorization: "Bearer test-token-2" };
    await verificationOf(post(await attempt("att_1"), { bindings: rotating, headers }));
    await verificationOf(post(await attempt("att_2"), { bindings: rotating, origin: "https://flow.test" }));
    await refused(post({}, { headers }), 403, "forbidden");
    await refused(
      post({}, { bindings: rotating, headers: { Authorization: `Bearer ${TOKEN}, test-token-2` } }), 401, "unauthenticated",
    );
  });

  it.each(["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"])("refuses %s", async (method) => {
    const answer = await send(PATH, { method, bindings, headers: { Authorization: `Bearer ${TOKEN}` } });
    expect([answer.status, answer.headers.get("Allow")]).toEqual([405, "POST"]);
  });

  it("gives publishers no way to state a result", async () => {
    const token = await signIn(1);
    for (const key of ["verification", "verification_report"]) {
      const json = { app: exampleManifest(), [key]: { outcome: "passed" } };
      await refused(send("/api/v1/submissions", { method: "POST", token, json }), 422, "invalid_submission");
      const app = { ...exampleManifest(), [key]: { outcome: "passed" } };
      await refused(send("/api/v1/submissions", { method: "POST", token, json: { app } }), 422, "invalid_manifest");
    }
  });
});

describe("requests", () => {
  it("refuses incomplete, mistyped and unknown fields", async () => {
    await putSubmission(first);
    const body = await bodyOf("first");
    for (const key of Object.keys(body)) {
      await refused(post({ ...body, [key]: undefined }), 422, "invalid_request");
      await refused(post({ ...body, [key]: "" }), 422, "invalid_request");
      await refused(post({ ...body, [key]: null }), 422, "invalid_request");
    }
    for (const expected_revision of [0, -1, 1.5, "1", 2 ** 32]) {
      await refused(post({ ...body, expected_revision }), 422, "invalid_request");
    }
    const digest = body.report_digest as string;
    for (const report_digest of [digest.toUpperCase(), digest.slice(7), `${digest}\n`]) {
      await refused(post({ ...body, report_digest }), 422, "invalid_request");
    }
    const report = body.report as string;
    for (const value of [`${report}*`, `${report}====`, ` ${report}`, "=", "A", [report]]) {
      await refused(post({ ...body, report: value }), 422, "invalid_request");
    }
    await refused(post({ ...body, run_id: "\ud800" }), 422, "invalid_request");
    await refused(post({ ...body, extra: 1 }), 422, "invalid_request");
    for (const value of [[], null, "x"]) await refused(post(value), 422, "invalid_request");
    for (const text of ["{", "", `\ufeff${JSON.stringify(body)}`]) {
      await refused(post(undefined, { body: text }), 422, "invalid_request");
    }
    expect(await count()).toBe(0);
  });

  it("refuses a body over 2 MiB", async () => {
    await refused(post(undefined, { body: " ".repeat(2 * MIB + 1) }), 413, "body_too_large");
  });

  it("takes evidence only in a configured store", async () => {
    await putSubmission(first);
    const stored = (store: string) =>
      withReport((report: { evidence?: { object: Body }[] }) => {
        for (const { object } of report.evidence ?? []) object.store = store;
      });
    for (const store of ["elsewhere", "", "https://evidence.test/bucket"]) {
      // A URL is no store, not even if somebody configures it as one.
      const VERIFICATION_EVIDENCE_STORES = store === "elsewhere" ? VECTOR_STORE : `${VECTOR_STORE},${store}`;
      await refused(post(await stored(store), { bindings: { VERIFICATION_EVIDENCE_STORES } }), 422, "invalid_report");
    }
    const body = await bodyOf("first");
    await refused(post(body, { bindings: { VERIFICATION_EVIDENCE_STORES: undefined } }), 422, "invalid_report");
    await verificationOf(post(body, { bindings: { VERIFICATION_EVIDENCE_STORES: `other, ${VECTOR_STORE}` } }));
  });

  it("takes no new report while the trusted suites are misconfigured", async () => {
    await putSubmission(first);
    const body = await bodyOf("first");
    await refused(post(body, { bindings: { VERIFICATION_TRUSTED_SUITES_JSON: undefined } }), 422, "invalid_report");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await refused(post(body, { bindings: { VERIFICATION_TRUSTED_SUITES_JSON: "[{}]" } }), 503, "verification_unavailable");
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
    expect(await count()).toBe(0);
  });

  it("refuses a local build as the subject of a submission", async () => {
    await putSubmission(first);
    const body = await withReport((report: { subject?: Body }) => {
      const subject = report.subject ?? {};
      delete subject.image;
      subject.bundle_digest = subject.manifest_digest;
    });
    await refused(post(body), 422, "subject_mismatch");
  });
});
