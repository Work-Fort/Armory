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

const warnings = (more: Partial<Reviewed> = {}) =>
  reviewWarnings({ app: appOf(), iconSha256: null, submitterLogin: "example-org", ...more });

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
    expect(warnings({ submitterLogin: "Example-Org" })).toEqual([]);
  });

  it("warns if the image is somebody else's or names no owner", () => {
    expect(warnings({ submitterLogin: "mallory" })).toEqual([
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
});
