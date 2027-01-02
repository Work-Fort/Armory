// SPDX-License-Identifier: Apache-2.0
// The policies for security scans that Armory trusts: "Policies" in
// workfort/armory/v1/security_scan.proto. A report only names one, by its version.
import { SEMVER } from "./manifest";

export type TargetKind = "CONTAINER" | "WORKFLOW" | "REMOTE_MCP";

export interface SecurityPolicy {
  /** The severities that fail a scan. */
  blocks: readonly string[];
  /** The checks that each kind of target needs. */
  needs: Readonly<Record<TargetKind, readonly string[]>>;
}

export type Policies = ReadonlyMap<string, SecurityPolicy>;

const BUILT_IN: Readonly<Record<string, SecurityPolicy>> = {
  "1.0.0": {
    blocks: ["CRITICAL", "HIGH"],
    needs: {
      CONTAINER: ["sbom", "vulnerabilities", "secrets", "image_config"],
      WORKFLOW: ["bundle_schema", "effects", "secrets"],
      REMOTE_MCP: ["transport", "auth_metadata"],
    },
  },
};

/** Open keys, such as the name of a check or a category. */
export const OPEN_KEY = /^[a-z][a-z0-9_]{0,63}$/;
const KINDS: readonly TargetKind[] = ["CONTAINER", "WORKFLOW", "REMOTE_MCP"];

function isPolicy(value: unknown): value is SecurityPolicy {
  const { blocks, needs } = (value ?? {}) as { blocks?: unknown; needs?: Partial<Record<string, unknown>> };
  const isListOf = (list: unknown, allowed: (item: string) => boolean) =>
    Array.isArray(list) && list.length > 0 && list.every((item) => typeof item === "string" && allowed(item));
  return (
    // What is critical always blocks, and only what a report never leaves out can.
    isListOf(blocks, (severity) => severity === "CRITICAL" || severity === "HIGH") &&
    (blocks as string[]).includes("CRITICAL") &&
    KINDS.every((kind) => isListOf(needs?.[kind], (check) => OPEN_KEY.test(check)))
  );
}

/**
 * The built-in policies and those in `config`, a JSON object by version. Throws if one is
 * not valid or changes a built-in one: a policy that is left out silently would be hard to notice.
 */
export function trustedPolicies(config?: string): Policies {
  const more: unknown = config?.trim() ? JSON.parse(config) : {};
  if (typeof more !== "object" || more === null || Array.isArray(more)) {
    throw new Error("the trusted policies must be a JSON object");
  }
  const policies = new Map(Object.entries(BUILT_IN));
  for (const [version, policy] of Object.entries(more as Record<string, unknown>)) {
    if (!SEMVER.test(version) || policies.has(version) || !isPolicy(policy)) {
      throw new Error(`the trusted policy ${version} is not valid`);
    }
    policies.set(version, policy);
  }
  return policies;
}

/** The trusted policies for reading. A wrong configuration must not take the catalog down. */
export function policiesForReading(env: Cloudflare.Env): Policies {
  try {
    return trustedPolicies(env.SECURITY_SCAN_POLICIES_JSON);
  } catch (error) {
    console.error("SECURITY_SCAN_POLICIES_JSON is not valid", error);
    return trustedPolicies();
  }
}
