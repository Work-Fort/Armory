// SPDX-License-Identifier: Apache-2.0
// Reading verification results: "Reading results" in
// workfort/armory/v1/verification.proto has the routes, the checks and their order.
import {
  EvidenceDownloadUrlResponseSchema,
  GetVerificationResponseSchema,
  ListCandidateRegressionsResponseSchema,
  ListVerificationsResponseSchema,
} from "@workfort/proto";
import type { JsonValue } from "@bufbuild/protobuf";
import { isBound, reportBindings } from "./evidence-bindings";
import { signingStore, signLink } from "./evidence-signing";
import { errorResponse, notFound, type ProblemErrorInit } from "./responses";
import { requirePublisher, type User } from "./session";
import { APPS, type Kind } from "./submission-rules";
import { baselineOf, LATEST_CANDIDATES, latestFirst, readComparison, summaryJson } from "./verification-records";
import { evidenceStores, parseReport } from "./verification-report";
import { JSON_TYPE, messageJson, readPaging, sha256Hex } from "./wire";

const UINT32_MAX = 0xffff_ffff;

/**
 * Who may read the results of the submission `s` besides the admins, as SQL. A
 * transfer of an entry gives them to its new owner and takes them from the old one.
 */
export const resultsOwnerOf = ({ entries, key }: Kind) => `CASE s.status WHEN 'approved'
  THEN coalesce((SELECT a.owner_github_id FROM ${entries} AS a WHERE a.id = s.${key}), s.submitter_github_id)
  ELSE s.submitter_github_id END`;
export const RESULTS_OWNER = resultsOwnerOf(APPS);

export const mayRead = (user: User, owner: number) => user.isAdmin || user.id === owner;

export interface RecordRow {
  id: string;
  submission_id: string;
  revision: number;
  run_id: string;
  attempt_id: string;
  report_type: string;
  report_digest: string;
  outcome: string;
  shell_channel: string;
  created_at: string;
}

export const RECORD_COLUMNS = `v.id, v.submission_id, v.revision, v.run_id, v.attempt_id, v.report_type,
  v.report_digest, v.outcome, v.shell_channel, v.created_at`;

export const verificationRecord = (row: RecordRow) => ({
  id: row.id,
  submissionId: row.submission_id,
  revision: row.revision,
  runId: row.run_id,
  attemptId: row.attempt_id,
  reportType: row.report_type,
  reportDigest: row.report_digest,
  outcome: row.outcome,
  shellChannel: row.shell_channel,
  createdAt: row.created_at,
});

const jsonResponse = (body: string) => new Response(body, { headers: { "Content-Type": JSON_TYPE } });

/** The query of a list: every parameter is known, given once and not empty. */
function readQuery(params: URLSearchParams, known: readonly string[]) {
  const errors: ProblemErrorInit[] = [];
  for (const name of new Set(params.keys())) {
    const values = params.getAll(name);
    if (!known.includes(name)) errors.push({ location: `query.${name}`, message: "is not a known parameter" });
    else if (values.length > 1) errors.push({ location: `query.${name}`, message: "must be given only once" });
    else if (values[0] === "") errors.push({ location: `query.${name}`, message: "must not be empty" });
  }
  const paging = readPaging(params);
  errors.push(...paging.errors);
  return { page: paging.page, limit: paging.limit, errors };
}

const invalidQuery = (errors?: ProblemErrorInit[]) =>
  errorResponse(400, "invalid_query", "the query parameters are not valid", { errors });

