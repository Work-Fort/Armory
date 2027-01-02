// SPDX-License-Identifier: Apache-2.0
// Signs links to evidence: a GET of one object, directly at an S3-compatible store
// such as R2, with AWS Signature Version 4 in the query. A link is a secret, and so
// is the configuration: neither may get into a log or an error.
import { STORE_NAME } from "./verification-report";
import { sha256Hex } from "./wire";

export const LINK_SECONDS = 300;

export interface SigningStore {
  /** An https origin. */
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

const KEYS = ["endpoint", "bucket", "region", "access_key_id", "secret_access_key"];
const TEXT = /^[\x21-\x7e]+$/;

/** The origin of an endpoint. A path is refused too: the bucket has its own field. */
function readEndpoint(value: unknown): string | undefined {
  // URL drops an empty query or fragment, so those are looked for in the text.
  if (typeof value !== "string" || !TEXT.test(value) || /[?#@\\]/.test(value) || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" && url.pathname === "/" ? url.origin : undefined;
}

function readStore(value: unknown): SigningStore | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => !KEYS.includes(key))) return undefined;
  // R2 has only this region.
  const { bucket, region = "auto", access_key_id: accessKeyId, secret_access_key: secretAccessKey } = input;
  const endpoint = readEndpoint(input.endpoint);
  return endpoint !== undefined &&
    typeof bucket === "string" && /^[A-Za-z0-9][\w.-]*$/.test(bucket) &&
    typeof region === "string" && /^[A-Za-z0-9-]+$/.test(region) &&
    typeof accessKeyId === "string" && TEXT.test(accessKeyId) && !accessKeyId.includes("/") &&
    typeof secretAccessKey === "string" && TEXT.test(secretAccessKey)
    ? { endpoint, bucket, region, accessKeyId, secretAccessKey }
    : undefined;
}

/**
 * How to sign for a store, from VERIFICATION_EVIDENCE_SIGNING_CONFIG_JSON. Nothing if
 * it isn't configured correctly or isn't one of the `trusted` stores.
 */
export function signingStore(
  config: string | undefined,
  trusted: ReadonlySet<string>,
  name: string,
): SigningStore | undefined {
  if (!config || !STORE_NAME.test(name) || !trusted.has(name)) return undefined;
  let stores: unknown;
  try {
    stores = JSON.parse(config);
  } catch {
    // The error itself quotes the text, which has the keys.
    console.error("VERIFICATION_EVIDENCE_SIGNING_CONFIG_JSON is not JSON");
    return undefined;
  }
  if (typeof stores !== "object" || stores === null || Array.isArray(stores)) {
    console.error("VERIFICATION_EVIDENCE_SIGNING_CONFIG_JSON is not a JSON object");
    return undefined;
  }
  if (!Object.hasOwn(stores, name)) return undefined;
  const store = readStore((stores as Record<string, unknown>)[name]);
  if (!store) console.error("VERIFICATION_EVIDENCE_SIGNING_CONFIG_JSON is not valid for the store", name);
  return store;
}

/** Percent-encodes all but the unreserved characters of RFC 3986. */
export const encodeRfc3986 = (text: string) =>
  encodeURIComponent(text).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

async function hmac(key: string | ArrayBuffer, text: string): Promise<ArrayBuffer> {
  const encoder = new TextEncoder();
  const bytes = typeof key === "string" ? encoder.encode(key) : key;
  const imported = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", imported, encoder.encode(text));
}

const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** A time in the form of the signature, like 20130524T000000Z. */
export const amzTime = (date: Date) => `${date.toISOString().slice(0, 19).replace(/[:-]/g, "")}Z`;

/** The signature of a canonical request, in AWS Signature Version 4. */
export async function signatureOf(secretAccessKey: string, scope: string, time: string, canonical: string): Promise<string> {
  const toSign = ["AWS4-HMAC-SHA256", time, scope, await sha256Hex(canonical)].join("\n");
  let signingKey: string | ArrayBuffer = `AWS4${secretAccessKey}`;
  for (const part of scope.split("/")) signingKey = await hmac(signingKey, part);
  return hex(await hmac(signingKey, toSign));
}

/** What is signed, and the parts of the link. `time` is like 20130524T000000Z. */
export function canonicalRequest(store: SigningStore, key: string, time: string) {
  const { host } = new URL(store.endpoint);
  const path = `/${[store.bucket, ...key.split("/")].map(encodeRfc3986).join("/")}`;
  const scope = `${time.slice(0, 8)}/${store.region}/s3/aws4_request`;
  // In the order of their names, as the signature needs it.
  const query = Object.entries({
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${store.accessKeyId}/${scope}`,
    "X-Amz-Date": time,
    "X-Amz-Expires": String(LINK_SECONDS),
    "X-Amz-SignedHeaders": "host",
  }).map(([name, value]) => `${name}=${encodeRfc3986(value)}`).join("&");
  return { path, query, scope, text: ["GET", path, query, `host:${host}`, "", "host", "UNSIGNED-PAYLOAD"].join("\n") };
}

/** A link to one object that works for LINK_SECONDS from `now`, and when it stops. */
export async function signLink(store: SigningStore, key: string, now: Date): Promise<{ url: string; expiresAt: string }> {
  // The signature has whole seconds, so the end is counted from those.
  const seconds = Math.floor(now.getTime() / 1000);
  const iso = (time: number) => new Date(time * 1000).toISOString().replace(".000Z", "Z");
  const time = amzTime(now);
  const { path, query, scope, text } = canonicalRequest(store, key, time);
  const signature = await signatureOf(store.secretAccessKey, scope, time, text);
  return {
    url: `${store.endpoint}${path}?${query}&X-Amz-Signature=${signature}`,
    expiresAt: iso(seconds + LINK_SECONDS),
  };
}
