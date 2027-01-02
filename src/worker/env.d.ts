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
    /** Flood guard on handoffs of workflows. Only bound in production. */
    HANDOFF_RATE_LIMITER?: RateLimit;
    /** The OpenID Connect issuer whose accounts sign in, exactly as in its "iss" claim. Accounts of any other don't count. */
    OIDC_ISSUER?: string;
    /** Armory's client at the issuer. Without all three, sign-in answers 503. */
    OIDC_CLIENT_ID?: string;
    /** Secret. */
    OIDC_CLIENT_SECRET?: string;
    /** Subjects at OIDC_ISSUER of the first admins, separated by commas. */
    ADMIN_SUBJECTS?: string;
    /**
     * Which accounts belong to users from before accounts: <GitHub user ID>=<subject>, separated by
     * commas. Only for pairs that the operator verified: the account gets what that user owned.
     */
    LEGACY_GITHUB_LINKS?: string;
    /** Secret. How to send mail: see src/worker/mail.ts. Without it, none is sent and advisories wait. */
    EMAIL_CONFIG_JSON?: string;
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
