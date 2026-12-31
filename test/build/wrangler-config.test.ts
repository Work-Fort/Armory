// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { unstable_readConfig } from "wrangler";

// Without the binding, the Worker deletes no artifacts and reports no error.
it("production_binds_the_artifacts_bucket", () => {
  const config = fileURLToPath(new URL("../../wrangler.toml", import.meta.url));
  const { r2_buckets } = unstable_readConfig({ config, env: "production" });
  expect(r2_buckets).toEqual([{ binding: "ARTIFACTS_BUCKET", bucket_name: "armory-artifacts" }]);
});
