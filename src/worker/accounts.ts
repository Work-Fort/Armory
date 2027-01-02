// SPDX-License-Identifier: Apache-2.0
// Accounts: who a user is. Only the pair of issuer and subject identifies one ("AccountKey" in
// workfort/armory/v1/api.proto). Never look one up by a handle, a name or an address.
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { AccountIdentitySchema } from "@workfort/proto";
import { audited } from "./audit";
import { GITHUB_ID, type Fields } from "./body";
import { HIDDEN } from "./manifest";
import { errorResponse } from "./responses";

export const SUBJECT_MAX = 255;
const ISSUER_MAX = 512;

export interface Account {
  /** Armory's own number: accounts.id. Never in a response. */
  id: number;
  /** null for a user from before accounts who isn't linked. */
  issuer: string | null;
  subject: string | null;
  handle: string | null;
  displayName: string | null;
  /** Only a verified GitHub identity. */
  githubId: number | null;
  githubLogin: string | null;
}

/** An account as JSON, as SQL for a column that `readAccount` reads. `id` is SQL too. NULL if there is none. */
export const accountColumn = (id: string) => `(
  SELECT json_object('id', ac.id, 'issuer', ac.issuer, 'subject', ac.subject, 'handle', ac.handle,
    'displayName', ac.display_name, 'githubId', ac.github_user_id, 'githubLogin', ac.github_login)
  FROM accounts AS ac WHERE ac.id = ${id})`;

export const readAccount = (json: string | null): Account | undefined =>
  json === null ? undefined : (JSON.parse(json) as Account);

/** AccountIdentity, for the user and admins only. Undefined if the user has no account. */
export const identityOf = (
  account: Pick<Account, "issuer" | "subject" | "handle" | "displayName"> | undefined,
): MessageInitShape<typeof AccountIdentitySchema> | undefined =>
  !account || account.issuer === null || account.subject === null
    ? undefined
    : {
        key: { issuer: account.issuer, subject: account.subject },
        ...(account.handle !== null && { handle: account.handle }),
        ...(account.displayName !== null && { displayName: account.displayName }),
      };

/** 0 and "" if there is no verified GitHub identity. */
export const githubOf = (account: Account | undefined) => ({
  id: BigInt(account?.githubId ?? 0),
  login: account?.githubLogin ?? "",
});

/** What the public may know about an owner: no issuer, no subject and never an address. */
export const ownerNames = (account: Account | undefined) => ({
  ownerLogin: account?.githubLogin ?? "",
  ...(account?.handle != null && { ownerHandle: account.handle }),
  ...(account?.displayName != null && { ownerDisplayName: account.displayName }),
});

/** Members of an audit entry's details about an account, as SQL for json_object. Those that are NULL are left out. */
export const accountDetails = (prefix: string, id: string) =>
  Object.entries({
    issuer: "issuer", subject: "subject", handle: "handle", github_id: "CAST(github_user_id AS TEXT)", github_login: "github_login",
  }).map(([key, column]) => `'${prefix}_${key}', (SELECT ${column} FROM accounts WHERE id = ${id})`).join(", ");

/** The same about an account that is known already. */
export const detailsOf = (prefix: string, { issuer, subject, handle, githubId, githubLogin }: Account) =>
  Object.fromEntries(Object.entries({
    issuer, subject, handle, github_id: githubId === null ? null : String(githubId), github_login: githubLogin,
  }).filter(([, value]) => value !== null).map(([key, value]) => [`${prefix}_${key}`, value]));

/** The names of a user for an audit entry whose target they are. */
export const namesOf = ({ handle, githubLogin }: Account) => ({
  ...(handle !== null && { handle }),
  ...(githubLogin !== null && { github_login: githubLogin }),
});

/** Refuses a right for a user who can't sign in. What they get when they are linked never includes it. */
export const refuseUnlinked = ({ issuer }: Account): Response | undefined =>
  issuer === null ? errorResponse(409, "account_required", "this user has no account yet: name one by issuer and subject") : undefined;

/** The target of an audit entry about a user. */
export const userTarget = ({ issuer, subject, githubId }: Account) => ({
  targetType: "user" as const,
  ...(issuer !== null && subject !== null
    ? { targetId: subject, targetIssuer: issuer }
    : { targetId: String(githubId) }),
});

const selectAccount = (env: Cloudflare.Env, condition: string, ...values: unknown[]) =>
  env.DB.prepare(`SELECT ${accountColumn("accounts.id")} AS account FROM accounts WHERE ${condition}`)
    .bind(...values).first<string>("account").then(readAccount);

