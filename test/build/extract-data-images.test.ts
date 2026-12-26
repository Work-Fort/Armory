// SPDX-License-Identifier: Apache-2.0
import { expect, it } from "vitest";
import { extractDataImages } from "../../web/build/extract-data-images.ts";

it("moves inline SVGs, in either quote style, to files", () => {
  const svgs: string[] = [];
  const css = extractDataImages(
    `a{mask:url("data:image/svg+xml,%3Csvg d='M1(2)'/%3E") center}b{mask:url('data:image/svg+xml,%3Csvg/%3E')}`,
    (svg) => `/${String(svgs.push(svg))}.svg`,
  );
  expect(css).toBe(`a{mask:url("/1.svg") center}b{mask:url("/2.svg")}`);
  expect(svgs).toEqual(["<svg d='M1(2)'/>", "<svg/>"]);
});

it("fails the build on an inline image it cannot move", () => {
  expect(() => extractDataImages("a{background:url(data:image/png;base64,AA)}", () => "")).toThrow(
    /data: image/,
  );
});
