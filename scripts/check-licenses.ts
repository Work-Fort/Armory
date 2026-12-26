// SPDX-License-Identifier: Apache-2.0
// Fails when an installed dependency, development ones included, has a license
// that is not on this list.
import { execFileSync } from "node:child_process";

const ALLOWED = new Set([
  "(Apache-2.0 AND BSD-3-Clause)",
  "0BSD",
  "Apache-2.0",
  "BlueOak-1.0.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "CC0-1.0",
  "ISC",
  "MIT",
  "MIT OR Apache-2.0",
]);

const output = execFileSync("pnpm", ["licenses", "list", "--json"], { encoding: "utf8" });
const byLicense = JSON.parse(output) as Record<string, { name: string }[]>;
const refused = Object.entries(byLicense).filter(([license]) => !ALLOWED.has(license));

for (const [license, packages] of refused) {
  console.error(`${license}: ${packages.map(({ name }) => name).join(", ")}`);
}
if (Object.keys(byLicense).length === 0 || refused.length > 0) {
  console.error("License check failed: see scripts/check-licenses.ts for the allowed licenses.");
  process.exit(1);
}