export const accountByKey = (env: Cloudflare.Env, issuer: string, subject: string) =>
  selectAccount(env, "issuer = ? AND subject = ?", issuer, subject);

export const accountByGithubId = (env: Cloudflare.Env, id: number) => selectAccount(env, "github_user_id = ?", id);

const invalid = (location: string, message: string) =>
  errorResponse(422, "invalid_request", "the request is not valid", { errors: [{ location, message }] });

/** An AccountKey from a request, or the response that refuses it. `at` is where the request has it. */
function readKey(env: Cloudflare.Env, input: { issuer: unknown; subject: unknown }, at: string) {
  const { issuer, subject } = input;
  if (typeof issuer !== "string" || !issuer || issuer.length > ISSUER_MAX || issuer !== env.OIDC_ISSUER) {
    return invalid(`${at}.issuer`, "must be the issuer that Armory is configured with");
  }
  if (typeof subject !== "string" || !subject.trim() || subject.length > SUBJECT_MAX || HIDDEN.test(subject)) {
    return invalid(`${at}.subject`, "must be the subject of an account");
  }
  return { issuer, subject };
}

/** The account that the query parameters issuer and subject name, undefined if Armory doesn't know it. */
export async function accountInQuery(request: Request, env: Cloudflare.Env): Promise<Account | Response | undefined> {
  const params = new URL(request.url).searchParams;
  const key = readKey(env, { issuer: params.get("issuer"), subject: params.get("subject") }, "query");
  return key instanceof Response ? key : accountByKey(env, key.issuer, key.subject);
}

export const USER_FIELDS = ["account", "github_user_id", "github_login"] as const;

/**
 * The user that a request names, or the response that refuses it: by account, also one who never
 * signed in, or by the verified GitHub identity of a user whom Armory knows. Nothing is looked up by
 * a login: it only has to fit the ID, so that a mistyped ID can't name a stranger.
 */
export async function namedUser(env: Cloudflare.Env, fields: Fields): Promise<Account | Response> {
  const named = fields.raw("account");
  if (named !== undefined) {
    if (fields.raw("github_user_id") !== undefined || fields.raw("github_login") !== undefined) {
      return invalid("body.account", "must not be there together with github_user_id or github_login");
    }
    const refused = fields.refusal();
    if (refused) return refused;
    if (typeof named !== "object" || named === null || Array.isArray(named)) return invalid("body.account", "must be an object");
    const { issuer, subject, ...others } = named as Record<string, unknown>;
    if (Object.keys(others).length > 0) return invalid("body.account", "must have no keys other than issuer, subject");
    const key = readKey(env, { issuer, subject }, "body.account");
    if (key instanceof Response) return key;
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO accounts (issuer, subject, created_at, updated_at) VALUES (?1, ?2, ?3, ?3) ON CONFLICT (issuer, subject) DO NOTHING",
    ).bind(key.issuer, key.subject, now).run();
    const account = await accountByKey(env, key.issuer, key.subject);
    if (!account) throw new Error("the account was not stored");
    return account;
  }

  const id = fields.githubId("github_user_id");
  const login = fields.text("github_login", { max: 100 });
  const refused = fields.refusal();
  if (refused) return refused;
  const account = await accountByGithubId(env, id);
  if (!account) return invalid("body.github_user_id", "is not the verified GitHub ID of a user that Armory knows");
  return account.githubLogin?.toLowerCase() === login.toLowerCase()
    ? account
    : errorResponse(409, "login_mismatch", `the user with the GitHub ID ${String(id)} has another login`);
}

/** What an ID token says about a user, after it was verified. */
export interface Profile {
  issuer: string;
  subject: string;
  handle: string | null;
  displayName: string | null;
  /** Only an address that the issuer calls verified. */
  verifiedEmail: string | null;
}

/** Stores what the issuer said at a sign-in. */
export async function storeAccount(env: Cloudflare.Env, profile: Profile): Promise<Account> {
  const { issuer, subject, handle, displayName, verifiedEmail } = profile;
  await env.DB.prepare(
    `INSERT INTO accounts (issuer, subject, handle, display_name, verified_email, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
     ON CONFLICT (issuer, subject) DO UPDATE SET handle = excluded.handle, display_name = excluded.display_name,
       verified_email = excluded.verified_email, updated_at = excluded.updated_at`,
  ).bind(issuer, subject, handle, displayName, verifiedEmail, new Date().toISOString()).run();
  const account = await accountByKey(env, issuer, subject);
  if (!account) throw new Error("the account was not stored");
  return linkedAccount(env, account);
}

