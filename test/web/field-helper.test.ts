// SPDX-License-Identifier: Apache-2.0
// With the real void-field, unlike pages.test.ts: its helper text is markup
// that it has to find, link to the control and leave to Lit to update.
import "@voidable/ui/components/checkbox";
import "@voidable/ui/components/field";
import "@voidable/ui/components/input";
import { create } from "@bufbuild/protobuf";
import { UserProfileSchema } from "@workfort/proto";
import { expect, it, vi } from "vitest";
import { session } from "../../web/src/lib/session";
import "../../web/src/pages/submit";
import { find, serve, show } from "./setup";

it("describes a field by its helper text, also after the text changes", async () => {
  session.known = true;
  session.user = create(UserProfileSchema, { githubUserId: 7n, githubLogin: "me" });
  serve(() => [500]);
  const page = show("armory-submit");
  (await find(page, "[data-add=env]")).click();
  const field = (await find(page, "[data-field='container.env[0].default']")).closest("void-field");
  if (!field) throw new Error("the input is not in a void-field");
  const description = () => {
    const ids = field.querySelector("input")?.getAttribute("aria-describedby")?.split(" ") ?? [];
    return ids.map((id) => document.getElementById(id)?.textContent).join(" ");
  };
  await vi.waitFor(() => { expect(description()).toBe("Can use ${WORKFORT_OIDC_ISSUER}, _AUDIENCE and _JWKS_URL"); });

  (await find(page, "[data-flag='env[0].secret']")).dispatchEvent(
    new CustomEvent("void-change", { detail: { checked: true }, bubbles: true }),
  );
  await vi.waitFor(() => { expect(description()).toBe("A secret can't have a default"); });
  expect(field.querySelectorAll("void-field-helper")).toHaveLength(1);
});
