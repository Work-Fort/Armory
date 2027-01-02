// SPDX-License-Identifier: Apache-2.0
// The admin routes, and the lists of admins, blocked publishers and admin actions.
import type { JsonObject } from "@bufbuild/protobuf";
import { ListAdminsResponseSchema, ListAuditLogResponseSchema, ListBlockedPublishersResponseSchema } from "@workfort/proto";
import { AUDITED, audited } from "./audit";
import {
  accountByGithubId, accountColumn, accountInQuery, githubOf, identityOf, namedUser, namesOf, readAccount, refuseUnlinked, userTarget,
  USER_FIELDS, type Account,
} from "./accounts";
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
import { bootstrapAdmins, isBootstrapAdmin, type User } from "./session";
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
      return {
        ...readable(listAdmins),
        POST: (request, env) => addAdmin(request, env, admin),
        DELETE: async (request, env) => removeAdmin(env, admin, await accountInQuery(request, env)),
      };
    case "blocked-publishers":
      return {
        ...readable(listBlocked),
        POST: (request, env) => blockPublisher(request, env, admin),
        DELETE: async (request, env) => unblockPublisher(env, admin, await accountInQuery(request, env)),
      };
    case "audit-log":
      return readable(listAuditLog);
  }
  const [, users, user] = /^(admins|blocked-publishers)\/([1-9]\d{0,14})$/.exec(path) ?? [];
  if (user !== undefined) {
    const remove = users === "admins" ? removeAdmin : unblockPublisher;
    return { DELETE: async (_request, env) => remove(env, admin, await accountByGithubId(env, Number(user))) };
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
  issuer: string | null;
  subject: string | null;
  account: string | null;
  bootstrap: number;
  added_by: string | null;
  created_at: string | null;
}

/** Those from the configuration, whose names are only known if they signed in, and the others. */
const ADMINS = `
  WITH configured AS (SELECT value ->> 0 AS issuer, value ->> 1 AS subject FROM json_each(?)), everyone AS (
    SELECT c.issuer, c.subject, a.id, 1 AS bootstrap, NULL AS added_by, NULL AS created_at
    FROM configured AS c LEFT JOIN accounts AS a ON a.issuer = c.issuer AND a.subject = c.subject
    UNION ALL
    SELECT a.issuer, a.subject, a.id, 0, d.added_by_account, d.created_at
    FROM admins AS d JOIN accounts AS a ON a.id = d.account_id
    WHERE NOT EXISTS (SELECT 1 FROM configured AS c WHERE c.issuer = a.issuer AND c.subject = a.subject))`;

/** GET /api/v1/admin/admins */
const listAdmins = (request: Request, env: Cloudflare.Env) =>
  listPage(
    request, env,
    {
      count: `${ADMINS} SELECT count(*) AS total FROM everyone`,
      rows: `${ADMINS} SELECT e.issuer, e.subject, e.bootstrap, e.created_at, ${accountColumn("e.id")} AS account,
          ${accountColumn("e.added_by")} AS added_by
        FROM everyone AS e ORDER BY e.bootstrap DESC, e.created_at, e.id, e.subject`,
      values: [JSON.stringify(bootstrapAdmins(env))],
    },
    (rows, page) =>
      messageJson(ListAdminsResponseSchema, {
        ...page,
        items: (rows as AdminRow[]).map((row) => {
          const account = readAccount(row.account);
          const by = readAccount(row.added_by);
          return {
            githubUserId: githubOf(account).id,
            githubLogin: account?.githubLogin ?? undefined,
            account: identityOf(account ?? { issuer: row.issuer, subject: row.subject, handle: null, displayName: null }),
            isBootstrap: row.bootstrap === 1,
            addedByGithubId: by?.githubId == null ? undefined : BigInt(by.githubId),
            addedByAccount: identityOf(by),
            createdAt: row.created_at ?? undefined,
          };
        }),
      }),
  );

/** POST /api/v1/admin/admins */
async function addAdmin(request: Request, env: Cloudflare.Env, admin: User): Promise<Response> {
  const fields = await Fields.read(request, USER_FIELDS);
  if (fields instanceof Response) return fields;
  const user = await namedUser(env, fields);
  if (user instanceof Response) return user;
  const unlinked = refuseUnlinked(user);
  if (unlinked) return unlinked;
  if (isBootstrapAdmin(env, user)) return configuredAdmin("the configuration already makes this user an admin");

  const now = new Date().toISOString();
  const { done: added, row } = await audited(
    env, admin, now,
    {
      action: "add_admin",
      ...userTarget(user),
      details: namesOf(user),
      when: `WHERE NOT EXISTS (SELECT 1 FROM admins WHERE account_id = ?)
        AND NOT EXISTS (SELECT 1 FROM blocked_publishers WHERE account_id = ?)`,
      values: [user.id, user.id],
    },
    (auditId) => [
      env.DB.prepare(
        `INSERT INTO admins (account_id, added_by_account, created_at) SELECT ?, ?, ? WHERE ${AUDITED}`,
      ).bind(user.id, admin.id, now, auditId),
    ],
    env.DB.prepare(
      "SELECT EXISTS (SELECT 1 FROM blocked_publishers WHERE account_id = ?) AS blocked",
    ).bind(user.id),
  );
  if (added) return done();
  return (row as { blocked: number }).blocked
    ? errorResponse(409, "blocked", "this user is blocked: unblock them first")
    : errorResponse(409, "already_admin", "this user is already an admin");
}