/** The GitHub ID that the operator verified to be that of a subject: LEGACY_GITHUB_LINKS. */
function configuredLink(env: Cloudflare.Env, subject: string): number | undefined {
  const links = (env.LEGACY_GITHUB_LINKS ?? "").split(",").map((link) => link.trim()).flatMap((link) => {
    const at = link.indexOf("=");
    const id = link.slice(0, at);
    return at > 0 && GITHUB_ID.test(id) ? [{ id: Number(id), subject: link.slice(at + 1) }] : [];
  });
  // One GitHub user for two subjects, or the other way around, is a mistake: then neither is linked.
  const own = links.filter((link) => link.subject === subject);
  const [link] = own;
  return link && own.length === 1 && links.filter(({ id }) => id === link.id).length === 1 ? link.id : undefined;
}

/**
 * Gives an account what a user from before accounts had, if the operator linked the two: apps,
 * workflows, submissions, icons and a block. Never admin rights: those are granted to the account
 * itself. It runs at a sign-in, so the issuer has just confirmed the subject, and only once.
 */
async function linkedAccount(env: Cloudflare.Env, account: Account): Promise<Account> {
  const githubId = account.githubId === null && account.subject !== null ? configuredLink(env, account.subject) : undefined;
  const old = githubId === undefined ? undefined : await accountByGithubId(env, githubId);
  if (!old || old.issuer !== null) return account;

  const now = new Date().toISOString();
  const move = (sql: string, auditId: string) =>
    env.DB.prepare(`${sql} AND EXISTS (SELECT 1 FROM audit_log WHERE id = ?3)`).bind(account.id, old.id, auditId);
  const { done } = await audited(
    env, account, now,
    {
      action: "link_github",
      ...userTarget(account),
      details: detailsOf("linked", old),
      when: "FROM accounts WHERE id = ? AND issuer IS NULL",
      values: [old.id],
    },
    (auditId) => [
      // Both can have a pending submission for the same new app, and only one may stay.
      ...[["submissions", "app_id"], ["workflow_submissions", "workflow_id"]].flatMap(([table = "", key = ""]) => [
        move(
          `UPDATE ${table} AS s SET status = 'withdrawn' WHERE s.submitter_account = ?2 AND s.status = 'pending' AND EXISTS (
             SELECT 1 FROM ${table} AS o WHERE o.${key} = s.${key} AND o.submitter_account = ?1 AND o.status = 'pending')`,
          auditId,
        ),
        move(`UPDATE ${table} SET submitter_account = ?1 WHERE submitter_account = ?2`, auditId),
        move(`UPDATE ${table} SET reviewed_by_account = ?1 WHERE reviewed_by_account = ?2`, auditId),
      ]),
      move("UPDATE apps SET owner_account = ?1 WHERE owner_account = ?2", auditId),
      move("UPDATE workflows SET owner_account = ?1 WHERE owner_account = ?2", auditId),
      move("UPDATE icons SET uploaded_by_account = ?1 WHERE uploaded_by_account = ?2", auditId),
      move(
        `INSERT OR IGNORE INTO icon_uploads (sha256, account_id, created_at)
         SELECT sha256, ?1, created_at FROM icon_uploads WHERE account_id = ?2`,
        auditId,
      ),
      move(
        `INSERT OR IGNORE INTO blocked_publishers (account_id, reason, blocked_by_account, created_at)
         SELECT ?1, reason, blocked_by_account, created_at FROM blocked_publishers WHERE account_id = ?2`,
        auditId,
      ),
      move("UPDATE admins SET added_by_account = ?1 WHERE added_by_account = ?2", auditId),
      move("UPDATE blocked_publishers SET blocked_by_account = ?1 WHERE blocked_by_account = ?2", auditId),
      ...["icon_uploads", "blocked_publishers", "admins"].map((table) =>
        move(`DELETE FROM ${table} WHERE account_id = ?2`, auditId)),
      move("DELETE FROM accounts WHERE id = ?2", auditId),
      env.DB.prepare(
        `UPDATE accounts SET github_user_id = ?4, github_login = ?5
         WHERE id = ?1 AND EXISTS (SELECT 1 FROM audit_log WHERE id = ?3)`,
      ).bind(account.id, old.id, auditId, old.githubId, old.githubLogin),
    ],
    env.DB.prepare("SELECT 1"),
  );
  return done ? { ...account, githubId: old.githubId, githubLogin: old.githubLogin } : account;
}
