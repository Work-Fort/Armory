// SPDX-License-Identifier: Apache-2.0
// What the Worker and scripts/mirror-release-artifacts.ts must agree on. Node runs that
// script without a bundler, so this file must import nothing.

/** Of the manifest, the config and the layers of one platform, each digest once. */
export const PLATFORM_SIZE_MAX = 1024 * 1024 * 1024;
export const LAYERS_MAX = 256;

export const MANIFEST_TYPES: readonly string[] = [
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
];

export type Role = "manifest" | "config" | "layer";

/** The path of an object below artifact_base_url. */
export const artifactPath = (role: Role, digest: string) =>
  `${role === "manifest" ? "manifests" : "blobs"}/${digest.replace(":", "/")}`;

/** The key of an object in the bucket. */
export const artifactKey = (role: Role, digest: string) => `v1/${artifactPath(role, digest)}`;
