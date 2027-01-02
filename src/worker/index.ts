// SPDX-License-Identifier: Apache-2.0
import { updateAllAdvisories } from "./advisories";
import { deliverAdvisories } from "./advisory-mail";
import { health } from "./health";
import { deleteUnusedIcons, iconPreview } from "./icons";
import { publicApi } from "./public-api";
import { privateApi } from "./private-api";
import { deleteDelistedManifests, deleteExpiredObjects, releaseArtifactsApi } from "./release-artifacts";
import { errorResponse, methodNotAllowed, notFound, withSecurityHeaders } from "./responses";
import { securityScansApi } from "./security-scans";
import { verificationsApi } from "./verifications";
import { deleteEndedHandoffs, handoffApi } from "./workflow-handoffs";
import { deleteUnusedBundles } from "./workflow-submissions";

/** Paths that are never the SPA's. Keep run_worker_first in wrangler.toml in step. */
const WORKER_PATHS = /^\/(?:(?:catalog|advisories)\.json$|(?:api|auth|icons|assets|workflows\/sha256)\/)/;

/** How much mail each run of the cron trigger sends at most. */
const MAIL_PER_RUN = 300;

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

  const handoff = await handoffApi(request, env);
  if (handoff) return handoff;

  const open = await publicApi(request, env, ctx);
  // Its 404 is also the answer to everybody who may not see an unpublished icon.
  if (open) return (open.status === 404 && (await iconPreview(request, env))) || open;

  const response =
    (await verificationsApi(request, env)) ??
    (await securityScansApi(request, env, ctx)) ??
    (await releaseArtifactsApi(request, env)) ??
    (await privateApi(request, env));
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

  /** Runs every hour: see the crons in wrangler.toml. */
  async scheduled(_controller, env) {
    // None may keep the others from running.
    const results = await Promise.allSettled([
      deleteUnusedIcons(env), deleteDelistedManifests(env), deleteExpiredObjects(env), deleteUnusedBundles(env),
      deleteEndedHandoffs(env),
      // Also if it fails: older mail can wait for it.
      updateAllAdvisories(env).finally(() => deliverAdvisories(env, MAIL_PER_RUN)),
    ]);
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  },
} satisfies ExportedHandler<Cloudflare.Env>;
