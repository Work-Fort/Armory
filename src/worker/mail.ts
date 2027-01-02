// SPDX-License-Identifier: Apache-2.0
// Sends one mail through the service in EMAIL_CONFIG_JSON, a JSON object with one of:
//   { "kind": "http", "url", "token", "from" }: POSTs { from, to: [address], subject, text } with a
//     bearer token and an Idempotency-Key.
//   { "kind": "ses", "region", "access_key_id", "secret_access_key", "from" }: the API of Amazon SES.
// Neither the configuration, an address nor an answer of the service may get into a log or an error.
import { amzTime, signatureOf } from "./evidence-signing";
import { sha256Hex } from "./wire";

const TIMEOUT_MS = 10_000;

export interface Mail {
  /** The same for every try of the same mail. */
  id: string;
  to: string;
  subject: string;
  text: string;
}

export type MailConfig =
  | { kind: "http"; url: string; token: string; from: string }
  | { kind: "ses"; region: string; access_key_id: string; secret_access_key: string; from: string };

const TEXT = /^[\x21-\x7e]+$/;
const FIELDS: Readonly<Record<MailConfig["kind"], Readonly<Record<string, RegExp>>>> = {
  http: { url: /^https:\/\/[^\s@#]+$/, token: TEXT, from: /^[^\r\n]*[^\s@]+@[^\s@]+$/ },
  ses: { region: /^[a-z0-9-]+$/, access_key_id: /^[A-Za-z0-9]+$/, secret_access_key: TEXT, from: /^[^\r\n]*[^\s@]+@[^\s@]+$/ },
};

/** Undefined if no mail is configured, or not correctly. */
export function mailConfig(env: Cloudflare.Env): MailConfig | undefined {
  if (!env.EMAIL_CONFIG_JSON?.trim()) return undefined;
  try {
    const config = JSON.parse(env.EMAIL_CONFIG_JSON) as Record<string, unknown>;
    const { kind, ...others } = config;
    const fields = kind === "http" || kind === "ses" ? FIELDS[kind] : undefined;
    const isValid = fields && Object.keys(others).every((key) => Object.hasOwn(fields, key)) &&
      Object.entries(fields).every(([key, form]) => typeof config[key] === "string" && form.test(config[key]));
    if (isValid) return config as MailConfig;
  } catch {
    // The error itself quotes the text, which has the keys.
  }
  console.error("EMAIL_CONFIG_JSON is not valid");
  return undefined;
}

function httpRequest({ url, token, from }: MailConfig & { kind: "http" }, { id, to, subject, text }: Mail): Request {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "Idempotency-Key": id },
    body: JSON.stringify({ from, to: [to], subject, text }),
  });
}

/** With AWS Signature Version 4 in the headers. */
export async function sesRequest(config: MailConfig & { kind: "ses" }, { to, subject, text }: Mail, now: Date): Promise<Request> {
  const host = `email.${config.region}.amazonaws.com`;
  const path = "/v2/email/outbound-emails";
  const body = JSON.stringify({
    FromEmailAddress: config.from,
    Destination: { ToAddresses: [to] },
    Content: { Simple: { Subject: { Data: subject, Charset: "UTF-8" }, Body: { Text: { Data: text, Charset: "UTF-8" } } } },
  });
  const time = amzTime(now);
  const scope = `${time.slice(0, 8)}/${config.region}/ses/aws4_request`;
  const names = "content-type;host;x-amz-date";
  const canonical = [
    "POST", path, "", "content-type:application/json", `host:${host}`, `x-amz-date:${time}`, "", names, await sha256Hex(body),
  ].join("\n");
  const signature = await signatureOf(config.secret_access_key, scope, time, canonical);
  return new Request(`https://${host}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Amz-Date": time,
      Authorization: `AWS4-HMAC-SHA256 Credential=${config.access_key_id}/${scope}, SignedHeaders=${names}, Signature=${signature}`,
    },
    body,
  });
}

/** "refused" if the same mail would be refused again, and "retry" for anything that can pass. */
export async function sendMail(config: MailConfig, mail: Mail): Promise<"sent" | "refused" | "retry"> {
  try {
    const request = config.kind === "http" ? httpRequest(config, mail) : await sesRequest(config, mail, new Date());
    const { ok, status } = await fetch(request, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (ok) return "sent";
    console.error("the mail service refused a mail", status);
    return status === 400 || status === 422 ? "refused" : "retry";
  } catch {
    console.error("no usable answer from the mail service");
    return "retry";
  }
}
