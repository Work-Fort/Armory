// SPDX-License-Identifier: Apache-2.0

/**
 * Answers from this data center's cache, or builds and caches the response.
 * Nothing is ever purged, because a purge only reaches one data center: a change
 * is live everywhere when the response's max-age has passed.
 *
 * `key` must be a URL made only of checked and normalized values. With the
 * request's own URL, any extra query parameter would get past the cache to D1.
 */
export async function edgeCached(
  ctx: ExecutionContext,
  key: string,
  build: () => Promise<Response>,
): Promise<Response> {
  const cached = await caches.default.match(key);
  if (cached) return cached;
  const response = await build();
  if (response.status === 200) ctx.waitUntil(caches.default.put(key, response.clone()));
  return response;
}

/** Turns a 200 into a 304 if the client already has it. */
export function revalidate(request: Request, response: Response): Response {
  const etag = response.headers.get("ETag");
  const known = request.headers.get("If-None-Match");
  if (response.status !== 200 || etag === null || known === null) return response;
  // Compared weakly, because Cloudflare makes an ETag weak when it compresses.
  const opaque = (tag: string) => tag.trim().replace(/^W\//, "");
  if (known.trim() !== "*" && !known.split(",").some((tag) => opaque(tag) === opaque(etag))) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.delete("Content-Type");
  headers.delete("Content-Length");
  return new Response(null, { status: 304, headers });
}
