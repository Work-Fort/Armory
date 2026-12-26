// SPDX-License-Identifier: Apache-2.0
declare namespace Cloudflare {
  /** Types `exports` from "cloudflare:workers". */
  interface GlobalProps {
    mainModule: typeof import("./index");
  }

  /** The bindings in wrangler.toml. */
  interface Env {
    DB: D1Database;
    ASSETS: Fetcher;
    /** Flood guard on app search. Only bound in production. */
    SEARCH_RATE_LIMITER?: RateLimit;
  }
}
