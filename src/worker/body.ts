// SPDX-License-Identifier: Apache-2.0
// Reading request bodies.
import { textProblem, type TextRule } from "./manifest";
import { errorResponse, type ProblemErrorInit } from "./responses";

const JSON_MAX = 64 * 1024;

/** For reasons and notes. */
export const REASON = { max: 1000, multiline: true } as const;

/**
 * The bytes of the request's body that arrive, whatever Content-Length says. Returns
 * nothing, and reads no further, as soon as there are more than `max`.
 */
export async function readAtMost(request: Request, max: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (request.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > max) return undefined;
    chunks.push(chunk);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

/** The request's body, or the response that refuses it. */
export async function readBytes(request: Request, max: number): Promise<Uint8Array<ArrayBuffer> | Response> {
  const isTooLarge = Number(request.headers.get("Content-Length") ?? 0) > max;
  return (
    (isTooLarge ? undefined : await readAtMost(request, max)) ??
    errorResponse(413, "body_too_large", `the body must be at most ${String(max)} bytes`)
  );
}

/** The request's JSON body, or the response that refuses it. */
export async function readJson(request: Request, max = JSON_MAX): Promise<{ json: unknown } | Response> {
  const bytes = await readBytes(request, max);
  if (bytes instanceof Response) return bytes;
  try {
    return { json: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown };
  } catch {
    return errorResponse(400, "invalid_json", "the body must be JSON in UTF-8");
  }
}

/** GitHub's numeric user IDs, in decimal. */
export const GITHUB_ID = /^[1-9]\d{0,14}$/;

/**
 * The fields of a small JSON body. Each method returns a usable value even after
 * an error, so use the values only if `refusal` returns nothing.
 */
export class Fields {
  private readonly errors: ProblemErrorInit[] = [];

  private constructor(private readonly input: Record<string, unknown>) {}

  static async read(request: Request, known: readonly string[]): Promise<Fields | Response> {
    const body = await readJson(request);
    if (body instanceof Response) return body;
    if (typeof body.json !== "object" || body.json === null || Array.isArray(body.json)) {
      return errorResponse(422, "invalid_request", "the body must be a JSON object");
    }
    const fields = new Fields(body.json as Record<string, unknown>);
    if (Object.keys(fields.input).some((key) => !known.includes(key))) {
      fields.fail("body", `must have no keys other than ${known.join(", ")}`);
    }
    return fields;
  }

  private fail(location: string, message: string): void {
    this.errors.push({ location, message });
  }

  text(key: string, rule: Omit<TextRule, "optional">): string {
    const value = this.input[key];
    const problem = value === undefined ? "is required" : textProblem(value, rule);
    if (problem === undefined) return value as string;
    this.fail(`body.${key}`, problem);
    return "";
  }

  /** The value as it was sent. Check it yourself. */
  raw(key: string): unknown {
    return this.input[key];
  }

  optionalText(key: string, rule: Omit<TextRule, "optional">): string | undefined {
    return this.input[key] === undefined ? undefined : this.text(key, rule);
  }

  positiveInteger(key: string): number {
    const value = this.input[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
    this.fail(`body.${key}`, value === undefined ? "is required" : "must be a positive integer");
    return 1;
  }

  /** A uint64 is a string in Proto's JSON, but readers also accept a number. */
  githubId(key: string): number {
    const value = this.input[key];
    if ((typeof value === "string" || typeof value === "number") && GITHUB_ID.test(String(value))) {
      return Number(value);
    }
    this.fail(`body.${key}`, value === undefined ? "is required" : "must be a numeric GitHub user ID");
    return 1;
  }

  refusal(): Response | undefined {
    return this.errors.length > 0
      ? errorResponse(422, "invalid_request", "the request is not valid", { errors: this.errors })
      : undefined;
  }
}
