// SPDX-License-Identifier: Apache-2.0
import type { User } from "./session";

/** Who did something. */
export type Actor = Pick<User, "id" | "login">;

/** Armory itself. No user has the ID 0. */
export const AUTOMATED_REVIEW: Actor = { id: 0, login: "automated_review" };

export interface AuditEntry {
  action: string;
  targetType: "submission" | "app" | "workflow_submission" | "workflow" | "user";
  targetId: string;
  /** GitHub user IDs in it must be strings. */
  details?: Record<string, unknown>;
  /** An SQL expression without parameters: a JSON object with more details, from the rows of `when`. */
  storedDetails?: string;
  /** "FROM ... WHERE ...", or only "WHERE ...": finds one row if the action is allowed, or none. */
  when: string;
  values: unknown[];
}

/** For the WHERE of every statement of an audited change. Its parameter is the entry's ID. */
export const AUDITED = "EXISTS (SELECT 1 FROM audit_log WHERE id = ?)";

/**
 * Does an action of an admin, or of the automated review, and writes its audit entry in one batch, which is one
 * transaction. The entry comes first and is only written if `when` allows the
 * action. The changes depend on the entry through AUDITED, so neither can happen
 * without the other. `read` runs last: it sees the result, or why it was refused.
 */
export async function audited(
  env: Cloudflare.Env,
  actor: Actor,
  now: string,
  entry: AuditEntry,
  changes: (auditId: string) => D1PreparedStatement[],
  read: D1PreparedStatement,
): Promise<{ done: boolean; row: unknown }> {
  const id = `aud_${crypto.randomUUID()}`;
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO audit_log (id, actor_github_id, actor_github_login, action, target_type, target_id,
         created_at, details_json)
       SELECT ?, ?, ?, ?, ?, ?, ?, json_patch(?, ${entry.storedDetails ?? "'{}'"}) ${entry.when}`,
    ).bind(
      id, actor.id, actor.login, entry.action, entry.targetType, entry.targetId, now,
      JSON.stringify(entry.details ?? {}), ...entry.values,
    ),
    ...changes(id),
    read,
  ]);
  return { done: results[0]?.meta.changes === 1, row: results.at(-1)?.results[0] };
}
