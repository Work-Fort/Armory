// SPDX-License-Identifier: Apache-2.0
// Security advisories: the known critical problems in everything that was ever published, also in
// older versions and delisted entries. The rules are in workfort/armory/v1/advisory.proto.
//
// They are worked out from the current scans of all releases, so it doesn't matter how often or in
// which order that happens. What only the table knows is the history: an advisory is never removed,
// and its version only grows.
import {
  AdvisoryFeedSchema, AdvisoryStatus, CatalogEntryKind, SecurityScanSeverity,
} from "@workfort/proto";
import { json } from "./listing";
import { advisorySummary, type AdvisoryFinding } from "./security-findings";
import { currentScan, trustedVersions, waiverOf } from "./security-records";
import { APPS, WORKFLOWS, type Kind } from "./submission-rules";

const TRIES = 5;

/** Part of the feed's ETag. Raise it when the same data is written differently. */
const FEED_FORMAT = 1;

/** The contract has whole seconds. */
const wholeSeconds = (date: Date) => `${date.toISOString().slice(0, 19)}Z`;

/** A published release with its current scan. */
export interface Release {
  version: string;
  /** The rest is null without a scan that counts. */
  entry_digest: string | null;
  precedence: string | null;
  db_version: string | null;
  status: string | null;
  waived: number;
  /** How many checks didn't run. */
  missing: number | null;
  /** JSON lists. */
  critical: string | null;
  contents: string | null;
  platforms: string | null;
}

export interface Advisory {
  advisory_id: string;
  version: number;
  status: "active" | "resolved" | "waived" | "withdrawn";
  summary: string;
  entry_digests: string[];
  content_digests: string[];
  fixed_version: string | null;
  published_at: string;
}

interface ScannedRelease {
  version: string;
  digest: string;
  precedence: string;
  dbVersion: string;
  /** Whether a problem that isn't in it isn't there. A scan that didn't finish says nothing. */
  isConclusive: boolean;
  isWaived: boolean;
  critical: ReadonlyMap<string, string>;
  contents: string[];
}

const list = <Item>(text: string | null) => JSON.parse(text ?? "[]") as Item[];
// Digests and IDs are ASCII, so this is the order of their bytes.
const sorted = (items: Iterable<string>) => [...new Set(items)].sort();

/** In the order in which they were published. */
function readReleases(rows: readonly Release[]): ScannedRelease[] {
  const scanned = rows.flatMap((row): ScannedRelease[] =>
    row.entry_digest === null ? [] : [{
      version: row.version,
      digest: row.entry_digest,
      precedence: row.precedence ?? "",
      dbVersion: row.db_version ?? "",
      isConclusive: row.status === "passed" || row.status === "advisories" || (row.status === "failed" && row.missing === 0),
      isWaived: row.waived === 1,
      // The first finding with a code says it for all others.
      critical: new Map(list<AdvisoryFinding & { code: string }>(row.critical).reverse().map((found) => [found.code, advisorySummary(found)])),
      contents: [...list<string>(row.contents), ...list<string>(row.platforms)],
    }]);
  // The same manifest can have been published twice. Then the better scan is that of both.
  const best = new Map<string, ScannedRelease>();
  for (const release of scanned) {
    const known = best.get(release.digest);
    if (!known || known.precedence < release.precedence) best.set(release.digest, release);
  }
  return scanned.map(({ digest, version }) => ({ ...(best.get(digest) as ScannedRelease), version }));
}

/** An advisory as it must be now, and the releases that it newly says are affected. */
export interface Change {
  advisory: Advisory;
  /** Without those that an admin accepted the problem for. */
  added: { digest: string; version: string }[];
}