/** What a request names: an account, nobody that Armory knows, or something that it refuses. */
type Named = Account | Response | undefined;

/** DELETE /api/v1/admin/admins?issuer=&subject= and /api/v1/admin/admins/{github_user_id} */
async function removeAdmin(env: Cloudflare.Env, admin: User, user: Named): Promise<Response> {
  if (user && !(user instanceof Response) && isBootstrapAdmin(env, user)) {
    return configuredAdmin("only the configuration can remove this admin");
  }
  return removeUser(env, admin, user, "remove_admin", "admins");
}

interface BlockedRow {
  account: string;
  reason: string;
  blocked_by: string | null;
  created_at: string;
}

/** GET /api/v1/admin/blocked-publishers: the last blocked first. */
const listBlocked = (request: Request, env: Cloudflare.Env) =>
  listPage(
    request, env,
    {
      count: "SELECT count(*) AS total FROM blocked_publishers",
      rows: `SELECT ${accountColumn("b.account_id")} AS account, b.reason, b.created_at,
          ${accountColumn("b.blocked_by_account")} AS blocked_by
        FROM blocked_publishers AS b ORDER BY b.created_at DESC, b.account_id`,
    },
    (rows, page) =>
      messageJson(ListBlockedPublishersResponseSchema, {
        ...page,
        items: (rows as BlockedRow[]).map((row) => {
          const account = readAccount(row.account);
          const by = readAccount(row.blocked_by);
          return {
            githubUserId: githubOf(account).id,
            githubLogin: githubOf(account).login,
            account: identityOf(account),
            reason: row.reason,
            blockedByGithubId: githubOf(by).id,
            blockedByAccount: identityOf(by),
            createdAt: row.created_at,
          };
        }),
      }),
  );

/** POST /api/v1/admin/blocked-publishers. Nobody is both blocked and an admin, or they could lift their own block. */
async function blockPublisher(request: Request, env: Cloudflare.Env, admin: User): Promise<Response> {
  const fields = await Fields.read(request, [...USER_FIELDS, "reason"]);
  if (fields instanceof Response) return fields;
  const reason = fields.text("reason", REASON);
  const user = await namedUser(env, fields);
  if (user instanceof Response) return user;
  if (isBootstrapAdmin(env, user)) return configuredAdmin("an admin from the configuration can't be blocked");

  const now = new Date().toISOString();
  const { done: blocked, row } = await audited(
    env, admin, now,
    {
      action: "block_publisher",
      ...userTarget(user),
      details: { ...namesOf(user), reason },
      when: `WHERE NOT EXISTS (SELECT 1 FROM blocked_publishers WHERE account_id = ?)
        AND NOT EXISTS (SELECT 1 FROM admins WHERE account_id = ?)`,
      values: [user.id, user.id],
    },
    (auditId) => [
      env.DB.prepare(
        `INSERT INTO blocked_publishers (account_id, reason, blocked_by_account, created_at)
         SELECT ?, ?, ?, ? WHERE ${AUDITED}`,
      ).bind(user.id, reason, admin.id, now, auditId),
    ],
    env.DB.prepare("SELECT EXISTS (SELECT 1 FROM admins WHERE account_id = ?) AS is_admin").bind(user.id),
  );
  if (blocked) return done();
  return (row as { is_admin: number }).is_admin
    ? errorResponse(409, "is_admin", "this user is an admin: remove them as admin first")
    : errorResponse(409, "already_blocked", "this user is already blocked");
}

/** DELETE /api/v1/admin/blocked-publishers?issuer=&subject= and /api/v1/admin/blocked-publishers/{github_user_id} */
const unblockPublisher = (env: Cloudflare.Env, admin: User, user: Named) =>
  removeUser(env, admin, user, "unblock_publisher", "blocked_publishers", "json_object('blocked_for', reason)");

async function removeUser(
  env: Cloudflare.Env,
  admin: User,
  user: Named,
  action: string,
  table: "admins" | "blocked_publishers",
  storedDetails?: string,
): Promise<Response> {
  if (!user) return notFound();
  if (user instanceof Response) return user;
  const { done: removed } = await audited(
    env, admin, new Date().toISOString(),
    {
      action,
      ...userTarget(user),
      details: namesOf(user),
      ...(storedDetails !== undefined && { storedDetails }),
      when: `FROM ${table} WHERE account_id = ?`,
      values: [user.id],
    },
    (auditId) => [
      env.DB.prepare(`DELETE FROM ${table} WHERE account_id = ? AND ${AUDITED}`).bind(user.id, auditId),
    ],
    env.DB.prepare("SELECT 1"),
  );
  return removed ? done() : notFound();
}

interface AuditRow {
  id: string;
  actor_github_id: number;
  actor_github_login: string;
  actor_issuer: string | null;
  actor_subject: string | null;
  actor_handle: string | null;
  actor_display_name: string | null;
  target_issuer: string | null;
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
          actorAccount: identityOf({
            issuer: row.actor_issuer, subject: row.actor_subject, handle: row.actor_handle, displayName: row.actor_display_name,
          }),
          ...(row.target_issuer !== null && { targetAccount: { issuer: row.target_issuer, subject: row.target_id } }),
          action: row.action,
          targetType: row.target_type,
          targetId: row.target_id,
          details: JSON.parse(row.details_json) as JsonObject,
          createdAt: row.created_at,
        })),
      }),
  );
