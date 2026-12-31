// SPDX-License-Identifier: Apache-2.0
import { expect, it } from "vitest";
import { diffApps } from "../../web/src/lib/diff";
import { exampleManifest } from "../fixtures/example-app";
import { exampleApp } from "./setup";

const changes = (change: object) =>
  diffApps(exampleApp(), exampleApp(change)).filter((row) => row.change !== "same");
const container = exampleManifest().container;

it("shows a change of every field that the API doesn't warn about", () => {
  const change = {
    label: "New", version: "9.0.0", tagline: "New", description: "New", category: "new", tags: ["new"], license: "MIT",
    repo_url: "https://new.example", docs_url: "https://new.example", min_scope_version: "9.0.0",
    min_voidable_ui: "9.0.0", author: { name: "New", url: "https://new.example" },
    commands: [{ name: "example", description: "New", usage: "<new>" }],
    container: { ...container, port: 9, health_path: "/new", platforms: ["linux/arm64"] },
  };
  expect(changes(change).map(({ field }) => field).sort()).toEqual([
    "author.name", "author.url", "category", "commands (names)", "commands.example-list.description",
    "commands.example.description", "commands.example.usage", "container.health_path", "container.platforms",
    "container.port", "description", "docs_url", "label", "license", "min_scope_version", "min_voidable_ui",
    "repo_url", "tagline", "tags", "version",
  ]);
});

it("puts what runs in a fort first, with both values", () => {
  const [signingKey, ...env] = [...container.env].reverse();
  const rows = changes({
    tagline: "New",
    container: {
      ...container,
      image: "ghcr.io/other/app:1.0.0",
      env: [{ ...signingKey, secret: false }, ...env, { name: "ADDED", description: "New" }],
    },
    icon_url: `https://armory.test/icons/${"a".repeat(64)}.png`,
  });
  expect(rows).toEqual([
    { field: "icon", before: undefined, after: `${"a".repeat(64)}.png`, change: "added", critical: true },
    { field: "container.image", before: container.image, after: "ghcr.io/other/app:1.0.0", change: "changed", critical: true },
    { field: "container.env (names)", before: "OIDC_ISSUER, SIGNING_KEY", after: "SIGNING_KEY, OIDC_ISSUER, ADDED", change: "changed", critical: true },
    { field: "container.env.SIGNING_KEY.secret", before: "true", after: "false", change: "changed", critical: true },
    { field: "container.env.ADDED.description", before: undefined, after: "New", change: "added", critical: true },
    { field: "tagline", before: exampleManifest().tagline, after: "New", change: "changed", critical: false },
  ]);
});

it("lists the fields that stay the same, and every field of a new app", () => {
  expect(diffApps(exampleApp(), exampleApp()).every(({ change }) => change === "same")).toBe(true);
  expect(diffApps(undefined, exampleApp()).every(({ change }) => change === "added")).toBe(true);
});
