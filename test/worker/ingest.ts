// SPDX-License-Identifier: Apache-2.0
// Handing in verifications as the coordinating service does.
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { sha256Hex } from "../../src/worker/wire";
import { VECTOR_STORE, vectorSuites, type VectorSubmission } from "../fixtures/verification-vectors";
import { send, type SendOptions } from "./client";

export const PATH = "/api/v1/verifications";
const NOW = "2026-12-29T04:00:00.000Z";
export const TOKEN = "test-token-1";

export const bindings: Partial<Cloudflare.Env> = {
  VERIFICATION_INGEST_TOKENS: TOKEN,
  VERIFICATION_EVIDENCE_STORES: VECTOR_STORE,
  VERIFICATION_TRUSTED_SUITES_JSON: JSON.stringify(vectorSuites),
};

export type Body = Record<string, unknown>;
export interface Verification {
  id: string;
  created_at: string;
  outcome: string;
  shell_channel: string;
}

export const post = (json: unknown, { headers, bindings: more, ...options }: SendOptions = {}) =>
  send(PATH, {
    method: "POST",
    origin: null,
    json,
    headers: { Authorization: `Bearer ${TOKEN}`, ...headers },
    bindings: { ...bindings, ...more },
    ...options,
  });

export async function refused(response: Promise<Response>, status: number, code: string) {
  const answer = await response;
  const problem = await answer.json<{ code: string; detail: string }>();
  expect([answer.status, problem.code], JSON.stringify(problem)).toEqual([status, code]);
  return problem;
}

export async function verificationOf(response: Promise<Response>, status = 201): Promise<Verification> {
  const answer = await response;
  const text = await answer.text();
  expect(answer.status, text).toBe(status);
  return (JSON.parse(text) as { verification: Verification }).verification;
}

export const digestOf = async (data: string | Uint8Array<ArrayBuffer>) => `sha256:${await sha256Hex(data)}`;

export function base64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/**
 * The vectors name a submission's image beside its manifest. Armory reads it from
 * the manifest, so it is put in there, and the reports get the new digest.
 */
export const storedManifest = ({ manifest, image }: VectorSubmission) =>
  JSON.stringify({ ...(JSON.parse(manifest) as object), container: { image } });

export async function putSubmission(submission: VectorSubmission) {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO submissions (id, app_id, submitter_github_id, submitter_github_login, status,
         latest_revision, created_at, updated_at) VALUES (?1, ?1, 1, 'x', ?2, ?3, ?4, ?4)
       ON CONFLICT (id) DO UPDATE SET status = ?2, latest_revision = ?3`,
    ).bind(submission.id, submission.status, submission.revision, NOW),
    env.DB.prepare(
      `INSERT INTO submission_revisions (id, submission_id, revision_number, manifest_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(
      `rev_${submission.id}_${String(submission.revision)}`, submission.id, submission.revision,
      storedManifest(submission), NOW,
    ),
  ]);
}

export function padded(bytes: Uint8Array<ArrayBuffer>, size: number) {
  const result = new Uint8Array(size).fill(0x20);
  result.set(bytes);
  return result;
}

/** Runs `change` after the submission was read and before the transaction. */
export const racing = (change: () => Promise<unknown>): D1Database =>
  new Proxy(env.DB, {
    get(db, key) {
      if (key === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          await change();
          return db.batch(statements);
        };
      }
      const value: unknown = Reflect.get(db, key);
      return typeof value === "function" ? (value.bind(db) as unknown) : value;
    },
  });
