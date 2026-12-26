// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import type { Plugin } from "vite";

const DATA_SVG = /url\(\s*(?:"data:image\/svg\+xml,([^"]*)"|'data:image\/svg\+xml,([^']*)')\s*\)/g;

/** Replaces each inline SVG in `css` with the URL that `emit` returns for its source. */
export function extractDataImages(css: string, emit: (svg: string) => string): string {
  const extracted = css.replace(
    DATA_SVG,
    (_match, double: string | undefined, single: string | undefined) =>
      `url("${emit(decodeURIComponent(double ?? single ?? ""))}")`,
  );
  if (extracted.includes("data:image/")) {
    throw new Error("CSS still has an inline data: image, which the CSP (img-src 'self') blocks");
  }
  return extracted;
}

/**
 * @voidable/theme draws its icons (checkmarks, chevrons) with inline data:
 * images. Our CSP allows images from this origin only, so the build writes them
 * to files.
 */
export function extractDataImagesPlugin(): Plugin {
  return {
    name: "armory:extract-data-images",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      for (const file of Object.values(bundle)) {
        if (file.type !== "asset" || !file.fileName.endsWith(".css")) continue;
        const css =
          typeof file.source === "string" ? file.source : new TextDecoder().decode(file.source);
        file.source = extractDataImages(css, (svg) => {
          const hash = createHash("sha256").update(svg).digest("hex").slice(0, 12);
          const fileName = `assets/icon-${hash}.svg`;
          if (!(fileName in bundle)) this.emitFile({ type: "asset", fileName, source: svg });
          return `/${fileName}`;
        });
      }
    },
  };
}
