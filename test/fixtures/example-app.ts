// SPDX-License-Identifier: Apache-2.0

export const DIGEST = `sha256:${"0123456789abcdef".repeat(4)}`;

/** A manifest that uses every field except tags, as parsed from JSON. */
export const exampleManifest = (name = "example-app") => ({
  id: name,
  name,
  label: "Example App",
  version: "0.1.0",
  tagline: "Sample third-party WorkFort MFE app",
  description: "Demonstrates pinned images.\n\nAnd a second paragraph. ❤️",
  category: "productivity",
  author: { name: "Example Org", url: "https://example.org" },
  license: "Apache-2.0",
  repo_url: "https://github.com/example-org/example-app",
  docs_url: "https://example.org/docs",
  min_voidable_ui: "0.37.0",
  min_scope_version: "0.37.0",
  commands: [
    { name: "example", description: "Create an example", usage: "<title>" },
    { name: "example-list", description: "List your examples" },
  ],
  container: {
    image: `ghcr.io/example-org/example-app:0.1.0@${DIGEST}`,
    platforms: ["linux/amd64", "linux/arm64"],
    port: 8080,
    health_path: "/ui/health",
    volumes: [
      { name: "data", mount_path: "/data", kind: "data", read_only: false, description: "State" },
      {
        name: "library",
        mount_path: "/library",
        kind: "bind",
        read_only: true,
        required: false,
        description: "Optional host directory",
      },
    ],
    env: [
      {
        name: "OIDC_ISSUER",
        required: true,
        default: "${WORKFORT_OIDC_ISSUER}",
        description: "Fort OIDC issuer URL",
      },
      {
        name: "SIGNING_KEY",
        required: true,
        secret: true,
        generate: "random32",
        description: "HMAC key",
      },
    ],
  },
});
