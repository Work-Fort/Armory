// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

it("index_html_enables_aurora_theme", () => {
  const root = /<html[^>]*>/.exec(read("web/index.html"))?.[0];
  expect(root).toContain('data-void-theme="aurora"');
  expect(root).not.toContain("data-void-skin");
  // The attribute does nothing without the theme's stylesheet, which is not in the main entry.
  expect(read("web/src/main.ts")).toContain('import "@voidable/theme/themes/aurora.css";');
  expect(read("node_modules/@voidable/theme/dist/themes/aurora.css")).toContain('[data-void-theme="aurora"]');
});

it("web_app_bundles_inter_and_jetbrains_mono", () => {
  // Armory runs on its own site, so no host app loads the fonts for it.
  expect(read("web/src/main.ts")).toContain('import "@voidable/theme/fonts.css";');
  const fonts = read("node_modules/@voidable/theme/dist/fonts.css");
  expect(fonts).toMatch(/font-family:\s*["']?Inter\b/);
  expect(fonts).toMatch(/font-family:\s*["']?JetBrains Mono\b/);
});