/** The results of a submission, for a user who was let in. */
async function listVerifications(request: Request, env: Cloudflare.Env, user: User, id: string): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const { page, limit, errors } = readQuery(params, ["revision", "shell_channel", "page", "limit"]);
  const revision = params.get("revision");
  if (revision && !(/^[1-9]\d{0,9}$/.test(revision) && Number(revision) <= UINT32_MAX)) {
    errors.push({ location: "query.revision", message: "must be a positive 32-bit integer" });
  }
  const channel = params.get("shell_channel");
  if (channel && channel !== "stable" && channel !== "candidate") {
    errors.push({ location: "query.shell_channel", message: "must be stable or candidate" });
  }
  if (errors.length > 0) return invalidQuery(errors);

  const matching = `FROM verification_records AS v WHERE v.submission_id = ?1
    AND (?2 IS NULL OR v.revision = ?2) AND (?3 IS NULL OR v.shell_channel = ?3)`;
  const values = [id, revision === null ? null : Number(revision), channel];
  // One transaction, so that nobody gets results from after they lost their access.
  const [owned, counted, found] = await env.DB.batch([
    env.DB.prepare(`SELECT ${RESULTS_OWNER} AS owner FROM submissions AS s WHERE s.id = ?`).bind(id),
    env.DB.prepare(`SELECT count(*) AS total ${matching}`).bind(...values),
    env.DB.prepare(
      `SELECT ${RECORD_COLUMNS} ${matching} ORDER BY ${latestFirst("v")} LIMIT ?4 OFFSET ?5`,
    ).bind(...values, limit, (page - 1) * limit),
  ]);
  const submission = owned?.results[0] as { owner: number } | undefined;
  if (!submission || !mayRead(user, submission.owner)) return notFound();
  return jsonResponse(
    messageJson(ListVerificationsResponseSchema, {
      items: ((found?.results ?? []) as RecordRow[]).map(verificationRecord),
      total: (counted?.results[0] as { total: number } | undefined)?.total ?? 0,
      page,
      limit,
    }),
  );
}

/** GET /api/v1/submissions/{id}/verifications */
export async function listOwnVerifications(request: Request, env: Cloudflare.Env, id: string): Promise<Response> {
  const user = await requirePublisher(request, env);
  return user instanceof Response ? user : listVerifications(request, env, user, id);
}

/** GET /api/v1/admin/submissions/{id}/verifications */
export const listVerificationsAsAdmin = listVerifications;

interface ReadRecord {
  row: RecordRow;
  text: string;
  /** The exact bytes that were handed in. */
  bytes: Uint8Array<ArrayBuffer>;
}

/** A record and its intact report, if the user may read them. */
async function readRecord(env: Cloudflare.Env, user: User, id: string): Promise<ReadRecord | Response> {
  const row = await env.DB.prepare(
    `SELECT ${RECORD_COLUMNS}, v.report_json, ${RESULTS_OWNER} AS owner
     FROM verification_records AS v JOIN submissions AS s ON s.id = v.submission_id WHERE v.id = ?`,
  )
    .bind(id)
    .first<RecordRow & { report_json: string; owner: number }>();
  if (!row || !mayRead(user, row.owner)) return notFound();
  const bytes = new TextEncoder().encode(row.report_json);
  if (bytes.length === 0 || `sha256:${await sha256Hex(bytes)}` !== row.report_digest) {
    console.error("the stored report of a verification is damaged", row.id);
    return reportCorrupt();
  }
  return { row, text: row.report_json, bytes };
}

const reportCorrupt = () => errorResponse(500, "report_corrupt", "the stored report is damaged");

/** GET /api/v1/verifications/{id} */
export async function getVerification(request: Request, env: Cloudflare.Env, id: string): Promise<Response> {
  const user = await requirePublisher(request, env);
  if (user instanceof Response) return user;
  if (new URL(request.url).search !== "") return invalidQuery();
  const read = await readRecord(env, user, id);
  if (read instanceof Response) return read;
  return jsonResponse(
    messageJson(GetVerificationResponseSchema, { verification: verificationRecord(read.row), report: read.bytes }),
  );
}

/** Whether the request has a body of at least one byte. Reads no more than that. */
async function hasBody(request: Request): Promise<boolean> {
  for await (const chunk of (request.body ?? []) as AsyncIterable<Uint8Array>) {
    if (chunk.length > 0) return true;
  }
  return false;
}

/**
 * POST /api/v1/verifications/{id}/evidence/{evidence_id}/url. `encodedId` is as it is
 * in the path. A key in a report doesn't prove whose object it is, so only evidence
 * that the coordinator bound to this record gets a link.
 */
