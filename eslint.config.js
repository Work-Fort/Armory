// SPDX-License-Identifier: Apache-2.0
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig(
  globalIgnores(["web/dist/", ".wrangler/", "test/fixtures/scope-catalog.ts"]),
  tseslint.configs.strictTypeChecked,
  { languageOptions: { parserOptions: { project: ["tsconfig.json", "tsconfig.node.json", "web/tsconfig.json"] } } },
  { files: ["**/*.js"], extends: [tseslint.configs.disableTypeChecked] },
);
