// SPDX-License-Identifier: Apache-2.0
// Uploaded icons, until a published app or workflow uses them. public-api.ts serves them from then on.
import { UploadIconResponseSchema } from "@workfort/proto";
import { readBytes } from "./body";
import { errorResponse, noStore } from "./responses";
import { currentUser, requirePublisher } from "./session";
import { JSON_TYPE, messageJson, sha256Hex } from "./wire";

const ICON_MAX = 128 * 1024;
const DAILY_MAX = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

const dayAgo = (now: Date) => new Date(now.getTime() - DAY_MS).toISOString();

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const RIFF = [0x52, 0x49, 0x46, 0x46];
const WEBP = [0x57, 0x45, 0x42, 0x50];

/** The type of an image from its signature. What the client calls it doesn't matter. */
export function iconType(bytes: Uint8Array): "png" | "webp" | undefined {
  const has = (signature: number[], offset = 0) =>
    signature.every((byte, i) => bytes[offset + i] === byte);
  if (has(PNG)) return "png";
  return has(RIFF) && has(WEBP, 8) ? "webp" : undefined;
}

/** POST /api/v1/icons */
export async function uploadIcon(request: Request, env: Cloudflare.Env): Promise<Response> {
  const user = await requirePublisher(request, env);
  if (user instanceof Response) return user;
  const bytes = await readBytes(request, ICON_MAX);
  if (bytes instanceof Response) return bytes;
  const ext = iconType(bytes);
  if (!ext) return errorResponse(415, "unsupported_icon", "the icon must be a PNG or WebP image");

  const sha256 = await sha256Hex(bytes);
  const now = new Date();
  const [recorded] = await env.DB.batch([
    // Uploading an icon again doesn't count twice, but gives it another day.
    env.DB.prepare(
      `INSERT INTO icon_uploads (sha256, github_user_id, created_at)
       SELECT ?1, ?2, ?3 WHERE (SELECT count(*) FROM icon_uploads
         WHERE github_user_id = ?2 AND created_at >= ?4 AND sha256 <> ?1) < ${String(DAILY_MAX)}
       ON CONFLICT (sha256, github_user_id) DO UPDATE SET created_at = excluded.created_at`,
    ).bind(sha256, user.id, now.toISOString(), dayAgo(now)),
    env.DB.prepare(
      `INSERT OR IGNORE INTO icons (sha256, ext, content_type, bytes, size_bytes, uploaded_by_github_id, created_at)
       SELECT ?1, ?3, ?4, ?5, ?6, ?2, ?7
       WHERE EXISTS (SELECT 1 FROM icon_uploads WHERE sha256 = ?1 AND github_user_id = ?2)`,
    ).bind(sha256, user.id, ext, `image/${ext}`, bytes, bytes.length, now.toISOString()),
  ]);
  if (recorded?.meta.changes !== 1) {
    return errorResponse(429, "daily_limit", `you can upload at most ${String(DAILY_MAX)} icons in 24 hours`);
  }
  const body = messageJson(UploadIconResponseSchema, { sha256, ext, url: `/icons/${sha256}.${ext}` });
  return new Response(body, { status: 201, headers: { "Content-Type": JSON_TYPE } });
}

/**
 * An icon that isn't public, for those who uploaded it and for admins. Returns
 * undefined for everybody else, who must not learn that it exists.
 */
export async function iconPreview(request: Request, env: Cloudflare.Env): Promise<Response | undefined> {
  const [, sha256, ext] = /^\/icons\/([0-9a-f]{64})\.(png|webp)$/.exec(new URL(request.url).pathname) ?? [];
  if (sha256 === undefined || ext === undefined) return undefined;
  const user = await currentUser(request, env);
  if (!user || (user.isBlocked && !user.isAdmin)) return undefined;
  const bytes = await env.DB.prepare(
    `SELECT bytes FROM icons WHERE sha256 = ?1 AND ext = ?2 AND (?3 OR EXISTS (
       SELECT 1 FROM icon_uploads WHERE sha256 = ?1 AND github_user_id = ?4))`,
  )
    .bind(sha256, ext, user.isAdmin ? 1 : 0, user.id)
    .first<number[]>("bytes");
  return bytes
    ? noStore(new Response(new Uint8Array(bytes), { headers: { "Content-Type": `image/${ext}` } }))
    : undefined;
}

/** Deletes the icons that no app, workflow or submission uses a day after their last upload. */
export async function deleteUnusedIcons(env: Cloudflare.Env, now = new Date()): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM icons WHERE created_at < ?1
         AND NOT EXISTS (SELECT 1 FROM icon_uploads AS u WHERE u.sha256 = icons.sha256 AND u.created_at >= ?1)
         AND NOT EXISTS (SELECT 1 FROM apps WHERE apps.icon_sha256 = icons.sha256)
         AND NOT EXISTS (SELECT 1 FROM submission_revisions AS r WHERE r.icon_sha256 = icons.sha256)
         AND NOT EXISTS (SELECT 1 FROM workflows AS w WHERE w.icon_sha256 = icons.sha256)
         AND NOT EXISTS (SELECT 1 FROM workflow_submission_revisions AS r WHERE r.icon_sha256 = icons.sha256)
         AND NOT EXISTS (SELECT 1 FROM workflow_pictures AS p WHERE p.sha256 = icons.sha256)`,
    ).bind(dayAgo(now)),
    env.DB.prepare("DELETE FROM icon_uploads WHERE sha256 NOT IN (SELECT sha256 FROM icons)"),
  ]);
}
