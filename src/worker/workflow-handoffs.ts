// SPDX-License-Identifier: Apache-2.0
// Workflows on their way from the Workflows app to the website. The app leaves one without any
// credentials and gets a token that works once. The publisher's browser trades it for a draft of
// their account. Neither is a submission: only the publisher can send one.
import { create, type JsonObject, type JsonValue } from "@bufbuild/protobuf";
import {
  ClaimWorkflowHandoffResponseSchema, CreateWorkflowHandoffResponseSchema, fromWireJson, toWireJsonString, WorkflowHandoffMetadataSchema,
} from "@workfort/proto";
import { Fields, readJson } from "./body";
import { Checker, httpsUrl, type Obj } from "./manifest";
import { errorResponse, methodNotAllowed, noStore, notFound, type ProblemErrorInit } from "./responses";
import { randomToken, requirePublisher } from "./session";
import { JSON_TYPE, sha256Hex } from "./wire";
import { readBundle } from "./workflow-bundle";

/** A bundle of 512 KiB inside a JSON string, where each quote takes two bytes, and its metadata. */
const BODY_MAX = 1536 * 1024;
const HANDOFF_MS = 15 * 60 * 1000;
const DRAFT_MS = 24 * 60 * 60 * 1000;
/** Most handoffs that wait at a time, of one client and together. */
export const CLIENT_MAX = 20;
export const TOTAL_MAX = 2000;
/** Most drafts of an account. The oldest ones go. */
const DRAFTS_MAX = 10;

export const TOKEN = /^[\w-]{43}$/;

const METADATA_KEYS = ["name", "summary", "description", "category", "tags", "version", "source_repo"] as const;

/** The same answer for a token that never existed, was used or has ended. */
export const handoffGone = () => errorResponse(404, "handoff_not_found", "this handoff has ended or was already used");

const sourceRepo = (value: string) => httpsUrl(value) ?? (/[?#]/.test(value) ? "must not have a query or a fragment" : undefined);

/** The metadata without what is empty, which ProtoJSON may write for a text that isn't set. */
function readMetadata(input: unknown, errors: ProblemErrorInit[]): JsonObject | undefined {
  const c = new Checker();
  const given = c.object(input, "", METADATA_KEYS) ?? {};
  const metadata: Obj = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== ""));
  c.text(metadata, "name", "", { max: 120, optional: true });
  c.text(metadata, "summary", "", { max: 240, optional: true });
  c.text(metadata, "description", "", { max: 4000, optional: true, multiline: true });
  c.text(metadata, "category", "", { max: 64, optional: true });
  c.text(metadata, "version", "", { max: 64, optional: true });
  c.text(metadata, "source_repo", "", { max: 2048, optional: true, check: sourceRepo });
  const tags = c.list(metadata, "tags", "", 32);
  tags.forEach((tag, i) => c.text({ [`tags[${String(i)}]`]: tag }, `tags[${String(i)}]`, "", { max: 64 }));
  errors.push(...c.errors.map(({ path, message }) => ({ location: path ? `body.metadata.${path}` : "body.metadata", message })));
  return c.errors.length > 0 ? undefined : (metadata as JsonObject);
}

/** A CreateWorkflowHandoffRequest whose every byte was checked, or the response that refuses it. */
async function readHandoff(request: Request): Promise<{ bundle: string; metadata: string | null } | Response> {
  const body = await readJson(request, BODY_MAX);
  const refuse = (errors: ProblemErrorInit[]) => errorResponse(422, "invalid_handoff", "the handoff is not valid", { errors });
  if (body instanceof Response) return body.status === 400 ? refuse([{ location: "body", message: "must be JSON in UTF-8" }]) : body;
  if (typeof body.json !== "object" || body.json === null || Array.isArray(body.json)) {
    return refuse([{ location: "body", message: "must be a JSON object" }]);
  }
  const { bundle, metadata, ...others } = body.json as Record<string, unknown>;
  const errors: ProblemErrorInit[] = [];
  if (Object.keys(others).length > 0) errors.push({ location: "body", message: "must have no keys other than bundle, metadata" });
  const checked = metadata === undefined ? undefined : readMetadata(metadata, errors);
  if (typeof bundle !== "string") {
    errors.push({ location: "body.bundle", message: "must be a string: the exact text of the file" });
    return refuse(errors);
  }
  const result = readBundle(bundle);
  if (!result.ok) {
    errors.push(...result.errors.map(({ path, message }) => ({ location: path ? `body.bundle.${path}` : "body.bundle", message })));
  }
  return errors.length > 0 ? refuse(errors) : { bundle, metadata: checked === undefined ? null : JSON.stringify(checked) };
}

