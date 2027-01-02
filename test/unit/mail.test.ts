// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mailConfig, sendMail, sesRequest } from "../../src/worker/mail";

const ses = { kind: "ses", region: "eu-west-1", access_key_id: "AKIDEXAMPLE", secret_access_key: "example/secret+key", from: "Apps <apps@example.com>" } as const;
const http = { kind: "http", url: "https://mail.example.com/send", token: "t0ken", from: "apps@example.com" } as const;
const mail = { id: "mail-1", to: "a@example.com", subject: "Söme", text: "Text\n2" };
const read = (config: unknown) => mailConfig({ EMAIL_CONFIG_JSON: typeof config === "string" ? config : JSON.stringify(config) } as unknown as Cloudflare.Env);

beforeEach(() => { vi.spyOn(console, "error").mockReturnValue(); });
afterEach(() => {
  const logged = JSON.stringify(vi.mocked(console.error).mock.calls.map((call) => call.map(String)));
  vi.restoreAllMocks();
  expect(logged).not.toMatch(/AKIDEXAMPLE|secret\+key|t0ken|example\.com/);
});

describe("mailConfig", () => {
  it("takes either kind, and nothing if it is not set", () => {
    expect(read(ses)).toEqual(ses);
    expect(read(http)).toEqual(http);
    for (const none of ["", "  "]) expect(read(none)).toBeUndefined();
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ["no JSON", `{"token":"t0ken"`], ["null", null], ["another kind", { ...http, kind: "smtp" }], ["http", { ...http, url: "http://mail.example.com" }],
    ["a missing token", { ...http, token: undefined }], ["a token with a line break", { ...http, token: "t0ken\nX: 1" }],
    ["a sender with a line break", { ...http, from: "a\r\nBcc: b@example.com" }], ["an unknown member", { ...ses, endpoint: "https://example.com" }],
    ["a region that is a host", { ...ses, region: "x.example.com/" }],
  ])("refuses %s without quoting it", (_, config) => {
    expect(read(config)).toBeUndefined();
    expect(console.error).toHaveBeenCalledWith("EMAIL_CONFIG_JSON is not valid");
  });
});

describe("sendMail", () => {
  it("signs a request to Amazon SES", async () => {
    const request = await sesRequest(ses, mail, new Date("2027-01-02T03:04:05.678Z"));
    expect(request.url).toBe("https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails");
    expect(request.headers.get("X-Amz-Date")).toBe("20270102T030405Z");
    // Worked out with Python's hmac from the description of Signature Version 4.
    expect(request.headers.get("Authorization")).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20270102/eu-west-1/ses/aws4_request, SignedHeaders=content-type;host;x-amz-date, " +
      "Signature=67dd51bdecf1a19f8df57a94c9f7b760c62c40985e1fb04f4bb7d55b4f226bbb",
    );
    expect(await request.json()).toMatchObject({ Destination: { ToAddresses: ["a@example.com"] } });
  });

  it.each([[200, "sent"], [202, "sent"], [302, "retry"], [400, "refused"], [401, "retry"], [422, "refused"], [429, "retry"], [500, "retry"]])(
    "takes status %i as %s", async (status, result) => {
      const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status }));
      expect(await sendMail(http, mail)).toBe(result);
      const request = fetch.mock.calls[0]?.[0] as Request;
      expect([request.url, request.headers.get("Authorization"), request.headers.get("Idempotency-Key")]).toEqual([http.url, "Bearer t0ken", "mail-1"]);
      expect(await request.json()).toEqual({ from: http.from, to: ["a@example.com"], subject: "Söme", text: "Text\n2" });
    });

  it("tries again later if the service can't be reached", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("https://mail.example.com is down"));
    expect(await sendMail(http, mail)).toBe("retry");
  });
});
