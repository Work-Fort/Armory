// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canonicalRequest, encodeRfc3986, signingStore, signLink, type SigningStore,
} from "../../src/worker/evidence-signing";

const store: SigningStore = {
  endpoint: "https://account.r2.example.com",
  bucket: "evidence-bucket",
  region: "auto",
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "example/secret+key",
};
const QUERY =
  "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIDEXAMPLE%2F20261230%2Fauto%2Fs3%2Faws4_request" +
  "&X-Amz-Date=20261230T120000Z&X-Amz-Expires=300&X-Amz-SignedHeaders=host";
const HARD_KEY = "runs/a b/(1)!*'~+é%2F&=?#.txt";
const HARD_PATH = "/evidence-bucket/runs/a%20b/%281%29%21%2A%27~%2B%C3%A9%252F%26%3D%3F%23.txt";

describe("signLink", () => {
  // The signatures are those of botocore's S3SigV4QueryAuth for the same input.
  it.each([
    ["runs/run_1/att_3/0.png", "/evidence-bucket/runs/run_1/att_3/0.png",
      "ad8e7026e0c3ffe0250aa9cc1e5725bd98ad608586559d7fe94754ffeea5b7a6"],
    [HARD_KEY, HARD_PATH, "7925429ebf349620da988b14a4271cfe155637aba15eb03b35d88f01568c935e"],
  ])("signs %s as the AWS SDK does", async (key, path, signature) => {
    const { url, expiresAt } = await signLink(store, key, new Date("2026-12-30T12:00:00.999Z"));
    expect(url).toBe(`https://account.r2.example.com${path}?${QUERY}&X-Amz-Signature=${signature}`);
    // Clients send the URL as it is.
    expect(new URL(url).href).toBe(url);
    expect(expiresAt).toBe("2026-12-30T12:05:00Z");
  });

  it("signs the method, path, query, host and nothing else", () => {
    expect(canonicalRequest(store, HARD_KEY, "20261230T120000Z").text).toBe(
      `GET\n${HARD_PATH}\n${QUERY}\nhost:account.r2.example.com\n\nhost\nUNSIGNED-PAYLOAD`,
    );
    const local = { ...store, endpoint: "https://storage.test:9000" };
    expect(canonicalRequest(local, "x", "20261230T120000Z").text).toContain("\nhost:storage.test:9000\n");
  });

  it("encodes all but the unreserved characters", () => {
    expect(encodeRfc3986("AZaz09-._~")).toBe("AZaz09-._~");
    expect(encodeRfc3986("!'()*/ +%ü")).toBe("%21%27%28%29%2A%2F%20%2B%25%C3%BC");
  });
});

describe("signingStore", () => {
  const entry = {
    endpoint: "https://account.r2.example.com", bucket: "evidence-bucket",
    access_key_id: "AKIDEXAMPLE", secret_access_key: "example/secret+key",
  };
  const read = (config: unknown, trusted = ["evidence"], name = "evidence") =>
    signingStore(typeof config === "string" ? config : JSON.stringify(config), new Set(trusted), name);

  beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => undefined); });
  afterEach(() => {
    const text = JSON.stringify(vi.mocked(console.error).mock.calls.map((call) => call.map(String)));
    vi.restoreAllMocks();
    expect(text).not.toMatch(/AKIDEXAMPLE|secret\+key|example\.com/);
  });

  it("reads a store, by default in R2's region", () => {
    expect(read({ evidence: entry })).toEqual(store);
    expect(read({ evidence: { ...entry, endpoint: `${entry.endpoint}/`, region: "eu-west-1" } }))
      .toEqual({ ...store, region: "eu-west-1" });
  });

  it("gives nothing for a store that is not trusted or not configured", () => {
    expect(signingStore(undefined, new Set(["evidence"]), "evidence")).toBeUndefined();
    expect(read({ evidence: entry }, [])).toBeUndefined();
    expect(read({ other: entry })).toBeUndefined();
    expect(read({ Evidence: entry }, ["Evidence"], "Evidence")).toBeUndefined();
    expect(read({}, ["constructor"], "constructor")).toBeUndefined();
  });

  it.each<readonly [string, unknown]>([
    ["not JSON", '{"evidence":{"secret_access_key":"example/secret+key"'],
    ["a list", [entry]],
    ["null", "null"],
    ["no object", { evidence: "example/secret+key" }],
    ["an unknown key", { evidence: { ...entry, session_token: "x" } }],
    ...["http://a.example.com", "https://a.example.com?", "https://a.example.com?x=1", "https://a.example.com#",
      "https://a.example.com/bucket", "https://user:pass@a.example.com", "https://", "a.example.com", "", 1, undefined]
      .map((endpoint) => [`the endpoint ${String(endpoint)}`, { evidence: { ...entry, endpoint } }] as const),
    ...["", "a/b", "..", 1, undefined].map((bucket) => [`the bucket ${String(bucket)}`, { evidence: { ...entry, bucket } }] as const),
    ...["", "a/b", null].map((region) => [`the region ${String(region)}`, { evidence: { ...entry, region } }] as const),
    ...["", "a/b", 1, undefined].map((id) => [`the key ID ${String(id)}`, { evidence: { ...entry, access_key_id: id } }] as const),
    ...["", "a\n", 1, undefined].map((key) => [`the secret ${String(key)}`, { evidence: { ...entry, secret_access_key: key } }] as const),
  ])("fails closed with %s", (_, config) => {
    expect(read(config)).toBeUndefined();
    expect(console.error).toHaveBeenCalledOnce();
  });
});
