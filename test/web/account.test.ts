// SPDX-License-Identifier: Apache-2.0
import { create } from "@bufbuild/protobuf";
import { AccountIdentitySchema, MeResponseSchema } from "@workfort/proto";
import { afterEach, describe, expect, it } from "vitest";
import { namedUser, userFieldsOf, userId, userName, userPath } from "../../web/src/lib/account";
import { session } from "../../web/src/lib/session";

const ISSUER = "https://id.test/realms/armory";
const account = create(AccountIdentitySchema, { key: { issuer: ISSUER, subject: "s/1 é" }, handle: "alice", displayName: "Alice A." });
const nameless = create(AccountIdentitySchema, { key: { issuer: ISSUER, subject: "s/1 é" } });

afterEach(() => { session.user = undefined; });

describe("a user on the pages", () => {
  it("has the best name that there is", () => {
    expect([userName(account, "gh"), userName(nameless, "gh"), userName(nameless), userName(undefined, "gh"), userName(undefined)])
      .toEqual(["alice", "gh", "s/1 é", "gh", ""]);
  });

  it("is named in a request by the account, or by GitHub without one", () => {
    session.user = create(MeResponseSchema, { user: { account } }).user;
    expect(userFieldsOf(namedUser(account, 7n, "gh"))).toEqual({ account: { issuer: ISSUER, subject: "s/1 é" } });
    expect(userFieldsOf(namedUser(undefined, 7n, "gh"))).toEqual({ githubUserId: 7n, githubLogin: "gh" });
    expect([userId(account, 7n), userId(undefined, 7n)]).toEqual(["s/1 é", "7"]);
  });

  it("is named in an address in the same way", () => {
    expect(new URLSearchParams(userPath(account, 7n)).get("subject")).toBe("s/1 é");
    expect(userPath(undefined, 7n)).toBe("/7");
  });
});
