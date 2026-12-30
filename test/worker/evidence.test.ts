// SPDX-License-Identifier: Apache-2.0
// Bound evidence, from handing it in to the link.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  boundVectors, type LinkStep, type PostStep, type VectorBinding, type VectorRequest,
} from "../fixtures/bound-evidence-vectors";
import { VECTOR_STORE } from "../fixtures/verification-vectors";
import { addAdmin, send, signIn } from "./client";
import {
  base64, bindings, digestOf, padded, post, putSubmission, racing, refused, storedManifest, verificationOf, type Verification,
} from "./ingest";

const OWNER = 1;
const ADMIN = 2;
const NEW_OWNER = 3;
const SECRET = "test-secret-access-key";
const ENDPOINT = "https://account.storage.test";
const signing = {
  [VECTOR_STORE]: { endpoint: ENDPOINT, bucket: "evidence-bucket", access_key_id: "test-key-id", secret_access_key: SECRET },
};
const signingConfig = (config: unknown): Partial<Cloudflare.Env> => ({
  VERIFICATION_EVIDENCE_SIGNING_CONFIG_JSON: typeof config === "string" ? config : JSON.stringify(config),
});
const linkBindings = { ...bindings, ...signingConfig(signing) };

const { steps, submissions } = boundVectors;
const allSubmissions = [...submissions, ...steps.flatMap((step) => ("submission" in step ? [step.submission] : []))];
const encode = (text: string) => new TextEncoder().encode(text);

/** The HTTP body of a step, as the description of the vectors says. */
async function stepBody(step: PostStep): Promise<Uint8Array<ArrayBuffer>> {
  const request: VectorRequest = { ...step.request };
  let text = boundVectors.report_texts[step.report_text] ?? "";
  text = text.replaceAll("{attempt_id}", step.report_attempt ?? request.attempt_id);
  for (const submission of allSubmissions) {
    text = text.replaceAll(await digestOf(submission.manifest), await digestOf(storedManifest(submission)));
  }
  if (step.repeat) {
    const { count, after, report, bound_evidence } = step.repeat;
    expect(text.split(after)).toHaveLength(2);
    const numbers = Array.from({ length: count }, (_, n) => String(n));
    text = text.replace(after, () => after + numbers.map((n) => report.replaceAll("{n}", n)).join(""));
    const binding = JSON.stringify(bound_evidence);
    request.bound_evidence = [
      ...(request.bound_evidence ?? []),
      ...numbers.map((n) => JSON.parse(binding.replaceAll("{n}", n)) as VectorBinding),
    ];
  }
  const report = padded(encode(text), step.report_size ?? encode(text).length);
  const body = encode(JSON.stringify({ ...request, report_digest: await digestOf(report), report: base64(report) }));
  expect(body.length, step.id).toBeGreaterThanOrEqual(step.min_body_size ?? 0);
  return padded(body, step.body_size ?? body.length);
}

const stepOf = (id: string) => steps.find((step) => step.id === id) as PostStep;
const jsonOf = async (id: string) => JSON.parse(new TextDecoder().decode(await stepBody(stepOf(id)))) as VectorRequest;
const handIn = async (id: string) => verificationOf(post(undefined, { body: await stepBody(stepOf(id)) }));

const askLink = (token: string, id: string, evidence = "ev-0", more: Partial<Cloudflare.Env> = {}) =>
  send(`/api/v1/verifications/${id}/evidence/${evidence}/url`, {
    method: "POST", token, bindings: { ...linkBindings, ...more },
  });

const count = (table: string) => env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>("n");
const counts = async () => [await count("verification_records"), await count("verification_evidence_bindings")];

let logs: MockInstance[];
beforeEach(async () => {
  logs = (["debug", "error", "info", "log", "warn"] as const).map((name) =>
    vi.spyOn(console, name).mockImplementation(() => undefined));
  for (const submission of submissions) await putSubmission(submission);
  await addAdmin(ADMIN);
});

