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
    /** Flood guard on sign-in. Only bound in production. */
    SIGN_IN_RATE_LIMITER?: RateLimit;
    /** The GitHub OAuth app. Without both, sign-in answers 503. */
    GITHUB_CLIENT_ID?: string;
    GITHUB_CLIENT_SECRET?: string;
    /** Numeric GitHub user IDs of the first admins, separated by commas. */
    ADMIN_GITHUB_IDS?: string;
  }
}