/** What changes in the advisories of one entry. */
export function changedAdvisories(rows: readonly Release[], stored: readonly Advisory[], now: string): Change[] {
  const releases = readReleases(rows);
  const byDigest = new Map(releases.map((release) => [release.digest, release]));
  const ids = sorted([...stored.map((known) => known.advisory_id), ...releases.flatMap(({ critical }) => [...critical.keys()])]);
  return ids.flatMap((id): Change[] => {
    const known = stored.find((advisory) => advisory.advisory_id === id);
    const before = known && known.status !== "withdrawn" ? known.entry_digests : [];
    const showing = releases.filter(({ critical }) => critical.has(id));
    const isCleared = (release: ScannedRelease | undefined) => release?.isConclusive === true && !release.critical.has(id);
    // What was affected stays so until a scan shows that it isn't.
    const affected = sorted([...showing.map(({ digest }) => digest), ...before.filter((digest) => !isCleared(byDigest.get(digest)))]);

    const next: Omit<Advisory, "version"> | undefined = affected.length === 0
      ? known && { ...known, status: "withdrawn", fixed_version: null }
      : { advisory_id: id, published_at: known?.published_at ?? now, ...describe(id, affected, showing, known) };
    if (!next) return [];
    const isSame = known && (["status", "summary", "fixed_version", "entry_digests", "content_digests"] as const)
      .every((key) => JSON.stringify(known[key]) === JSON.stringify(next[key]));
    if (isSame) return [];
    return [{
      advisory: { ...next, version: (known?.version ?? 0) + 1 },
      added: affected.filter((digest) => !before.includes(digest)).flatMap((digest) => {
        const release = byDigest.get(digest);
        return release && !release.isWaived ? [{ digest, version: release.version }] : [];
      }),
    }];
  });

  function describe(id: string, affected: string[], showing: ScannedRelease[], known: Advisory | undefined) {
    // A scan that is older than the knowledge of the problem can't tell that a release is free of it.
    const least = (values: string[]) => values.reduce((a, b) => (a < b ? a : b), values[0] ?? "");
    const [precedence, dbVersion] = [least(showing.map((item) => item.precedence)), least(showing.map((item) => item.dbVersion))];
    const isFree = (release: ScannedRelease) =>
      release.isConclusive && !release.critical.has(id) && release.precedence >= precedence && release.dbVersion >= dbVersion;

    const last = releases.findLastIndex(({ digest }) => affected.includes(digest));
    const fixed = last < 0 ? undefined : releases.slice(last + 1).find(isFree);
    const isWaived = affected.every((digest) => byDigest.get(digest)?.isWaived);
    const free = new Set(releases.filter(isFree).flatMap(({ contents }) => contents));
    const contents = affected.flatMap((digest) => byDigest.get(digest)?.contents ?? known?.content_digests ?? []);
    const [newest] = [...showing].sort((a, b) => (a.precedence < b.precedence ? 1 : -1));
    return {
      status: fixed ? "resolved" as const : isWaived ? "waived" as const : "active" as const,
      summary: newest?.critical.get(id) ?? known?.summary ?? id,
      entry_digests: affected,
      // Content that a release without the problem has too can't be what is wrong.
      content_digests: sorted(contents.filter((digest) => !free.has(digest))),
      fixed_version: fixed?.version ?? null,
    };
  }
}

/** The approved submissions are exactly what was ever published, and an approval is for the latest revision. */
const selectReleases = (env: Cloudflare.Env, kind: Kind) => `
  SELECT r.manifest_json ->> '$.version' AS version, v.entry_digest, v.precedence, v.db_version, v.status,
    (${waiverOf("v")}) IS NOT NULL AS waived, json_array_length(v.public_json, '$.missing_coverage') AS missing,
    (SELECT json_group_array(json_object('code', f.value ->> '$.code', 'summary', f.value ->> '$.summary',
        'remediation', f.value ->> '$.remediation'))
      FROM json_each(v.report_json, '$.findings') AS f
      WHERE f.value ->> '$.severity' = 'SECURITY_SCAN_SEVERITY_CRITICAL') AS critical,
    (SELECT json_group_array(c.value ->> '$.digest') FROM json_each(v.report_json, '$.content_digests') AS c
      WHERE c.value ->> '$.kind' <> 'preview_asset') AS contents,
    (SELECT json_group_array(p.value ->> '$.platform_manifest_digest')
      FROM json_each(v.report_json, '$.platform_digests') AS p) AS platforms
  FROM ${kind.submissions} AS s
  JOIN ${kind.revisions} AS r ON r.submission_id = s.id AND r.revision_number = s.latest_revision
  LEFT JOIN security_scan_records AS v ON v.id = ${currentScan("r.id", trustedVersions(env))}
  WHERE s.${kind.key} = ? AND s.status = 'approved' ORDER BY s.reviewed_at, s.rowid`;

