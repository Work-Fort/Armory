// SPDX-License-Identifier: Apache-2.0
// Calls to Armory's own API. The bodies are workfort.armory.v1 messages.
import type { DescMessage, JsonValue, MessageShape } from "@bufbuild/protobuf";
import { fromWireJson, ProblemSchema } from "@workfort/proto";

export interface FieldProblem {
  /** Such as "body.app.container.image". Empty if no single field is wrong. */
  location: string;
  message: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly problems: FieldProblem[] = [],
  ) {
    super(message);
  }
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  json?: JsonValue;
  body?: Blob;
  signal?: AbortSignal;
}

async function send(path: string, { method = "GET", json, body, signal }: RequestOptions): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      signal: signal ?? null,
      body: json === undefined ? (body ?? null) : JSON.stringify(json),
      headers: json === undefined ? {} : { "Content-Type": "application/json" },
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError(0, "network", "WorkFort Apps could not be reached. Check your connection and try again.");
  }
  if (!response.ok) throw await problem(response);
  return response;
}

async function problem(response: Response): Promise<ApiError> {
  try {
    const { code, detail, errors } = fromWireJson(ProblemSchema, (await response.json()) as JsonValue);
    if (code && detail) {
      return new ApiError(
        response.status,
        code,
        detail,
        errors.map(({ location, message }) => ({ location: location, message })),
      );
    }
  } catch {
    // Not a Problem, such as an error page of the network in between.
  }
  return new ApiError(response.status, "unknown", `WorkFort Apps answered with status ${String(response.status)}.`);
}

/** Sends a request and reads the message it answers with. */
export async function call<Desc extends DescMessage>(
  schema: Desc,
  path: string,
  options: RequestOptions = {},
): Promise<MessageShape<Desc>> {
  const response = await send(path, options);
  return fromWireJson(schema, (await response.json()) as JsonValue);
}

/** Sends a request whose answer has no body. */
export async function run(path: string, options: RequestOptions): Promise<void> {
  await send(path, options);
}

/** Sends a request that makes something, and returns the Location of that. */
export async function locationOf(path: string, options: RequestOptions): Promise<string> {
  return (await send(path, options)).headers.get("Location") ?? "";
}

/** A query string from the values that are set. */
export function query(values: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && value !== "") params.set(name, String(value));
  }
  const text = params.toString();
  return text && `?${text}`;
}

/** The limits of a publisher, and those on how often anybody may ask. */
const LIMITS = ["too_many_pending", "daily_limit", "too_many_revisions", "rate_limited"];

/** An error as a sentence for the page. */
export function errorText(error: unknown): string {
  if (error instanceof ApiError && LIMITS.includes(error.code)) return "You've reached the limit for now.";
  const text = error instanceof Error ? error.message : "Something went wrong.";
  return text.charAt(0).toUpperCase() + text.slice(1);
}
