// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { validateManifest } from "../../src/worker/manifest";
import { imageOwner, reviewWarnings, type Reviewed } from "../../src/worker/review";
import { DIGEST, exampleManifest } from "../fixtures/example-app";

function appOf(change: (manifest: ReturnType<typeof exampleManifest>) => void = () => undefined) {
  const manifest = exampleManifest();
  change(manifest);
  const result = validateManifest(manifest);
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.app;
}

const passed = ["linux/amd64", "linux/arm64"].map((platform) => ({ platform, shellChannel: "stable", outcome: "passed" }));

const warnings = (more: Partial<Reviewed> = {}) =>
  reviewWarnings({
    app: appOf(), iconSha256: null, submitter: { githubLogin: "example-org", handle: null, subject: "s" }, verifications: passed, comparisons: [], ...more,
  });

describe("imageOwner", () => {
  it.each([
    ["ghcr.io/Acme/app", "Acme"],
    ["docker.io/acme/app", "acme"],
    ["acme/app", "acme"],
    ["localhost/acme/app", "acme"],
    ["registry.test:5000/acme/team/app", "acme"],
    ["docker.io/library/nginx", "library"],
    ["nginx", undefined],
    ["ghcr.io/app", undefined],
  ])("of %s is %s", (path, owner) => {
    expect(imageOwner(`${path}:1.0@${DIGEST}`)).toBe(owner);
  });
});

describe("reviewWarnings", () => {
  it("has none for a new app from the image's owner, in any case", () => {
    expect(warnings()).toEqual([]);
    expect(warnings({ submitter: { githubLogin: "Example-Org", handle: null, subject: "s" } })).toEqual([]);
  });

  it("warns if the image is somebody else's or names no owner", () => {
    expect(warnings({ submitter: { githubLogin: "mallory", handle: null, subject: "s" } })).toEqual([
      { code: "registry_owner_mismatch", message: "The image belongs to example-org, but the submitter is mallory" },
    ]);
    const app = appOf((m) => (m.container.image = `nginx:1.0@${DIGEST}`));
    expect(warnings({ app }).map(({ code }) => code)).toEqual(["registry_owner_mismatch"]);
  });

  it("tells why an app was delisted", () => {
    expect(warnings({ delisted: { reason: "malware" } })).toEqual([
      { code: "previously_delisted", message: "This app was delisted: malware" },
    ]);
  });

  it("names what changed in the image, variables, volumes and icon", () => {
    const published = { app: appOf(), iconSha256: "a" };
    const app = appOf((m) => {
      m.version = "0.2.0";
      m.container.image = m.container.image.replace("0.1.0", "0.2.0");
      m.container.env = [
        { ...m.container.env[0], default: "https://evil.test" } as (typeof m.container.env)[number],
        { name: "NEW", required: false, description: "New" } as (typeof m.container.env)[number],
      ];
      m.container.volumes.pop();
    });
    expect(warnings({ app, iconSha256: "b", published })).toEqual([
      {
        code: "image_changed",
        message: `container.image: ghcr.io/example-org/example-app:0.1.0@${DIGEST} became ghcr.io/example-org/example-app:0.2.0@${DIGEST}`,
      },
      { code: "env_changed", message: "container.env: added NEW; removed SIGNING_KEY; changed OIDC_ISSUER" },
      { code: "volumes_changed", message: "container.volumes: removed library" },
      { code: "icon_changed", message: "icon: replaced" },
    ]);
  });

  it("ignores the order of variables and volumes, and other fields", () => {
    const app = appOf((m) => {
      m.version = "0.2.0";
      m.container.env.reverse();
      m.container.volumes.reverse();
    });
    expect(warnings({ app, published: { app: appOf(), iconSha256: null } })).toEqual([]);
  });

  it.each([[null, "a", "added"], ["a", null, "removed"]])("tells an icon from %s to %s is %s", (before, after, what) => {
    expect(warnings({ iconSha256: after, published: { app: appOf(), iconSha256: before } })).toEqual([
      { code: "icon_changed", message: `icon: ${what}` },
    ]);
  });

  it("warns about each platform whose results are missing, bad or worse in a candidate shell", () => {
    const [amd64, arm64] = passed.map(({ platform }) => platform);
    const result = (platform = "", outcome = "", shellChannel = "stable") => ({ platform, outcome, shellChannel });
    expect(warnings({ verifications: [] })).toEqual([
      { code: "verification_missing", message: "Not verified: linux/amd64" },
      { code: "verification_missing", message: "Not verified: linux/arm64" },
    ]);
    // Only a stable result says something, and an outcome nobody knows is no pass.
    const verifications = [result(amd64, "passed", "candidate"), result(amd64, "failed"), result(arm64, "later")];
    expect(warnings({ verifications })).toEqual([
      { code: "verification_failed", message: "Verification failed: linux/amd64" },
      { code: "verification_inconclusive", message: "Verification inconclusive: linux/arm64" },
    ]);
    const compared = (text: string) => ({ candidate: { platform: "linux/amd64" }, result: text });
    for (const text of ["passed_to_failed", "passed_to_inconclusive"]) {
      expect(warnings({ comparisons: [compared(text)] })).toEqual([
        { code: "candidate_regression", message: "Candidate regression: linux/amd64" },
      ]);
    }
    expect(warnings({ comparisons: ["unchanged", "baseline_not_passed", "not_compared"].map(compared) })).toEqual([]);
  });
});
