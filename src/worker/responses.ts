// SPDX-License-Identifier: Apache-2.0
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { ProblemSchema, toWireJsonString, type ProblemErrorSchema } from "@workfort/proto";
import type { ManifestError } from "./manifest";

/** Static files get the same values from web/public/_headers (a test compares them). */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export const HSTS = "max-age=31536000; includeSubDomains";

/** The Worker's entry point passes every response through this. */
export function withSecurityHeaders(request: Request, response: Response): Response {
  // Copied, because the headers of a fetched response are immutable.
  const secured = new Response(response.body, response);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    secured.headers.set(name, value);
  }
  if (new URL(request.url).protocol === "https:") {
    secured.headers.set("Strict-Transport-Security", HSTS);
  }
  return secured;
}

/** For everything that depends on who is asking: auth, publisher and admin routes. */
export function noStore(response: Response): Response {
  const uncached = new Response(response.body, response);
  uncached.headers.set("Cache-Control", "no-store");
  return uncached;
}

const TITLES = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  413: "Content Too Large",
  415: "Unsupported Media Type",
  422: "Unprocessable Content",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
} as const;

export type ProblemErrorInit = MessageInitShape<typeof ProblemErrorSchema>;

export interface ErrorOptions {
  /** One entry per invalid value. Leave out the location if no single field is wrong. */
  errors?: ProblemErrorInit[];
  headers?: HeadersInit;
}

/** Every error of the API: a workfort.common.v1.Problem (RFC 9457). `code` is for programs. */
export function errorResponse(
  status: keyof typeof TITLES,
  code: string,
  detail: string,
  { errors = [], headers }: ErrorOptions = {},
): Response {
  const problem = create(ProblemSchema, { title: TITLES[status], status, detail, code, errors });
  const response = noStore(new Response(toWireJsonString(ProblemSchema, problem), { status, headers }));
  response.headers.set("Content-Type", "application/problem+json; charset=utf-8");
  return response;
}

export const notFound = () => errorResponse(404, "not_found", "not found");

export const methodNotAllowed = (allow = "GET, HEAD") =>
  errorResponse(405, "method_not_allowed", "method not allowed", { headers: { Allow: allow } });

/** The problems of a refused manifest. `prefix` is where the request had the manifest. */
export const manifestErrors = (errors: readonly ManifestError[], prefix = "body.app"): ProblemErrorInit[] =>
  errors.map(({ path, message }) =>
    path ? { location: `${prefix}.${path}`, message } : { message: `the manifest ${message}` },
  );

/** The answer to a refused manifest. */
export const manifestProblem = (errors: readonly ManifestError[], prefix?: string) =>
  errorResponse(422, "invalid_manifest", "the app manifest is not valid", {
    errors: manifestErrors(errors, prefix),
  });
