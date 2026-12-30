// SPDX-License-Identifier: Apache-2.0
// The evidence that the coordinator checked itself: "Bound evidence" in
// workfort/armory/v1/verification.proto.
import type { MicrofrontendVerificationReport } from "@workfort/proto";
import { DIGEST } from "./verification-report";
import { sha256Hex } from "./wire";

export interface EvidenceBinding {
  evidence_id: string;
  store: string;
  key: string;
  digest: string;
  /** A uint64 in decimal. */
  size_bytes: string;
  media_type: string;
}

export interface EvidenceBindings {
  /** The same text for every order of the same bindings. */
  json: string;
  /** SHA-256 of `json` in hex. */
  digest: string;
}

/** The bindings of an unbound record. */
export const UNBOUND = "[]";

const KEYS = ["evidence_id", "store", "key", "digest", "size_bytes", "media_type"] as const;
const UINT64_MAX = 0xffff_ffff_ffff_ffffn;

/** A positive uint64 in decimal. Proto's JSON has it as a string, but readers also accept a number. */
function readSize(value: unknown): string | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 1 ? String(value) : undefined;
  if (typeof value !== "string" || !/^[1-9]\d{0,19}$/.test(value)) return undefined;
  return BigInt(value) <= UINT64_MAX ? value : undefined;
}

function readBinding(value: unknown): EvidenceBinding | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  if (Object.keys(input).length !== KEYS.length || !KEYS.every((key) => Object.hasOwn(input, key))) return undefined;
  const { evidence_id, store, key, digest, media_type } = input;
  const size_bytes = readSize(input.size_bytes);
  const isText = (text: unknown): text is string => typeof text === "string" && text.isWellFormed();
  const isFilled = (text: unknown): text is string => isText(text) && text !== "";
  // The contract vectors have an empty ID as one that isn't in the report, not as a
  // malformed request.
  return isText(evidence_id) && isFilled(store) && isFilled(key) && isFilled(media_type) &&
    isFilled(digest) && DIGEST.test(digest) && size_bytes !== undefined
    ? { evidence_id, store, key, digest, size_bytes, media_type }
    : undefined;
}

/** The bound_evidence of a request, or what is wrong with it. IDs may still be there twice. */
export function readBindings(value: unknown): EvidenceBinding[] | { location: string; message: string } {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return { location: "body.bound_evidence", message: "must be a list" };
  const bindings: EvidenceBinding[] = [];
  for (const [index, item] of value.entries()) {
    const binding = readBinding(item);
    // Only the first, because there can be thousands.
    if (!binding) {
      return {
        location: `body.bound_evidence[${String(index)}]`,
        message: `must have exactly valid ${KEYS.join(", ")}`,
      };
    }
    bindings.push(binding);
  }
  return bindings;
}

/** One text for all orders of the bindings. An ID that is there twice stays there twice. */
export function canonicalBindings(bindings: readonly EvidenceBinding[]): string {
  const sorted = [...bindings].sort((a, b) =>
    a.evidence_id < b.evidence_id ? -1 : Number(a.evidence_id > b.evidence_id),
  );
  // Written out, so that the order of the keys is fixed.
  return JSON.stringify(
    sorted.map(({ evidence_id, store, key, digest, size_bytes, media_type }) =>
      ({ evidence_id, store, key, digest, size_bytes, media_type })),
  );
}

export async function evidenceBindings(bindings: readonly EvidenceBinding[]): Promise<EvidenceBindings> {
  const json = canonicalBindings(bindings);
  return { json, digest: await sha256Hex(json) };
}

/** The only bindings that fit the report. */
export const reportBindings = ({ evidence }: Pick<MicrofrontendVerificationReport, "evidence">): EvidenceBinding[] =>
  evidence.flatMap(({ id, object }) =>
    object
      ? [{
          evidence_id: id,
          store: object.store,
          key: object.key,
          digest: object.digest,
          size_bytes: String(object.sizeBytes),
          media_type: object.mediaType,
        }]
      : [],
  );

/** Whether the stored bindings have exactly this one for its ID. */
export function isBound(json: string, wanted: EvidenceBinding): boolean {
  let stored: unknown;
  try {
    stored = JSON.parse(json);
  } catch {
    return false;
  }
  const bindings = readBindings(stored);
  if (!Array.isArray(bindings)) return false;
  const found = bindings.filter(({ evidence_id }) => evidence_id === wanted.evidence_id);
  return found.length === 1 && canonicalBindings(found) === canonicalBindings([wanted]);
}
