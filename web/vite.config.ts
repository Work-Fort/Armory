// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from "vite";
import { extractDataImagesPlugin } from "./build/extract-data-images.ts";

export default defineConfig({
  plugins: [extractDataImagesPlugin()],
  build: {
    // Inlined assets become data: URLs, which the CSP blocks.
    assetsInlineLimit: 0,
    // Vite's default, lightningcss, is not installed because of its license.
    cssMinify: "esbuild",
  },
  server: {
    // `vite web` for hot reload, next to `mise run dev` for the API.
    proxy: Object.fromEntries(
      ["/health", "/catalog.json", "/advisories.json", "/api", "/auth", "/icons", "/workflows/sha256"].map((path) => [
        path,
        "http://localhost:8787",
      ]),
    ),
  },
});