interface StoredAdvisory extends Omit<Advisory, "entry_digests" | "content_digests"> {
  kind: Kind["noun"];
  entry_id: string;
  entry_digests_json: string;
  content_digests_json: string;
  updated_at: string;
}

const readStored = (row: StoredAdvisory): Advisory => ({
  ...row, entry_digests: list<string>(row.entry_digests_json), content_digests: list<string>(row.content_digests_json),
});

/** In the statements of a transaction: whether this writer may write. */
const WRITER = "EXISTS (SELECT 1 FROM advisory_feed WHERE writer = ?)";

/**
 * Brings the advisories of an entry in line with its scans, its releases and the exceptions. Mail
 * about newly affected releases is queued in the same transaction. Doing it again changes nothing.
 */
export async function updateAdvisories(env: Cloudflare.Env, kind: Kind, entryId: string): Promise<void> {
  for (let attempt = 0; attempt < TRIES; attempt++) {
    const [feed, releases, stored] = await env.DB.batch([
      env.DB.prepare("SELECT version FROM advisory_feed WHERE id = 1"),
      env.DB.prepare(selectReleases(env, kind)).bind(entryId),
      env.DB.prepare("SELECT * FROM advisories WHERE kind = ? AND entry_id = ?").bind(kind.noun, entryId),
    ]);
    const { version } = feed?.results[0] as { version: number };
    const now = wholeSeconds(new Date());
    const changes = changedAdvisories(
      (releases?.results ?? []) as Release[], ((stored?.results ?? []) as StoredAdvisory[]).map(readStored), now,
    );
    if (changes.length === 0) return;
    const writer = crypto.randomUUID();
    const [written] = await env.DB.batch([
      // Only if nobody wrote since it was read. Then all of it is worked out again.
      env.DB.prepare(
        "UPDATE advisory_feed SET version = version + 1, generated_at = ?, writer = ? WHERE id = 1 AND version = ?",
      ).bind(now, writer, version),
      ...changes.flatMap((change) => writeChange(env, kind, entryId, change, now, writer)),
    ]);
    if (written?.meta.changes === 1) return;
  }
  throw new Error("the advisories kept changing meanwhile");
}

function writeChange(
  env: Cloudflare.Env, kind: Kind, entryId: string, { advisory, added }: Change, now: string, writer: string,
): D1PreparedStatement[] {
  const releases = JSON.stringify(added);
  const queue = (reason: "publisher" | "watchlist", recipients: string) =>
    env.DB.prepare(
      `INSERT INTO advisory_deliveries (advisory_id, entry_digest, recipient_iss, recipient_sub, id, kind, entry_id,
         release_version, reason, created_at)
       SELECT ?1, j.value ->> '$.digest', a.issuer, a.subject, lower(hex(randomblob(16))), '${kind.noun}', ?2,
         j.value ->> '$.version', '${reason}', ?3
       FROM json_each(?4) AS j CROSS JOIN ${recipients}
       WHERE a.issuer IS NOT NULL AND a.verified_email IS NOT NULL
         AND EXISTS (SELECT 1 FROM advisory_feed WHERE writer = ?5)
       ON CONFLICT (advisory_id, entry_digest, recipient_iss, recipient_sub) DO NOTHING`,
    ).bind(advisory.advisory_id, entryId, now, releases, writer);
  return [
    env.DB.prepare(
      `INSERT INTO advisories (kind, entry_id, advisory_id, version, status, severity, summary, entry_digests_json,
         content_digests_json, fixed_version, published_at, updated_at)
       SELECT ?, ?, ?, ?, ?, 'critical', ?, ?, ?, ?, ?, ? WHERE ${WRITER}
       ON CONFLICT (kind, entry_id, advisory_id) DO UPDATE SET version = excluded.version, status = excluded.status,
         summary = excluded.summary, entry_digests_json = excluded.entry_digests_json,
         content_digests_json = excluded.content_digests_json, fixed_version = excluded.fixed_version,
         updated_at = excluded.updated_at`,
    ).bind(
      kind.noun, entryId, advisory.advisory_id, advisory.version, advisory.status, advisory.summary,
      JSON.stringify(advisory.entry_digests), JSON.stringify(advisory.content_digests), advisory.fixed_version,
      advisory.published_at, now, writer,
    ),
    // Somebody who publishes an entry and watches it gets one mail.
    ...(added.length === 0 ? [] : [
      queue("publisher", `${kind.entries} AS e ON e.id = ?2 JOIN accounts AS a ON a.id = e.owner_account`),
      queue("watchlist", `watchlist AS w ON w.kind = '${kind.noun}' AND w.entry_id = ?2 JOIN accounts AS a ON a.id = w.account_id`),
    ]),
  ];
}

