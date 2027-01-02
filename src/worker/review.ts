// SPDX-License-Identifier: Apache-2.0
// What an admin should look at before approving a revision. The contract has no
// field for a diff, so each change is a warning. The client has both manifests.
import type { CatalogApp } from "@workfort/proto";

export interface Warning {
  code: string;
  message: string;
}

export interface Reviewed {
  app: CatalogApp;
  iconSha256: string | null;
  submitter: { githubLogin: string | null; handle: string | null; subject: string | null } | undefined;
  /** The app as it is published now. */
  published?: { app: CatalogApp; iconSha256: string | null } | undefined;
  /** Set if the app exists, but is delisted. */
  delisted?: { reason: string | null } | undefined;
  /** The latest results of the revision, for each platform manifest and channel. */
  verifications: readonly { platform: string; shellChannel: string; outcome: string }[];
  comparisons: readonly { candidate: { platform: string }; result: string }[];
}

/**
 * Who an image belongs to: the first part of its path on the registry. Undefined
 * if the path has only one part, as Docker's official images do.
 */
export function imageOwner(image: string): string | undefined {
  const parts = image.replace(/@.*$/, "").split("/");
  // Docker's rule for whether the first part is a registry or already the path.
  if (parts.length > 1 && /[.:]|^localhost$/.test(parts[0] ?? "")) parts.shift();
  return parts.length > 1 ? parts[0] : undefined;
}

/** What changed between two lists whose items have unique names, in words. */
function listChanges(before: readonly { name: string }[], after: readonly { name: string }[]): string | undefined {
  const index = (items: readonly { name: string }[]) =>
    new Map(items.map((item) => [item.name, JSON.stringify(item, Object.keys(item).sort())]));
  const [old, current] = [index(before), index(after)];
  const names = {
    added: [...current.keys()].filter((name) => !old.has(name)),
    removed: [...old.keys()].filter((name) => !current.has(name)),
    changed: [...current.keys()].filter((name) => old.has(name) && old.get(name) !== current.get(name)),
  };
  const words = Object.entries(names)
    .filter(([, list]) => list.length > 0)
    .map(([what, list]) => `${what} ${list.join(", ")}`);
  return words.length > 0 ? words.join("; ") : undefined;
}

const isRegression = (result: string) => result === "passed_to_failed" || result === "passed_to_inconclusive";

/** What the results say. A platform without a stable result isn't fine: nothing is known about it. */
function verificationWarnings({ app, verifications, comparisons }: Reviewed): Warning[] {
  const stable = verifications.filter(({ shellChannel }) => shellChannel === "stable");
  const platformsOf = (results: readonly { platform: string }[]) => new Set(results.map(({ platform }) => platform));
  const tested = platformsOf(stable);
  const missing = (app.container?.platforms ?? []).filter((platform) => !tested.has(platform));
  const failed = platformsOf(stable.filter(({ outcome }) => outcome === "failed"));
  const inconclusive = platformsOf(stable.filter(({ outcome }) => outcome !== "failed" && outcome !== "passed"));
  const regressed = platformsOf(
    comparisons.filter(({ result }) => isRegression(result)).map(({ candidate }) => candidate),
  );
  const each = (platforms: Iterable<string>, code: string, label: string) =>
    [...platforms].map((platform) => ({ code, message: `${label}: ${platform}` }));
  return [
    ...each(missing, "verification_missing", "Not verified"),
    ...each(failed, "verification_failed", "Verification failed"),
    ...each(inconclusive, "verification_inconclusive", "Verification inconclusive"),
    ...each(regressed, "candidate_regression", "Candidate regression"),
  ];
}

export function reviewWarnings(reviewed: Reviewed): Warning[] {
  const { app, iconSha256, submitter, published, delisted } = reviewed;
  const warnings: Warning[] = [];
  const warn = (code: string, message: string) => {
    warnings.push({ code, message });
  };
  const image = app.container?.image ?? "";

  if (delisted) {
    warn("previously_delisted", `This app was delisted: ${delisted.reason ?? "no reason was recorded"}`);
  }
  const owner = imageOwner(image);
  // Only a verified login says something about the owner. Anybody can choose a handle.
  const login = submitter?.githubLogin?.toLowerCase();
  const submitterLogin = submitter?.githubLogin ?? submitter?.handle ?? submitter?.subject ?? "unknown";
  if (login === undefined || owner?.toLowerCase() !== login) {
    warn(
      "registry_owner_mismatch",
      owner === undefined
        ? `The path of the image names no owner to compare with the submitter, ${submitterLogin}`
        : `The image belongs to ${owner}, but the submitter is ${submitterLogin}`,
    );
  }

  if (published) {
    const before = published.app.container;
    if (before?.image !== image) {
      warn("image_changed", `container.image: ${before?.image ?? "none"} became ${image}`);
    }
    const env = listChanges(before?.env ?? [], app.container?.env ?? []);
    if (env !== undefined) warn("env_changed", `container.env: ${env}`);
    const volumes = listChanges(before?.volumes ?? [], app.container?.volumes ?? []);
    if (volumes !== undefined) warn("volumes_changed", `container.volumes: ${volumes}`);
    if (published.iconSha256 !== iconSha256) {
      const change = published.iconSha256 === null ? "added" : iconSha256 === null ? "removed" : "replaced";
      warn("icon_changed", `icon: ${change}`);
    }
  }
  return [...warnings, ...verificationWarnings(reviewed)];
}
