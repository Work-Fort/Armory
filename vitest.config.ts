// SPDX-License-Identifier: Apache-2.0
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "build", include: ["test/build/**/*.test.ts"] } },
      { test: { name: "unit", include: ["test/unit/**/*.test.ts"] } },
      {
        test: {
          name: "web",
          environment: "happy-dom",
          include: ["test/web/**/*.test.ts"],
          setupFiles: ["./test/web/setup.ts"],
          // Without this, an imported stylesheet is empty.
          css: true,
        },
      },
      {
        plugins: [
          cloudflareTest(async () => ({
            wrangler: { configPath: "./wrangler.toml" },
            miniflare: {
              bindings: {
                TEST_MIGRATIONS: await readD1Migrations("./migrations"),
                OIDC_ISSUER: "https://id.test/realms/armory",
              },
            },
          })),
        ],
        test: {
          name: "worker",
          include: ["test/worker/**/*.test.ts"],
          setupFiles: ["./test/worker/setup.ts"],
          // Bundled once, instead of loading its more than 100 modules one by one.
          deps: { optimizer: { ssr: { enabled: true, include: ["@workfort/proto"] } } },
        },
      },
    ],
  },
});
