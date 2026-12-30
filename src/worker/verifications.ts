// SPDX-License-Identifier: Apache-2.0
// POST /api/v1/verifications: takes the verification reports of submissions from
// the service that coordinated the run. The checks and their order are those of
// workfort/armory/v1/verification.proto.
import { IngestVerificationResponseSchema, ShellChannel, VerificationOutcome } from "@workfort/proto";
import { readAtMost } from "./body";
import {
  canonicalBindings, evidenceBindings, readBindings, reportBindings, UNBOUND, type EvidenceBindings,
} from "./evidence-bindings";
import { errorResponse, methodNotAllowed, noStore, notFound, type ProblemErrorInit } from "./responses";
import { RECORD_COLUMNS, verificationRecord, type RecordRow } from "./verification-reads";
import {
  compareBytes, latestFirst, publicEntry, publicFacts, selectPublic, type PublicRow,
} from "./verification-records";
import {
  configList, DIGEST, evidenceStores, readReport, REPORT_TYPE, trustedSuites, type ReadReport, type Trust,
} from "./verification-report";
import { JSON_TYPE, messageJson, sha256Hex } from "./wire";

export const VERIFICATIONS_PATH = "/api/v1/verifications";

/** Of the decoded report. */
const REPORT_MAX = 1024 * 1024;
/** Of the HTTP body, which also has the bound evidence. */
const BODY_MAX = 4 * 1024 * 1024;
const UINT32_MAX = 0xffff_ffff;

const sha256 = (text: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));

/** Returns the refusal, if any. A session cookie never counts. */
async function refuseCaller(request: Request, env: Cloudflare.Env): Promise<Response | undefined> {
  const token = /^Bearer +([\w.~+/-]+=*)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (token === undefined) {
    return errorResponse(401, "unauthenticated", "a bearer token is required", {
      headers: { "WWW-Authenticate": "Bearer" },
    });
  }
  // Hashed, so that all have the same length, and compared with every token, so
  // that the time doesn't tell which one was close.
  const given = await sha256(token);
  let allowed = false;
  for (const known of await Promise.all(configList(env.VERIFICATION_INGEST_TOKENS).map(sha256))) {
    if (crypto.subtle.timingSafeEqual(given, known)) allowed = true;
  }
  return allowed ? undefined : errorResponse(403, "forbidden", "the token may not hand in verifications");
}

export interface Ingest {
  submission_id: string;
  expected_revision: number;
  run_id: string;
  attempt_id: string;
  report_type: string;
  report_digest: string;
  report: Uint8Array<ArrayBuffer>;
  bindings: EvidenceBindings;
}

const TEXT_FIELDS = ["submission_id", "run_id", "attempt_id", "report_type", "report_digest"] as const;
const FIELDS: readonly string[] = [...TEXT_FIELDS, "expected_revision", "report", "bound_evidence"];

/** The bytes of padded standard base64, if there are 1 to REPORT_MAX of them. */
function decodeReport(value: unknown): Uint8Array<ArrayBuffer> | undefined {
  if (typeof value !== "string" || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return undefined;
  const bytes = Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  return bytes.length >= 1 && bytes.length <= REPORT_MAX ? bytes : undefined;
}

const invalidRequest = (detail: string, errors?: ProblemErrorInit[]) =>
  errorResponse(422, "invalid_request", detail, { errors });

async function readIngest(request: Request): Promise<Ingest | Response> {
  const body = await readAtMost(request, BODY_MAX);
  if (!body) return errorResponse(413, "too_large", `the body must be at most ${String(BODY_MAX)} bytes`);
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body));
  } catch {
    return invalidRequest("the body must be JSON in UTF-8");
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return invalidRequest("the body must be a JSON object");
  }
  const input = json as Record<string, unknown>;
  const errors: ProblemErrorInit[] = [];
  if (Object.keys(input).some((key) => !FIELDS.includes(key))) {
    errors.push({ location: "body", message: `must have no keys other than ${FIELDS.join(", ")}` });
  }
  for (const key of TEXT_FIELDS) {
    const value = input[key];
    if (typeof value !== "string" || value === "" || !value.isWellFormed()) {
      errors.push({ location: `body.${key}`, message: "must be a text that is not empty" });
    }
  }
  const revision = input.expected_revision;
  if (!Number.isInteger(revision) || (revision as number) < 1 || (revision as number) > UINT32_MAX) {
    errors.push({ location: "body.expected_revision", message: "must be a positive 32-bit integer" });
  }
  const report = decodeReport(input.report);
  if (!report) {
    errors.push({ location: "body.report", message: `must be base64 of 1 to ${String(REPORT_MAX)} bytes` });
  }
  const digest = input.report_digest;
  if (typeof digest === "string" && digest !== "") {
    if (!DIGEST.test(digest)) {
      errors.push({ location: "body.report_digest", message: `must match ${DIGEST.source}` });
    } else if (report && digest !== `sha256:${await sha256Hex(report)}`) {
      errors.push({ location: "body.report_digest", message: "is not the digest of the report" });
    }
  }
  const bound = readBindings(input.bound_evidence);
  if (!Array.isArray(bound)) errors.push(bound);
  if (!report || !Array.isArray(bound) || errors.length > 0) return invalidRequest("the request is not valid", errors);
  const { submission_id, expected_revision, run_id, attempt_id, report_type, report_digest } = input as unknown as Ingest;
  const bindings = await evidenceBindings(bound);
  return { submission_id, expected_revision, run_id, attempt_id, report_type, report_digest, report, bindings };
}