/** What counts as one client: an IPv4 address, or the /64 network of an IPv6 address, which one client has whole. */
export function clientOf(address: string): string {
  if (!address.includes(":")) return address;
  const [head = "", tail] = address.toLowerCase().split("::");
  const groups = head === "" ? [] : head.split(":");
  const after = tail === undefined || tail === "" ? 0 : tail.split(":").length;
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - groups.length - after);
  const all = [...groups, ...Array<string>(zeros).fill("0"), ...(tail ? tail.split(":") : [])];
  return all.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":");
}

const tooMany = () =>
  errorResponse(429, "rate_limited", "too many handoffs: try again later, or upload the file", { headers: { "Retry-After": "60" } });

async function createHandoff(request: Request, env: Cloudflare.Env): Promise<Response> {
  // Whoever sends them must not think that they count.
  if (request.headers.has("Cookie") || request.headers.has("Authorization")) {
    return errorResponse(400, "credentials_refused", "a handoff takes no cookies and no Authorization header");
  }
  const client = clientOf(request.headers.get("CF-Connecting-IP") ?? "unknown");
  if (env.HANDOFF_RATE_LIMITER && !(await env.HANDOFF_RATE_LIMITER.limit({ key: client })).success) return tooMany();
  const handoff = await readHandoff(request);
  if (handoff instanceof Response) return handoff;

  const token = randomToken();
  const now = new Date();
  const expires = new Date(now.getTime() + HANDOFF_MS).toISOString();
  const [, added] = await env.DB.batch([
    env.DB.prepare("DELETE FROM workflow_handoffs WHERE expires_at <= ?").bind(now.toISOString()),
    env.DB.prepare(
      `INSERT INTO workflow_handoffs (token_hash, client_hash, bundle, metadata_json, created_at, expires_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6
       WHERE (SELECT count(*) FROM workflow_handoffs WHERE client_hash = ?2) < ${String(CLIENT_MAX)}
         AND (SELECT count(*) FROM workflow_handoffs) < ${String(TOTAL_MAX)}`,
    ).bind(await sha256Hex(token), await sha256Hex(client), handoff.bundle, handoff.metadata, now.toISOString(), expires),
  ]);
  if (added?.meta.changes !== 1) return tooMany();
  // Without handoff_url, which is left out of the JSON while it is empty: the caller opens the
  // address of the Armory that it trusts, never one that a server names.
  const message = create(CreateWorkflowHandoffResponseSchema, { handoffToken: token, expiresAt: expires });
  return new Response(toWireJsonString(CreateWorkflowHandoffResponseSchema, message), { status: 201, headers: { "Content-Type": JSON_TYPE } });
}

/**
 * POST /api/v1/workflow-handoffs, from any origin and without credentials. It is not a part of
 * private-api.ts, whose routes are for this site only.
 */