/** Everything that was logged, with the messages of errors. */
const logged = () =>
  logs.flatMap(({ mock }) => mock.calls.flat() as unknown[])
    .map((value) => (value instanceof Error ? `${value.message} ${String(value.stack)}` : JSON.stringify(value)))
    .join("\n");

afterEach(() => {
  const text = logged();
  vi.restoreAllMocks();
  for (const secret of [SECRET, "test-key-id", "X-Amz-", ENDPOINT]) expect(text).not.toContain(secret);
});

describe("contract vectors", () => {
  it("answers every step as Proto demands", async () => {
    const token = await signIn(OWNER);
    const ids = new Map<string, Verification>();
    const handInStep = async (step: PostStep) => {
      const before = await count("verification_records");
      const response = await post(undefined, { body: await stepBody(step) });
      const json = await response.json<{ code?: string; verification?: Verification }>();
      expect([step.id, response.status, json.code], JSON.stringify(json)).toEqual([step.id, step.status, step.code]);
      const after = (before ?? 0) + (step.status === 201 ? 1 : 0);
      expect(await counts(), step.id).toEqual([after, after]);
      if (!json.verification) return;
      if (step.status === 201) ids.set(step.request.attempt_id, json.verification);
      expect(json.verification, step.id).toEqual(ids.get(step.request.attempt_id));
    };
    const link = async (step: LinkStep) => {
      const id = ids.get(step.link.attempt_id)?.id ?? "ver_none";
      const response = await askLink(token, id, step.link.evidence_id);
      const json = await response.json<{ code?: string; url: string }>();
      expect([step.id, response.status, json.code]).toEqual([step.id, step.status, step.code]);
      if (!step.object) return;
      const { store, key, ...measured } = step.object;
      expect(json).toMatchObject(measured);
      expect([store, json.url.split("?")[0]]).toEqual([VECTOR_STORE, `${ENDPOINT}/evidence-bucket/${key}`]);
    };
    for (const step of steps) {
      if ("submission" in step) await putSubmission(step.submission);
      else if ("link" in step) await link(step);
      else await handInStep(step);
    }
    expect(steps).toHaveLength(64);
    const { bindings_json } = await env.DB.prepare(
      "SELECT bindings_json FROM verification_evidence_bindings WHERE verification_id = ?",
    ).bind(ids.get("att_8")?.id).first<{ bindings_json: string }>() ?? { bindings_json: "" };
    expect(JSON.parse(bindings_json)).toHaveLength(4003);
  });

  it("refuses an envelope over the limit whatever Content-Length says", async () => {
    const body = await stepBody(stepOf("envelope-over-limit"));
    expect(body).toHaveLength(boundVectors.limits.envelope + 1);
    for (const length of ["1", "0", String(boundVectors.limits.envelope)]) {
      await refused(post(undefined, { body, headers: { "Content-Length": length } }), 413, "too_large");
    }
    expect(await counts()).toEqual([0, 0]);
  });
});