/** With null for a record from before there were bindings. */
type StoredRow = RecordRow & { bindings_digest: string | null };

const selectRecord = (env: Cloudflare.Env, { run_id, attempt_id }: Ingest) =>
  env.DB.prepare(
    `SELECT ${RECORD_COLUMNS}, b.bindings_digest FROM verification_records AS v
     LEFT JOIN verification_evidence_bindings AS b ON b.verification_id = v.id
     WHERE v.run_id = ? AND v.attempt_id = ?`,
  ).bind(run_id, attempt_id);

function recordResponse(row: RecordRow, status: 200 | 201): Response {
  const body = messageJson(IngestVerificationResponseSchema, { verification: verificationRecord(row) });
  return new Response(body, { status, headers: { "Content-Type": JSON_TYPE } });
}

/**
 * The answer if the attempt already has a record. The digests stand for the bytes of
 * the report and for the bindings in any order.
 */
const retryResponse = (row: StoredRow, ingest: Ingest): Response =>
  row.submission_id === ingest.submission_id &&
  row.revision === ingest.expected_revision &&
  row.report_type === ingest.report_type &&
  row.report_digest === ingest.report_digest &&
  (row.bindings_digest === null ? ingest.bindings.json === UNBOUND : row.bindings_digest === ingest.bindings.digest)
    ? recordResponse(row, 200)
    : errorResponse(409, "conflicting_retry", "this attempt already has another record");

interface SubmissionState {
  status: string;
  latest_revision: number;
  revision_id: string;
  manifest_json: string;
}

const selectState = (env: Cloudflare.Env, id: string) =>
  env.DB.prepare(
    `SELECT s.status, s.latest_revision, r.id AS revision_id, r.manifest_json
     FROM submissions AS s
     JOIN submission_revisions AS r ON r.submission_id = s.id AND r.revision_number = s.latest_revision
     WHERE s.id = ?`,
  ).bind(id);

/** Why the submission takes no result for the revision, if so. */
function refuseState(state: SubmissionState | null | undefined, ingest: Ingest): Response | undefined {
  if (!state) return notFound();
  if (state.latest_revision !== ingest.expected_revision) {
    return errorResponse(409, "stale_revision", `the latest revision is ${String(state.latest_revision)}`);
  }
  // An approved submission is tested again with each new version of Scope.
  return state.status === "pending" || state.status === "approved"
    ? undefined
    : errorResponse(409, "submission_closed", `the submission is ${state.status}`);
}

const OUTCOMES: Partial<Record<VerificationOutcome, string>> = {
  [VerificationOutcome.PASSED]: "passed",
  [VerificationOutcome.FAILED]: "failed",
  [VerificationOutcome.INCONCLUSIVE]: "inconclusive",
};
const CHANNELS: Partial<Record<ShellChannel, string>> = {
  [ShellChannel.STABLE]: "stable",
  [ShellChannel.CANDIDATE]: "candidate",
};

/**
 * What decides whether a stable record of the revision changes the catalog: whether
 * the revision is published, and the platform manifest's latest stable record. As
 * SQL with the revision's ID, and the manifest's digest as a parameter.
 */
const catalogState = (revisionId: string) => `json_array(
  EXISTS (SELECT 1 FROM apps WHERE published_revision_id = ${revisionId} AND status = 'published'),
  (SELECT o.id FROM verification_records AS o
   WHERE o.submission_revision_id = ${revisionId} AND o.shell_channel = 'stable' AND o.platform_manifest_digest = ?
   ORDER BY ${latestFirst("o")} LIMIT 1))`;

