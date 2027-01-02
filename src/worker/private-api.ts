// SPDX-License-Identifier: Apache-2.0
// Everything that depends on who is asking. Nothing here is cached or readable
// from another origin.
import { adminRoute } from "./admin";
import { logout, me, signIn, signInCallback, startSignIn } from "./auth";
import { uploadIcon } from "./icons";
import { errorResponse, methodNotAllowed, noStore } from "./responses";
import { requireAdmin } from "./session";
import {
  createSubmission,
  getSubmission,
  listMySubmissions,
  updateSubmission,
  withdrawSubmission,
} from "./submissions";
import { createEvidenceUrl, getVerification, listOwnVerifications } from "./verification-reads";
import { listWatchlist, unwatchEntry, watchEntry } from "./watchlist";
import { claimHandoff, getDraft } from "./workflow-handoffs";
import {
  createWorkflowSubmission, getWorkflowSubmission, listMyWorkflowSubmissions, updateWorkflowSubmission,
  withdrawWorkflowSubmission,
} from "./workflow-submissions";

type Handler = (request: Request, env: Cloudflare.Env) => Promise<Response>;
type Methods = Partial<Record<string, Handler>>;

const ADMIN = "/api/v1/admin/";

/** Answers a path under /auth/ or /api/, or returns undefined if there is none. */
export async function privateApi(request: Request, env: Cloudflare.Env): Promise<Response | undefined> {
  const { origin, pathname } = new URL(request.url);
  if (!/^\/(?:auth|api)\//.test(pathname)) return undefined;

  // Checked before routing, so no later route can forget it.
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method) && request.headers.get("Origin") !== origin) {
    return errorResponse(403, "origin_mismatch", "the Origin header is missing or from another site");
  }

  let methods: Methods | undefined;
  if (pathname.startsWith(ADMIN)) {
    // Also before routing, for the same reason.
    const admin = await requireAdmin(request, env);
    if (admin instanceof Response) return admin;
    methods = adminRoute(pathname.slice(ADMIN.length), admin);
  } else {
    methods = route(pathname);
  }
  if (!methods) return undefined;
  const handler = methods[request.method];
  return handler
    ? noStore(await handler(request, env))
    : methodNotAllowed(Object.keys(methods).join(", "));
}

const readable = (handler: Handler): Methods => ({ GET: handler, HEAD: handler });

function route(pathname: string): Methods | undefined {
  switch (pathname) {
    // No HEAD for the two that set cookies.
    case "/auth/login":
      return { GET: signIn, POST: startSignIn };
    case "/auth/callback":
      return { GET: signInCallback };
    case "/auth/logout":
      return { POST: logout };
    case "/api/v1/me":
      return readable(me);
    case "/api/v1/watchlist":
      return { ...readable(listWatchlist), POST: watchEntry, DELETE: unwatchEntry };
    case "/api/v1/icons":
      return { POST: uploadIcon };
    case "/api/v1/submissions":
      return { POST: createSubmission };
    case "/api/v1/submissions/mine":
      return readable(listMySubmissions);
    case "/api/v1/workflow-handoffs/claim":
      return { POST: claimHandoff };
    case "/api/v1/workflow-submissions":
      return { POST: createWorkflowSubmission };
    case "/api/v1/workflow-submissions/mine":
      return readable(listMyWorkflowSubmissions);
  }
  const [, verification, evidence] =
    /^\/api\/v1\/verifications\/([^/]+)(?:\/evidence\/([^/]+)\/url)?$/.exec(pathname) ?? [];
  if (verification !== undefined) {
    return evidence === undefined
      ? readable((request, env) => getVerification(request, env, verification))
      : { POST: (request, env) => createEvidenceUrl(request, env, verification, evidence) };
  }
  const draft = /^\/api\/v1\/workflow-drafts\/([\w-]{1,64})$/.exec(pathname)?.[1];
  if (draft !== undefined) return readable((request, env) => getDraft(request, env, draft));
  const [, workflow, withdraw] = /^\/api\/v1\/workflow-submissions\/([\w-]{1,64})(\/withdraw)?$/.exec(pathname) ?? [];
  if (workflow !== undefined) {
    return withdraw === undefined
      ? {
          ...readable((request, env) => getWorkflowSubmission(request, env, workflow)),
          PUT: (request, env) => updateWorkflowSubmission(request, env, workflow),
        }
      : { POST: (request, env) => withdrawWorkflowSubmission(request, env, workflow) };
  }
  const [, id, action] = /^\/api\/v1\/submissions\/([\w-]{1,64})(?:\/(withdraw|verifications))?$/.exec(pathname) ?? [];
  if (id === undefined) return undefined;
  if (action === "verifications") return readable((request, env) => listOwnVerifications(request, env, id));
  if (action) return { POST: (request, env) => withdrawSubmission(request, env, id) };
  return {
    ...readable((request, env) => getSubmission(request, env, id)),
    PUT: (request, env) => updateSubmission(request, env, id),
  };
}
