// SPDX-License-Identifier: Apache-2.0
// Sends the queued mail about advisories: to the publisher of an entry, and to those who chose to
// watch it. Whether somebody may get it is checked again right before it is sent.
import { mailConfig, sendMail, type Mail, type MailConfig } from "./mail";

/** A mail that was being sent when the Worker ended is tried again after this. */
const CLAIM_MS = 10 * 60 * 1000;
const ATTEMPTS_MAX = 20;
const AT_ONCE = 5;

interface Delivery {
  id: string;
  attempts: number;
  reason: "publisher" | "watchlist";
  advisory_id: string;
  release_version: string;
  address: string;
  label: string;
  summary: string;
  fixed_version: string | null;
}

/** What people read. */
export function mailText({ label, release_version, summary, advisory_id, fixed_version, reason }: Omit<Delivery, "id" | "attempts" | "address">) {
  return {
    subject: `Security problem in ${label} ${release_version}`,
    text: [
      `A serious problem was found in ${label} ${release_version}.`,
      summary,
      [`Problem: ${advisory_id}`, ...(fixed_version === null ? [] : [`Fixed in version: ${fixed_version}`])].join("\n"),
      reason === "publisher" ? `You get this mail because you publish ${label}.` : `You get this mail because you watch ${label}.`,
    ].join("\n\n"),
  };
}

/**
 * One claimed mail, or null if it is not to be sent any more: the address is no longer verified, the
 * recipient neither owns nor watches the entry, or the release isn't affected or was accepted.
 */
const SELECT = `
  SELECT d.id, d.attempts, d.reason, d.advisory_id, d.release_version, a.verified_email AS address, v.summary, v.fixed_version,
    CASE d.kind WHEN 'app' THEN (SELECT label FROM apps WHERE id = d.entry_id)
      ELSE (SELECT label FROM workflows WHERE id = d.entry_id) END AS label
  FROM advisory_deliveries AS d
  JOIN accounts AS a ON a.issuer = d.recipient_iss AND a.subject = d.recipient_sub
  JOIN advisories AS v ON v.kind = d.kind AND v.entry_id = d.entry_id AND v.advisory_id = d.advisory_id
  WHERE d.id = ? AND a.verified_email IS NOT NULL AND v.status IN ('active', 'resolved')
    AND d.entry_digest IN (SELECT value FROM json_each(v.entry_digests_json))
    AND CASE d.reason
      WHEN 'watchlist' THEN EXISTS (
        SELECT 1 FROM watchlist AS w WHERE w.account_id = a.id AND w.kind = d.kind AND w.entry_id = d.entry_id)
      ELSE a.id = CASE d.kind WHEN 'app' THEN (SELECT owner_account FROM apps WHERE id = d.entry_id)
        ELSE (SELECT owner_account FROM workflows WHERE id = d.entry_id) END END`;

async function deliver(env: Cloudflare.Env, config: MailConfig, id: string): Promise<void> {
  const delivery = await env.DB.prepare(SELECT).bind(id).first<Delivery>();
  const mail: Mail | null = delivery && { id, to: delivery.address, ...mailText(delivery) };
  const result = mail ? await sendMail(config, mail) : "skipped";
  const isOver = result !== "retry" || (delivery?.attempts ?? 0) >= ATTEMPTS_MAX;
  if (!isOver) return;
  await env.DB.prepare("UPDATE advisory_deliveries SET status = ?, finished_at = ? WHERE id = ?")
    .bind(result === "sent" || result === "skipped" ? result : "failed", new Date().toISOString(), id).run();
}

/** Sends at most `max` of the waiting mails. Without a mail service they wait. */
export async function deliverAdvisories(env: Cloudflare.Env, max: number, now = new Date()): Promise<void> {
  const config = mailConfig(env);
  if (!config) return;
  // Claimed in one statement, so two Workers never send the same mail. Publishers come first.
  const { results } = await env.DB.prepare(
    `UPDATE advisory_deliveries SET claimed_at = ?1, attempts = attempts + 1 WHERE id IN (
       SELECT id FROM advisory_deliveries WHERE status = 'pending' AND (claimed_at IS NULL OR claimed_at < ?2)
       ORDER BY reason, created_at LIMIT ?3) RETURNING id`,
  ).bind(now.toISOString(), new Date(now.getTime() - CLAIM_MS).toISOString(), max).all<{ id: string }>();
  for (let i = 0; i < results.length; i += AT_ONCE) {
    await Promise.allSettled(results.slice(i, i + AT_ONCE).map(({ id }) => deliver(env, config, id)));
  }
}
