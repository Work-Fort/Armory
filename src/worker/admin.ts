// SPDX-License-Identifier: Apache-2.0
// The admin routes, and the lists of admins, blocked publishers and admin actions.
import type { JsonObject } from "@bufbuild/protobuf";
import { ListAdminsResponseSchema, ListAuditLogResponseSchema, ListBlockedPublishersResponseSchema } from "@workfort/proto";
import { AUDITED, audited } from "./audit";
import { namedUser } from "./auth";
import { Fields, REASON } from "./body";
import { APP_NAME, APP_NAME_MAX } from "./manifest";
import {
  approveSubmission,
  delistApp,
  listSubmissions,
  readSubmission,
  rejectSubmission,
  transferApp,
} from "./moderation";
import { errorResponse, notFound } from "./responses";
import { bootstrapAdmins, type User } from "./session";
import { readSubmissionScan } from "./security-waivers";
import { APPS, WORKFLOWS } from "./submission-rules";
import { listRegressions, listVerificationsAsAdmin } from "./verification-reads";
import { JSON_TYPE, messageJson, readPaging } from "./wire";
import {
  approveWorkflow, delistWorkflow, listWorkflowReviews, readWorkflowReview, rejectWorkflow, transferWorkflow,
} from "./workflow-moderation";

type Handler = (request: Request, env: Cloudflare.Env) => Promise<Response>;

const readable = (handler: Handler) => ({ GET: handler, HEAD: handler });

/** The methods of a path after /api/v1/admin/. The caller must have checked that the user is an admin. */
export function adminRoute(path: string, admin: User): Partial<Record<string, Handler>> | undefined {
  switch (path) {
    case "submissions":
      return readable((request, env) => listSubmissions(request, env, admin));
    case "workflow-submissions":
      return readable((request, env) => listWorkflowReviews(request, env, admin));
    case "verifications/regressions":
      return readable(listRegressions);
    case "admins":
      return { ...readable(listAdmins), POST: (request, env) => addAdmin(request, env, admin) };
    case "blocked-publishers":
      return { ...readable(listBlocked), POST: (request, env) => blockPublisher(request, env, admin) };
    case "audit-log":
      return readable(listAuditLog);
  }
  const [, users, user] = /^(admins|blocked-publishers)\/([1-9]\d{0,14})$/.exec(path) ?? [];
  if (user !== undefined) {
    const remove = users === "admins" ? removeAdmin : unblockPublisher;
    return { DELETE: (_request, env) => remove(env, admin, Number(user)) };
  }
  const [, id, decision] = /^submissions\/([\w-]{1,64})(?:\/(approve|reject|verifications|security-scan))?$/.exec(path) ?? [];
  if (id !== undefined) {
    if (decision === undefined) return readable((request, env) => readSubmission(request, env, admin, id));
    if (decision === "verifications") {
      return readable((request, env) => listVerificationsAsAdmin(request, env, admin, id));
    }
    if (decision === "security-scan") return readable((_request, env) => readSubmissionScan(env, APPS, id));
    const decide = decision === "approve" ? approveSubmission : rejectSubmission;
    return { POST: (request, env) => decide(request, env, admin, id) };
  }
  const [, workflow, verdict] = /^workflow-submissions\/([\w-]{1,64})(?:\/(approve|reject|security-scan))?$/.exec(path) ?? [];
  if (workflow !== undefined) {
    if (verdict === undefined) return readable((request, env) => readWorkflowReview(request, env, admin, workflow));
    if (verdict === "security-scan") return readable((_request, env) => readSubmissionScan(env, WORKFLOWS, workflow));
    const decide = verdict === "approve" ? approveWorkflow : rejectWorkflow;
    return { POST: (request, env) => decide(request, env, admin, workflow) };
  }
  const [, list, name, change] = /^(apps|workflows)\/([^/]+)\/(delist|transfer-owner)$/.exec(path) ?? [];
  if (name !== undefined && name.length <= APP_NAME_MAX && APP_NAME.test(name)) {
    const [delist, transfer] = list === "apps" ? [delistApp, transferApp] : [delistWorkflow, transferWorkflow];
    const manage = change === "delist" ? delist : transfer;
    return { POST: (request, env) => manage(request, env, admin, name) };
  }
  return undefined;
}

const done = () => new Response(null, { status: 204 });
const configuredAdmin = (detail: string) => errorResponse(409, "bootstrap_admin", detail);

