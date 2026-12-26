// SPDX-License-Identifier: Apache-2.0
import { health } from "./health";
import { publicApi } from "./public-api";
import { privateApi } from "./private-api";
import { errorResponse, methodNotAllowed, notFound, withSecurityHeaders } from "./responses";

/** Paths that are never the SPA's. Keep run_worker_first in wrangler.toml in step. */
const WORKER_PATHS = /^\/(?:catalog\.json$|(?:api|auth|icons|assets)\/)/;

async function route(
  request: Request,
  env: Cloudflare.Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const { pathname } = new URL(request.url);

  if (pathname === "/health") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return methodNotAllowed();
    }
    return health(env);
  }

  const response = (await publicApi(request, env, ctx)) ?? (await privateApi(request, env));
  if (response) return response;

  // /assets/ is here because a request for an existing file never gets this
  // far: a missing script must be a 404, not index.html.
  if (WORKER_PATHS.test(pathname)) return notFound();

  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request, env, ctx) {
    let response: Response;
    try {
      response = await route(request, env, ctx);
    } catch (error) {
      console.error("unhandled error", error);
      response = errorResponse(500, "internal_error", "internal error");
    }
    return withSecurityHeaders(request, response);
  },
} satisfies ExportedHandler<Cloudflare.Env>;