export async function createEvidenceUrl(
  request: Request,
  env: Cloudflare.Env,
  id: string,
  encodedId: string,
): Promise<Response> {
  const user = await requirePublisher(request, env);
  if (user instanceof Response) return user;
  if (new URL(request.url).search !== "") return invalidQuery();
  if (await hasBody(request)) return errorResponse(422, "invalid_request", "the request must have no body");
  const read = await readRecord(env, user, id);
  if (read instanceof Response) return read;

  let report: ReturnType<typeof parseReport>;
  try {
    report = parseReport(JSON.parse(read.text) as JsonValue);
  } catch {
    report = undefined;
  }
  if (!report) return reportCorrupt();
  let evidenceId: string;
  try {
    evidenceId = decodeURIComponent(encodedId);
  } catch {
    return notFound();
  }
  const evidence = report.evidence.filter((item) => item.id === evidenceId);
  if (evidence.length === 0) return notFound();

  const unavailable = () => errorResponse(409, "evidence_unavailable", "there is no link to this evidence");
  const [wanted] = reportBindings({ evidence });
  const bindings = await env.DB.prepare(
    "SELECT bindings_json FROM verification_evidence_bindings WHERE verification_id = ?",
  ).bind(id).first<string>("bindings_json");
  if (!wanted || bindings === null || !isBound(bindings, wanted)) return unavailable();
  const store = signingStore(
    env.VERIFICATION_EVIDENCE_SIGNING_CONFIG_JSON,
    evidenceStores(env.VERIFICATION_EVIDENCE_STORES),
    wanted.store,
  );
  if (!store) return unavailable();
  return jsonResponse(
    messageJson(EvidenceDownloadUrlResponseSchema, {
      ...(await signLink(store, wanted.key, new Date())),
      mediaType: wanted.media_type,
      sizeBytes: BigInt(wanted.size_bytes),
      digest: wanted.digest,
    }),
  );
}

/** Compared candidate records `v` of published apps, with their baseline `b`. Parameter ?1 is as in LATEST_CANDIDATES. */
const COMPARED = `
  FROM (${LATEST_CANDIDATES}) AS latest
  JOIN verification_records AS v ON v.id = latest.id
  LEFT JOIN verification_records AS base ON base.id = ${baselineOf("v")}
  WHERE latest.place = 1`;
const REGRESSED = "base.outcome = 'passed' AND v.outcome <> 'passed'";

interface RegressionRow {
  app_id: string;
  submission_id: string;
  revision: number;
  candidate: string;
  baseline: string;
}

/** GET /api/v1/admin/verifications/regressions */
export async function listRegressions(request: Request, env: Cloudflare.Env): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const { page, limit, errors } = readQuery(params, ["shell_version", "page", "limit"]);
  if (errors.length > 0) return invalidQuery(errors);
  const version = params.get("shell_version");
  const [counted, found] = await env.DB.batch([
    env.DB.prepare(
      `SELECT coalesce(sum(${REGRESSED}), 0) AS total, coalesce(sum(base.id IS NULL), 0) AS not_compared ${COMPARED}`,
    ).bind(version),
    env.DB.prepare(
      `SELECT page.app_id, v.submission_id, v.revision, ${summaryJson("v")} AS candidate, ${summaryJson("b")} AS baseline
       FROM (SELECT latest.app_id, v.id, base.id AS baseline_id ${COMPARED} AND ${REGRESSED}
         ORDER BY ${latestFirst("v")}, latest.app_id LIMIT ?2 OFFSET ?3) AS page
       JOIN verification_records AS v ON v.id = page.id
       JOIN verification_records AS b ON b.id = page.baseline_id
       ORDER BY ${latestFirst("v")}, page.app_id`,
    ).bind(version, limit, (page - 1) * limit),
  ]);
  const counts = counted?.results[0] as { total: number; not_compared: number } | undefined;
  return jsonResponse(
    messageJson(ListCandidateRegressionsResponseSchema, {
      items: ((found?.results ?? []) as RegressionRow[]).map((row) => ({
        appId: row.app_id,
        submissionId: row.submission_id,
        revision: row.revision,
        comparison: readComparison(row.candidate, row.baseline),
      })),
      total: counts?.total ?? 0,
      page,
      limit,
      notCompared: counts?.not_compared ?? 0,
    }),
  );
}
