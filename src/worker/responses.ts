// SPDX-License-Identifier: Apache-2.0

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

export function errorResponse(status: number, message: string, headers?: HeadersInit): Response {
  return noStore(Response.json({ error: message }, { status, headers }));
}