/** One page of a list. `body` writes the response from its rows. */
async function listPage(
  request: Request,
  env: Cloudflare.Env,
  { count, rows, values = [] }: { count: string; rows: string; values?: unknown[] },
  body: (rows: unknown[], page: { total: number; page: number; limit: number }) => string,
): Promise<Response> {
  const { page, limit, errors } = readPaging(new URL(request.url).searchParams);
  if (errors.length > 0) {
    return errorResponse(400, "invalid_query", "the query parameters are not valid", { errors });
  }
  const [counted, found] = await env.DB.batch([
    env.DB.prepare(count).bind(...values),
    env.DB.prepare(`${rows} LIMIT ? OFFSET ?`).bind(...values, limit, (page - 1) * limit),
  ]);
  const total = (counted?.results[0] as { total: number } | undefined)?.total ?? 0;
  return new Response(body(found?.results ?? [], { total, page, limit }), { headers: { "Content-Type": JSON_TYPE } });
}

interface AdminRow {
  id: number;
  login: string | null;
  bootstrap: number;
  added_by: number | null;
  created_at: string | null;
}

/** Those from the configuration, whose logins are only known if they are also in the table, and the others. */
const ADMINS = `
  WITH configured AS (SELECT value AS id FROM json_each(?)), everyone AS (
    SELECT c.id, a.github_login AS login, 1 AS bootstrap, NULL AS added_by, NULL AS created_at
    FROM configured AS c LEFT JOIN admins AS a ON a.github_user_id = c.id
    UNION ALL
    SELECT github_user_id, github_login, 0, added_by_github_id, created_at FROM admins
    WHERE github_user_id NOT IN (SELECT id FROM configured))`;

/** GET /api/v1/admin/admins */
const listAdmins = (request: Request, env: Cloudflare.Env) =>
  listPage(
    request, env,
    {
      count: `${ADMINS} SELECT count(*) AS total FROM everyone`,
      rows: `${ADMINS} SELECT * FROM everyone ORDER BY bootstrap DESC, created_at, id`,
      values: [JSON.stringify(bootstrapAdmins(env))],
    },
    (rows, page) =>
      messageJson(ListAdminsResponseSchema, {
        ...page,
        items: (rows as AdminRow[]).map((row) => ({
          githubUserId: BigInt(row.id),
          githubLogin: row.login ?? undefined,
          isBootstrap: row.bootstrap === 1,
          addedByGithubId: row.added_by === null ? undefined : BigInt(row.added_by),
          createdAt: row.created_at ?? undefined,
        })),
      }),
  );

/** POST /api/v1/admin/admins */
async function addAdmin(request: Request, env: Cloudflare.Env, admin: User): Promise<Response> {
  const fields = await Fields.read(request, ["github_user_id", "github_login"]);
  if (fields instanceof Response) return fields;
  const user = await namedUser(env, fields);
  if (user instanceof Response) return user;
  if (bootstrapAdmins(env).includes(user.id)) return configuredAdmin("the configuration already makes this user an admin");

  const now = new Date().toISOString();
  const { done: added, row } = await audited(
    env, admin, now,
    {
      action: "add_admin",
      targetType: "user",
      targetId: String(user.id),
      details: { github_login: user.login },
      when: `WHERE NOT EXISTS (SELECT 1 FROM admins WHERE github_user_id = ?)
        AND NOT EXISTS (SELECT 1 FROM blocked_publishers WHERE github_user_id = ?)`,
      values: [user.id, user.id],
    },
    (auditId) => [
      env.DB.prepare(
        `INSERT INTO admins (github_user_id, github_login, added_by_github_id, created_at)
         SELECT ?, ?, ?, ? WHERE ${AUDITED}`,
      ).bind(user.id, user.login, admin.id, now, auditId),
    ],
    env.DB.prepare(
      "SELECT EXISTS (SELECT 1 FROM blocked_publishers WHERE github_user_id = ?) AS blocked",
    ).bind(user.id),
  );
  if (added) return done();
  return (row as { blocked: number }).blocked
    ? errorResponse(409, "blocked", "this user is blocked: unblock them first")
    : errorResponse(409, "already_admin", "this user is already an admin");
}

/** DELETE /api/v1/admin/admins/{github_user_id} */
async function removeAdmin(env: Cloudflare.Env, admin: User, id: number): Promise<Response> {
  if (bootstrapAdmins(env).includes(id)) return configuredAdmin("only the configuration can remove this admin");
  return removeUser(env, admin, id, "remove_admin", "admins", "json_object('github_login', github_login)");
}

interface BlockedRow {
  github_user_id: number;
  github_login: string;
  reason: string;
  blocked_by_github_id: number;
  created_at: string;
}