describe("bound_evidence", () => {
  it("is refused if it is malformed", async () => {
    const request = await jsonOf("bound");
    const [first, ...others] = request.bound_evidence as [VectorBinding, ...VectorBinding[]];
    const isInvalid = async (bound_evidence: unknown) => {
      const response = post({ ...request, bound_evidence });
      await refused(response, 422, "invalid_request");
    };
    for (const value of [null, {}, "x", 1, [null], ["x"], [[]], [{}]]) await isInvalid(value);
    for (const key of Object.keys(first)) {
      await isInvalid([{ ...first, [key]: undefined }, ...others]);
      for (const value of [null, 1.5, "\ud800", [], {}]) await isInvalid([...others, { ...first, [key]: value }]);
      // The vectors have an empty ID as a mismatch.
      if (key !== "evidence_id") await isInvalid([{ ...first, [key]: "" }]);
    }
    await isInvalid([{ ...first, extra: "x" }]);
    await isInvalid([{ ...first, evidenceId: "ev-0", evidence_id: undefined }]);
    for (const digest of [first.digest.toUpperCase(), first.digest.slice(7), `${first.digest}\n`]) {
      await isInvalid([{ ...first, digest }]);
    }
    for (const size_bytes of [0, -1, 2 ** 53, "0", "-1", "+1", "01", "1.0", "1e3", " 1", "18446744073709551616"]) {
      await isInvalid([{ ...first, size_bytes }]);
    }
    expect(await counts()).toEqual([0, 0]);
  });

  it("takes a size as a number too, and the greatest uint64", async () => {
    const request = await jsonOf("bound");
    const bound = request.bound_evidence ?? [];
    await refused(
      post({ ...request, bound_evidence: bound.map((item) => ({ ...item, size_bytes: "18446744073709551615" })) }),
      422, "evidence_mismatch",
    );
    const asNumbers = bound.map((item) => ({ ...item, size_bytes: Number(item.size_bytes) }));
    const { id } = await verificationOf(post({ ...request, bound_evidence: asNumbers }));
    expect((await verificationOf(post(request), 200)).id).toBe(id);
  });

  it("is stored sorted, with its digest", async () => {
    const { id, created_at } = await handIn("new-reversed");
    const bound = [...(stepOf("new-reversed").request.bound_evidence ?? [])].reverse();
    const bindings_json = JSON.stringify(bound);
    expect(await env.DB.prepare("SELECT * FROM verification_evidence_bindings").first()).toEqual({
      verification_id: id, bindings_json, bindings_digest: (await digestOf(bindings_json)).slice(7), created_at,
    });
  });

  it("is append-only", async () => {
    await handIn("bound");
    await expect(env.DB.exec("UPDATE verification_evidence_bindings SET bindings_json = '[]'")).rejects.toThrow(/append-only/);
    await expect(env.DB.exec("DELETE FROM verification_evidence_bindings")).rejects.toThrow(/append-only/);
    expect(await counts()).toEqual([1, 1]);
  });

  it("stays that of the first of two simultaneous requests", async () => {
    const request = await jsonOf("bound");
    const unbound = { ...request, bound_evidence: [] };
    const first = (json: unknown) => ({ bindings: { DB: racing(async () => { await verificationOf(post(json)); }) } });
    await refused(post(request, first(unbound)), 409, "conflicting_retry");
    expect(await env.DB.prepare("SELECT bindings_json FROM verification_evidence_bindings").first("bindings_json")).toBe("[]");
    expect(await counts()).toEqual([1, 1]);
  });

  it("counts a record from before the table as unbound", async () => {
    const request = await jsonOf("omitted");
    const { id } = await verificationOf(post(request));
    await env.DB.exec("DROP TRIGGER verification_evidence_bindings_no_delete");
    await env.DB.exec("DELETE FROM verification_evidence_bindings");
    expect((await verificationOf(post(request), 200)).id).toBe(id);
    expect((await verificationOf(post({ ...request, bound_evidence: [] }), 200)).id).toBe(id);
    await refused(post(await jsonOf("backfill")), 409, "conflicting_retry");
    await refused(askLink(await signIn(OWNER), id), 409, "evidence_unavailable");
    expect(await counts()).toEqual([1, 0]);
  });
});

