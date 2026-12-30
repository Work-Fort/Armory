// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")) as {
    version: string;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };

// The theme styles the markup of the same ui version, and `voidable check`
// (mise run lint:voidable) knows the elements of its own version only.
it("voidable_theme_and_ui_exact_pin_check", () => {
  const { dependencies, devDependencies } = read("package.json");
  const pin = dependencies?.["@voidable/ui"];
  expect(pin).toMatch(/^\d+\.\d+\.\d+$/);
  expect(dependencies?.["@voidable/theme"]).toBe(pin);
  expect(devDependencies?.["@voidable/cli"]).toBe(pin);
  for (const name of ["ui", "theme", "cli"]) {
    expect(read(`node_modules/@voidable/${name}/package.json`).version, name).toBe(pin);
  }
});