export async function handoffApi(request: Request, env: Cloudflare.Env): Promise<Response | undefined> {
  if (new URL(request.url).pathname !== "/api/v1/workflow-handoffs") return undefined;
  const response = noStore(
    request.method === "POST" ? await createHandoff(request, env)
      : request.method === "OPTIONS" ? new Response(null, {
          status: 204,
          headers: { "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "600" },
        })
        : methodNotAllowed("POST, OPTIONS"),
  );
  // Never add Access-Control-Allow-Credentials.
  response.headers.set("Access-Control-Allow-Origin", "*");
  return response;
}

/**
 * Moves the handoff that a condition finds into a new draft of an account, in one transaction.
 * It is gone afterwards, also if it had ended. Returns the draft's ID.
 */
async function claim(env: Cloudflare.Env, condition: "token_hash = ? AND sign_in_hash IS NULL" | "sign_in_hash = ?", hash: string, account: number) {
  const id = `wdraft_${crypto.randomUUID()}`;
  const now = new Date();
  const [added] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO workflow_drafts (id, account_id, bundle, metadata_json, handed_off_at, handoff_expires_at, created_at, expires_at)
       SELECT ?, ?, bundle, metadata_json, created_at, expires_at, ?, ? FROM workflow_handoffs WHERE expires_at > ? AND ${condition}`,
    ).bind(id, account, now.toISOString(), new Date(now.getTime() + DRAFT_MS).toISOString(), now.toISOString(), hash),
    env.DB.prepare(`DELETE FROM workflow_handoffs WHERE ${condition}`).bind(hash),
    env.DB.prepare(
      `DELETE FROM workflow_drafts WHERE account_id = ?1 AND id NOT IN (
         SELECT id FROM workflow_drafts WHERE account_id = ?1 ORDER BY created_at DESC, id = ?2 DESC LIMIT ${String(DRAFTS_MAX)})`,
    ).bind(account, id),
  ]);
  return added?.meta.changes === 1 ? id : undefined;
}

interface DraftRow {
  bundle: string;
  metadata_json: string | null;
  handed_off_at: string;
  handoff_expires_at: string;
}

async function draftResponse(env: Cloudflare.Env, id: string, account: number, status = 200): Promise<Response> {
  const row = await env.DB.prepare(
    `SELECT bundle, metadata_json, handed_off_at, handoff_expires_at FROM workflow_drafts
     WHERE id = ? AND account_id = ? AND expires_at > ?`,
  ).bind(id, account, new Date().toISOString()).first<DraftRow>();
  if (!row) return notFound();
  const message = create(ClaimWorkflowHandoffResponseSchema, {
    bundle: row.bundle,
    ...(row.metadata_json !== null && { metadata: fromWireJson(WorkflowHandoffMetadataSchema, JSON.parse(row.metadata_json) as JsonValue) }),
    createdAt: row.handed_off_at,
    expiresAt: row.handoff_expires_at,
  });
  return new Response(toWireJsonString(ClaimWorkflowHandoffResponseSchema, message), {
    status, headers: { "Content-Type": JSON_TYPE, Location: `/api/v1/workflow-drafts/${id}` },
  });
}

/** The token of a ClaimWorkflowHandoffRequest, or the response that refuses it. */
export async function readToken(request: Request): Promise<string | Response> {
  const fields = await Fields.read(request, ["handoff_token"]);
  if (fields instanceof Response) return fields;
  const token = fields.text("handoff_token", { max: 43, check: (value) => (TOKEN.test(value) ? undefined : "must be a handoff token") });
  return fields.refusal() ?? token;
}

/** POST /api/v1/workflow-handoffs/claim: the Location of the answer is the draft. */
export async function claimHandoff(request: Request, env: Cloudflare.Env): Promise<Response> {
  const user = await requirePublisher(request, env);
  if (user instanceof Response) return user;
  const token = await readToken(request);
  if (token instanceof Response) return token;
  const id = await claim(env, "token_hash = ? AND sign_in_hash IS NULL", await sha256Hex(token), user.id);
  return id === undefined ? handoffGone() : draftResponse(env, id, user.id, 201);
}

/** GET /api/v1/workflow-drafts/{id}: for its owner only. */
export async function getDraft(request: Request, env: Cloudflare.Env, id: string): Promise<Response> {
  const user = await requirePublisher(request, env);
  return user instanceof Response ? user : draftResponse(env, id, user.id);
}

/** Keeps a handoff for the sign-in with this state, and uses up its token. */
export async function bindHandoff(env: Cloudflare.Env, token: string, state: string): Promise<boolean> {
  const { meta } = await env.DB.prepare(
    "UPDATE workflow_handoffs SET sign_in_hash = ? WHERE token_hash = ? AND sign_in_hash IS NULL AND expires_at > ?",
  ).bind(await sha256Hex(state), await sha256Hex(token), new Date().toISOString()).run();
  return meta.changes === 1;
}

/** Lets the sign-in with this state take over a draft from the account that has it. */
export async function bindDraft(env: Cloudflare.Env, id: string, account: number, state: string): Promise<boolean> {
  const { meta } = await env.DB.prepare(
    "UPDATE workflow_drafts SET sign_in_hash = ? WHERE id = ? AND account_id = ? AND expires_at > ?",
  ).bind(await sha256Hex(state), id, account, new Date().toISOString()).run();
  return meta.changes === 1;
}

/** Gives an account what its sign-in was started for. Returns the ID of a new draft, if that was a handoff. */
export async function claimAtSignIn(env: Cloudflare.Env, state: string, account: number): Promise<string | undefined> {
  const hash = await sha256Hex(state);
  await env.DB.prepare(
    "UPDATE workflow_drafts SET account_id = ?, sign_in_hash = NULL WHERE sign_in_hash = ? AND expires_at > ?",
  ).bind(account, hash, new Date().toISOString()).run();
  return claim(env, "sign_in_hash = ?", hash, account);
}

/** Deletes a draft in the transaction that stores its submission. */
export const deleteSentDraft = (env: Cloudflare.Env, draft: string | null, account: number, submission: string) =>
  env.DB.prepare(
    "DELETE FROM workflow_drafts WHERE id = ? AND account_id = ? AND EXISTS (SELECT 1 FROM workflow_submissions WHERE id = ?)",
  ).bind(draft ?? "", account, submission);

/** Deletes what has ended. Nothing that has ended is ever used, whether or not this ran. */
export async function deleteEndedHandoffs(env: Cloudflare.Env): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.batch(["workflow_handoffs", "workflow_drafts"].map((table) =>
    env.DB.prepare(`DELETE FROM ${table} WHERE expires_at <= ?`).bind(now)));
}