describe("links", () => {
  it("are for the owner and admins, for 5 minutes", async () => {
    const { id } = await handIn("bound");
    const [wanted] = stepOf("bound").request.bound_evidence ?? [];
    for (const user of [OWNER, ADMIN]) {
      const before = Math.floor(Date.now() / 1000) * 1000;
      const response = await askLink(await signIn(user), id);
      const after = Date.now();
      const { url, expires_at, ...rest } = await response.json<{ url: string; expires_at: string }>();
      expect([response.status, response.headers.get("Cache-Control")]).toEqual([200, "no-store"]);
      expect(rest).toEqual({ media_type: wanted?.media_type, size_bytes: wanted?.size_bytes, digest: wanted?.digest });
      expect(Date.parse(expires_at)).toBeGreaterThanOrEqual(before + 300_000);
      expect(Date.parse(expires_at)).toBeLessThanOrEqual(after + 300_000);
      const { origin, pathname, searchParams } = new URL(url);
      expect(origin + pathname).toBe(`${ENDPOINT}/evidence-bucket/${wanted?.key ?? ""}`);
      expect(searchParams.get("X-Amz-Expires")).toBe("300");
      expect(url).not.toContain(SECRET);
      // Nothing of it is kept.
      const { results } = await env.DB.prepare("SELECT bindings_json, report_json FROM verification_evidence_bindings, verification_records").all();
      expect(JSON.stringify(results)).not.toContain("X-Amz-");
    }
    await refused(askLink(await signIn(NEW_OWNER), id), 404, "not_found");
    expect(logged()).toBe("");
  });

  it("follow a transfer of the app", async () => {
    const { id } = await handIn("bound");
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO apps (id, owner_github_id, owner_github_login, manifest_json, category, label, tagline,
           description, status, published_revision_id, created_at, updated_at)
         VALUES ('sub_1', ?, 'x', '{}', 'c', 'l', 't', 'd', 'published', 'rev_sub_1_1', 'x', 'x')`,
      ).bind(OWNER),
      env.DB.prepare("UPDATE submissions SET status = 'approved' WHERE id = 'sub_1'"),
    ]);
    const [owner, newOwner] = [await signIn(OWNER), await signIn(NEW_OWNER)];
    expect((await askLink(owner, id)).status).toBe(200);
    await env.DB.prepare("UPDATE apps SET owner_github_id = ?").bind(NEW_OWNER).run();
    await refused(askLink(owner, id), 404, "not_found");
    expect((await askLink(newOwner, id)).status).toBe(200);
  });

  it("need a binding that is still exactly what the report has", async () => {
    const { id } = await handIn("bound");
    const token = await signIn(OWNER);
    const bound = stepOf("bound").request.bound_evidence as [VectorBinding, ...VectorBinding[]];
    const [first, ...others] = bound;
    await env.DB.exec("DROP TRIGGER verification_evidence_bindings_no_update");
    const store = (json: unknown) =>
      env.DB.prepare("UPDATE verification_evidence_bindings SET bindings_json = ?")
        .bind(typeof json === "string" ? json : JSON.stringify(json)).run();
    const changes: Partial<VectorBinding>[] = [
      { evidence_id: "ev-9" }, { store: "other" }, { key: others[0]?.key }, { digest: others[0]?.digest },
      { size_bytes: "48214" }, { media_type: "image/jpeg" },
    ];
    for (const json of [...changes.map((change) => [{ ...first, ...change }, ...others]), others, [first, ...bound], [], {}, "", "["]) {
      await store(json);
      await refused(askLink(token, id), 409, "evidence_unavailable");
    }
    await store(bound);
    expect((await askLink(token, id)).status).toBe(200);
  });

  it("need a valid configuration of the store", async () => {
    const { id } = await handIn("bound");
    const token = await signIn(OWNER);
    const store = signing[VECTOR_STORE];
    for (const more of [
      { VERIFICATION_EVIDENCE_SIGNING_CONFIG_JSON: undefined },
      signingConfig(""),
      signingConfig(`{"${VECTOR_STORE}": "${SECRET}`),
      signingConfig([store]),
      signingConfig({ other: store }),
      signingConfig({ [VECTOR_STORE]: { ...store, endpoint: "http://account.storage.test" } }),
      signingConfig({ [VECTOR_STORE]: { ...store, secret_access_key: undefined } }),
      { VERIFICATION_EVIDENCE_STORES: undefined },
      { VERIFICATION_EVIDENCE_STORES: "other" },
    ]) {
      await refused(askLink(token, id, "ev-0", more), 409, "evidence_unavailable");
    }
    // A wrong entry of another store changes nothing.
    expect((await askLink(token, id, "ev-0", signingConfig({ ...signing, other: {} }))).status).toBe(200);
  });
});