/** Whether storing a record changes CatalogVerificationCompatibility, and the state that this is true for. */
async function catalogChange(env: Cloudflare.Env, record: PublicRow, digest: string, trust: Trust) {
  // One statement, so that the state is that of the row.
  const current = await env.DB.prepare(
    `SELECT ${catalogState("?")} AS state, latest.* FROM (SELECT 1) LEFT JOIN (
       ${selectPublic("l.submission_revision_id = ? AND l.platform_manifest_digest = ?")}) AS latest`,
  )
    .bind(record.revision_id, record.revision_id, digest, record.revision_id, digest)
    .first<{ state: string } & { [Key in keyof PublicRow]: PublicRow[Key] | null }>();
  if (!current) throw new Error("the state of the catalog could not be read");
  const { state, ...latest } = current;
  const [published] = JSON.parse(state) as [number, string | null];
  if (!published) return { state, changed: false };
  const before = latest.id === null ? undefined : (latest as PublicRow);
  const isLatest =
    !before ||
    (Date.parse(record.created_at) - Date.parse(before.created_at) || compareBytes(record.id, before.id)) > 0;
  const entry = (row: PublicRow | undefined) => JSON.stringify(row && publicEntry(row, trust.suites));
  // The other platform manifests keep their entries.
  return { state, changed: isLatest && entry(before) !== entry(record) };
}

/** How often to try again if the catalog changes between the reading and the transaction. */
const STORE_TRIES = 5;

export async function store(
  env: Cloudflare.Env,
  ingest: Ingest,
  { report, text }: ReadReport,
  trust: Trust,
): Promise<Response> {
  for (let tries = 0; tries < STORE_TRIES; tries++) {
    const response = await tryStore(env, ingest, { report, text }, trust);
    if (response) return response;
  }
  throw new Error("the verification was neither stored nor refused");
}

/** Returns nothing if the catalog changed meanwhile, so that it has to be tried again. */
async function tryStore(
  env: Cloudflare.Env,
  ingest: Ingest,
  { report, text }: ReadReport,
  trust: Trust,
): Promise<Response | undefined> {
  const state = await selectState(env, ingest.submission_id).first<SubmissionState>();
  const refusal = refuseState(state, ingest);
  if (refusal) return refusal;

  const { subject, verifier } = report;
  const image = subject?.artifact.case === "image" ? subject.artifact.value : undefined;
  const manifestJson = state?.manifest_json ?? "";
  const { container } = JSON.parse(manifestJson) as { container?: { image?: string } };
  const published = container?.image?.split("@")[1];
  if (
    !image ||
    published !== (image.indexDigest ?? image.platformManifestDigest) ||
    subject?.manifestDigest !== `sha256:${await sha256Hex(manifestJson)}`
  ) {
    return errorResponse(422, "subject_mismatch", "the report is about another image or manifest than the revision");
  }

  const id = `ver_${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const outcome = OUTCOMES[report.outcome] ?? null;
  const channel = CHANNELS[verifier?.shellChannel ?? ShellChannel.UNSPECIFIED] ?? null;
  // A candidate shell never changes the catalog.
  const catalog =
    channel === "stable"
      ? await catalogChange(
          env,
          {
            id,
            revision_id: state?.revision_id ?? "",
            platform: image.platform,
            outcome: outcome ?? "",
            shell_version: verifier?.shellVersion ?? "",
            suite_version: verifier?.suiteVersion ?? "",
            suite_digest: verifier?.suiteDigest ?? "",
            created_at: now,
            facts: publicFacts(report),
          },
          image.platformManifestDigest,
          trust,
        )
      : undefined;

  // One batch is one transaction. The insert checks the submission and the catalog
  // again, because they can have changed since they were read. A revision itself
  // never changes.
  const [inserted, , , record, current] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO verification_records (id, submission_id, submission_revision_id, revision, run_id,
         attempt_id, report_type, report_digest, outcome, shell_channel, shell_version, shell_digest,
         suite_version, suite_digest, verifier_image_digest, index_digest, platform_manifest_digest,
         platform, manifest_digest, journeys_digest, fixtures_digest, report_json, created_at)
       SELECT ?, s.id, r.id, r.revision_number, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       FROM submissions AS s
       JOIN submission_revisions AS r ON r.submission_id = s.id AND r.revision_number = s.latest_revision
       WHERE s.id = ? AND r.id = ? AND s.latest_revision = ? AND s.status IN ('pending', 'approved')
         AND ${catalogState("r.id")} = coalesce(?, ${catalogState("r.id")})
       ON CONFLICT (run_id, attempt_id) DO NOTHING`,
    ).bind(
      id, ingest.run_id, ingest.attempt_id, ingest.report_type, ingest.report_digest, outcome, channel,
      verifier?.shellVersion ?? null, verifier?.shellDigest ?? null, verifier?.suiteVersion ?? null,
      verifier?.suiteDigest ?? null, verifier?.verifierImageDigest ?? null, image.indexDigest ?? null,
      image.platformManifestDigest, image.platform, subject.manifestDigest, subject.journeysDigest ?? null,
      subject.fixturesDigest ?? null, text, now,
      ingest.submission_id, state?.revision_id ?? null, ingest.expected_revision,
      image.platformManifestDigest, catalog?.state ?? null, image.platformManifestDigest,
    ),
    // This and the next only if the record was stored just now.
    env.DB.prepare(
      `INSERT INTO verification_evidence_bindings (verification_id, bindings_json, bindings_digest, created_at)
       SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM verification_records WHERE id = ?1)
       ON CONFLICT (verification_id) DO NOTHING`,
    ).bind(id, ingest.bindings.json, ingest.bindings.digest, now),
    env.DB.prepare(
      `UPDATE catalog_meta SET version = version + 1, updated_at = ?
       WHERE id = 1 AND ? AND EXISTS (SELECT 1 FROM verification_records WHERE id = ?)`,
    ).bind(now, catalog?.changed ? 1 : 0, id),
    selectRecord(env, ingest),
    selectState(env, ingest.submission_id),
  ]);
  const row = record?.results[0] as StoredRow | undefined;
  if (row) return inserted?.meta.changes === 1 ? recordResponse(row, 201) : retryResponse(row, ingest);
  return refuseState(current?.results[0] as SubmissionState | undefined, ingest);
}