/** The same after a change to a release that is done already, and must not fail because of it. The cron trigger repairs it then. */
export async function followAdvisories(env: Cloudflare.Env, kind: Kind, submissionId: string): Promise<void> {
  try {
    const entryId = await env.DB.prepare(`SELECT ${kind.key} AS id FROM ${kind.submissions} WHERE id = ? AND status = 'approved'`)
      .bind(submissionId).first<string>("id");
    if (entryId !== null) await updateAdvisories(env, kind, entryId);
  } catch (error) {
    console.error("the advisories could not be updated", error);
  }
}

/** Updates every entry that has an advisory or may need one. */
export async function updateAllAdvisories(env: Cloudflare.Env): Promise<void> {
  for (const kind of [APPS, WORKFLOWS]) {
    const { results } = await env.DB.prepare(
      `SELECT entry_id AS id FROM advisories WHERE kind = '${kind.noun}'
       UNION SELECT s.${kind.key} FROM ${kind.submissions} AS s
         JOIN ${kind.revisions} AS r ON r.submission_id = s.id AND r.revision_number = s.latest_revision
         JOIN security_scan_records AS v ON v.submission_revision_id = r.id
         WHERE s.status = 'approved' AND v.public_json ->> '$.severity_counts.critical' > 0`,
    ).all<{ id: string }>();
    for (const { id } of results) await updateAdvisories(env, kind, id);
  }
}

const KINDS = { app: CatalogEntryKind.CONTAINER_APP, workflow: CatalogEntryKind.WORKFLOW } as const;
const STATUSES = {
  active: AdvisoryStatus.ACTIVE, resolved: AdvisoryStatus.RESOLVED, waived: AdvisoryStatus.WAIVED, withdrawn: AdvisoryStatus.WITHDRAWN,
} as const;

/** GET /advisories.json: everything for everybody. It takes no parameter, so nobody tells what they have installed. */
export async function advisoryFeed(env: Cloudflare.Env): Promise<Response> {
  // One batch is one transaction, so the ETag always belongs to these advisories.
  const [meta, rows] = await env.DB.batch([
    env.DB.prepare("SELECT version, generated_at FROM advisory_feed WHERE id = 1"),
    // "app" comes before "workflow", as their numbers do.
    env.DB.prepare("SELECT * FROM advisories ORDER BY kind, entry_id, advisory_id"),
  ]);
  const feed = meta?.results[0] as { version: number; generated_at: string } | undefined;
  if (!feed) throw new Error("advisory_feed has no row");
  return json(
    AdvisoryFeedSchema,
    {
      schemaVersion: 1,
      generatedAt: feed.generated_at,
      advisories: ((rows?.results ?? []) as StoredAdvisory[]).map((row) => ({
        advisoryId: row.advisory_id,
        advisoryVersion: row.version,
        status: STATUSES[row.status],
        entryKind: KINDS[row.kind],
        entryId: row.entry_id,
        affectedEntryDigests: list<string>(row.entry_digests_json),
        affectedContentDigests: list<string>(row.content_digests_json),
        severity: SecurityScanSeverity.CRITICAL,
        summary: row.summary,
        publishedAt: row.published_at,
        updatedAt: row.updated_at,
        ...(row.fixed_version !== null && { fixedVersion: row.fixed_version }),
      })),
    },
    `"${String(FEED_FORMAT)}-${String(feed.version)}"`,
  );
}
