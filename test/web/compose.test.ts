// SPDX-License-Identifier: Apache-2.0
import { expect, it } from "vitest";
import { composeFile, envFile, envLine, fillPlaceholders, initialInputs, inputProblems, MASK, random32, usedPlaceholders } from "../../web/src/lib/compose";
import { DIGEST } from "../fixtures/example-app";
import { exampleApp } from "./setup";

const app = exampleApp();

it("generates 32 random bytes as hex", () => {
  expect(random32()).toMatch(/^[0-9a-f]{64}$/);
  expect(random32()).not.toBe(random32());
});

it("starts with generated secrets and the defaults, and tells what is missing", () => {
  const inputs = initialInputs(app);
  expect(inputs.env.SIGNING_KEY).toMatch(/^[0-9a-f]{64}$/);
  expect(inputs.env.OIDC_ISSUER).toBe("${WORKFORT_OIDC_ISSUER}");
  expect(usedPlaceholders(app)).toEqual(["WORKFORT_OIDC_ISSUER"]);
  expect(Object.keys(inputProblems(app, inputs))).toEqual(["env:OIDC_ISSUER"]);

  inputs.env.OIDC_ISSUER = fillPlaceholders("${WORKFORT_OIDC_ISSUER}", { WORKFORT_OIDC_ISSUER: "https://id.example" });
  expect(inputProblems(app, inputs)).toEqual({});
  expect(Object.keys(inputProblems(app, { ...inputs, binds: { library: "books" } }))).toEqual(["bind:library"]);
});

it("writes a Compose file without any secret in it", () => {
  const inputs = { env: { SIGNING_KEY: "hunter2" }, binds: { library: "/srv/$books" } };
  expect(composeFile(app, inputs)).toBe(`# Example App 0.1.0 (example-app) from WorkFort Armory.
# Start it with \`docker compose up -d\`, then register it with your fort:
# App Store > Add custom app, URL http://<this-host>:8080
services:
  example-app:
    image: "ghcr.io/example-org/example-app:0.1.0@${DIGEST}"
    restart: unless-stopped
    env_file: .env
    ports:
      - "8080:8080"
    volumes:
      - "example-app-data:/data"
      - "/srv/$$books:/library:ro"
volumes:
  example-app-data: {}
`);
  expect(composeFile(app, { env: {}, binds: {} })).not.toContain("/library");
});

it("masks secrets only in the .env that is shown", () => {
  const inputs = { env: { OIDC_ISSUER: "https://id.example", SIGNING_KEY: "hunter2" }, binds: {} };
  expect(envFile(app, inputs)).toContain("\nSIGNING_KEY=hunter2\n");
  const shown = envFile(app, inputs, { mask: true });
  expect(shown).toContain(`\nSIGNING_KEY=${MASK}\n`);
  expect(shown).toContain("\nOIDC_ISSUER=https://id.example\n");
  expect(shown).not.toContain("hunter2");
});

it("keeps text and values on their own line", () => {
  expect(envLine("A", 'x "y" $z\nB=1')).toBe('A="x \\"y\\" \\$z\\nB=1"');
  const hostile = exampleApp({ label: "X\nservices: {}" });
  expect(composeFile(hostile, { env: {}, binds: {} })).toContain("# X services: {} 0.1.0");
});