async function ingestVerification(request: Request, env: Cloudflare.Env): Promise<Response> {
  const refused = await refuseCaller(request, env);
  if (refused) return refused;
  const ingest = await readIngest(request);
  if (ingest instanceof Response) return ingest;

  const existing = await selectRecord(env, ingest).first<StoredRow>();
  if (existing) return retryResponse(existing, ingest);

  if (ingest.report_type !== REPORT_TYPE) {
    return errorResponse(422, "unsupported_report", `report_type must be ${REPORT_TYPE}`);
  }

  let trust: Trust;
  try {
    trust = {
      suites: trustedSuites(env.VERIFICATION_TRUSTED_SUITES_JSON),
      stores: evidenceStores(env.VERIFICATION_EVIDENCE_STORES),
    };
  } catch (error) {
    // Not the report's fault, so the caller may try again once it is fixed.
    console.error("VERIFICATION_TRUSTED_SUITES_JSON is not valid", error);
    return errorResponse(503, "verification_unavailable", "verification is not set up correctly");
  }
  const read = readReport(ingest.report, trust);
  if ("problem" in read) return errorResponse(422, "invalid_report", read.problem);

  const { run, target } = read.report;
  if (
    run?.runId !== ingest.run_id ||
    run.attemptId !== ingest.attempt_id ||
    target?.kind !== "armory.submission" ||
    target.id !== ingest.submission_id ||
    target.revision !== ingest.expected_revision
  ) {
    return errorResponse(422, "binding_mismatch", "the report is for another run, attempt, submission or revision");
  }
  // The IDs in the report are unique, so this also finds one that is bound twice.
  const { json } = ingest.bindings;
  if (json !== UNBOUND && json !== canonicalBindings(reportBindings(read.report))) {
    return errorResponse(422, "evidence_mismatch", "bound_evidence is not exactly the evidence in the report");
  }
  return store(env, ingest, read, trust);
}

/**
 * Answers VERIFICATIONS_PATH, or returns undefined for any other. It is not in
 * privateApi, because its caller is a service: that has no Origin and no session.
 */
export async function verificationsApi(request: Request, env: Cloudflare.Env): Promise<Response | undefined> {
  if (new URL(request.url).pathname !== VERIFICATIONS_PATH) return undefined;
  if (request.method !== "POST") return methodNotAllowed("POST");
  return noStore(await ingestVerification(request, env));
}
