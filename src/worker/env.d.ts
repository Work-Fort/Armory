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
    /** Bearer tokens that may hand in verifications, separated by commas. Without one, all are refused. */
    VERIFICATION_INGEST_TOKENS?: string;
    /** More trusted verifier suites: a JSON array of MicrofrontendVerificationSuite. */
    VERIFICATION_TRUSTED_SUITES_JSON?: string;
    /** Secret. Bearer tokens of the coordinator that may hand in security scans, separated by commas. Without one, all are refused. */
    SECURITY_SCAN_INGEST_TOKENS?: string;
    /** More trusted policies for security scans: a JSON object by version. */
    SECURITY_SCAN_POLICIES_JSON?: string;
    /** Names of the stores that may hold evidence, separated by commas. Without one, no report with evidence is taken. */
    VERIFICATION_EVIDENCE_STORES?: string;
    /**
     * Secret. How to sign links to evidence: a JSON object of store names, each with
     * { endpoint, bucket, region?, access_key_id, secret_access_key }. Without its store, evidence has no link.
     */
    VERIFICATION_EVIDENCE_SIGNING_CONFIG_JSON?: string;
    /** The public storage of release artifacts. Without it, no artifact is ever deleted. */
    ARTIFACTS_BUCKET?: R2Bucket;
    /** Secret. Bearer tokens that may register release artifacts, separated by commas. Without one, only admins may. */
    ARTIFACT_PUBLISH_TOKENS?: string;
    /** The Cloudflare zone of the artifacts' domain. Without it and the token, delisting purges nothing from its edge cache. */
    ARTIFACT_PURGE_ZONE_ID?: string;
    /** Secret. A Cloudflare API token that may only purge that zone's cache. */
    ARTIFACT_PURGE_API_TOKEN?: string;
  }
}