/** GET /api/v1/admin/blocked-publishers: the last blocked first. */
const listBlocked = (request: Request, env: Cloudflare.Env) =>
  listPage(
    request, env,
    {
      count: "SELECT count(*) AS total FROM blocked_publishers",
      rows: "SELECT * FROM blocked_publishers ORDER BY created_at DESC, github_user_id",
    },
    (rows, page) =>
      messageJson(ListBlockedPublishersResponseSchema, {
        ...page,
        items: (rows as BlockedRow[]).map((row) => ({
          githubUserId: BigInt(row.github_user_id),
          githubLogin: row.github_login,
          reason: row.reason,
          blockedByGithubId: BigInt(row.blocked_by_github_id),
          createdAt: row.created_at,
        })),
      }),
  );

/** POST /api/v1/admin/blocked-publishers. Nobody is both blocked and an admin, or they could lift their own block. */
async function blockPublisher(request: Request, env: Cloudflare.Env, admin: User): Promise<Response> {
  const fields = await Fields.read(request, ["github_user_id", "github_login", "reason"]);
  if (fields instanceof Response) return fields;
  const reason = fields.text("reason", REASON);
  const user = await namedUser(env, fields);
  if (user instanceof Response) return user;
  if (bootstrapAdmins(env).includes(user.id)) return configuredAdmin("an admin from the configuration can't be blocked");

  const now = new Date().toISOString();
  const { done: blocked, row } = await audited(
    env, admin, now,
    {
      action: "block_publisher",
      targetType: "user",
      targetId: String(user.id),
      details: { github_login: user.login, reason },
      when: `WHERE NOT EXISTS (SELECT 1 FROM blocked_publishers WHERE github_user_id = ?)
        AND NOT EXISTS (SELECT 1 FROM admins WHERE github_user_id = ?)`,
      values: [user.id, user.id],
    },
    (auditId) => [
      env.DB.prepare(
        `INSERT INTO blocked_publishers (github_user_id, github_login, reason, blocked_by_github_id, created_at)
         SELECT ?, ?, ?, ?, ? WHERE ${AUDITED}`,
      ).bind(user.id, user.login, reason, admin.id, now, auditId),
    ],
    env.DB.prepare("SELECT EXISTS (SELECT 1 FROM admins WHERE github_user_id = ?) AS is_admin").bind(user.id),
  );
  if (blocked) return done();
  return (row as { is_admin: number }).is_admin
    ? errorResponse(409, "is_admin", "this user is an admin: remove them as admin first")
    : errorResponse(409, "already_blocked", "this user is already blocked");
}

/** DELETE /api/v1/admin/blocked-publishers/{github_user_id} */
const unblockPublisher = (env: Cloudflare.Env, admin: User, id: number) =>
  removeUser(
    env, admin, id, "unblock_publisher", "blocked_publishers",
    "json_object('github_login', github_login, 'blocked_for', reason)",
  );

async function removeUser(
  env: Cloudflare.Env,
  admin: User,
  id: number,
  action: string,
  table: "admins" | "blocked_publishers",
  storedDetails: string,
): Promise<Response> {
  const { done: removed } = await audited(
    env, admin, new Date().toISOString(),
    {
      action,
      targetType: "user",
      targetId: String(id),
      storedDetails,
      when: `FROM ${table} WHERE github_user_id = ?`,
      values: [id],
    },
    (auditId) => [
      env.DB.prepare(`DELETE FROM ${table} WHERE github_user_id = ? AND ${AUDITED}`).bind(id, auditId),
    ],
    env.DB.prepare("SELECT 1"),
  );
  return removed ? done() : notFound();
}

interface AuditRow {
  id: string;
  actor_github_id: number;
  actor_github_login: string;
  action: string;
  target_type: string;
  target_id: string;
  details_json: string;
  created_at: string;
}

/** GET /api/v1/admin/audit-log: newest first. */
const listAuditLog = (request: Request, env: Cloudflare.Env) =>
  listPage(
    request, env,
    {
      count: "SELECT count(*) AS total FROM audit_log",
      rows: "SELECT * FROM audit_log ORDER BY created_at DESC, rowid DESC",
    },
    (rows, page) =>
      messageJson(ListAuditLogResponseSchema, {
        ...page,
        items: (rows as AuditRow[]).map((row) => ({
          id: row.id,
          actorGithubId: BigInt(row.actor_github_id),
          actorGithubLogin: row.actor_github_login,
          action: row.action,
          targetType: row.target_type,
          targetId: row.target_id,
          details: JSON.parse(row.details_json) as JsonObject,
          createdAt: row.created_at,
        })),
      }),
  );
