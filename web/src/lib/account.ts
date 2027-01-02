// SPDX-License-Identifier: Apache-2.0
// Who a user is, for the pages that name one. Names are only for display: the issuer and the
// subject identify an account, and the GitHub ID a user from before there were accounts.
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { AccountIdentity, AddAdminRequestSchema } from "@workfort/proto";
import { query } from "./api";
import { session } from "./session";

export const userName = (account: AccountIdentity | undefined, githubLogin = ""): string =>
  (account?.handle ?? account?.displayName ?? githubLogin) || (account?.key?.subject ?? "");

export const userId = (account: AccountIdentity | undefined, githubUserId: bigint): string =>
  account?.key?.subject ?? String(githubUserId);

/** A user whom an admin names: by the subject of their account or, with a login, by their GitHub ID. */
export interface NamedUser {
  id: string;
  login?: string | undefined;
}

export const namedUser = (account: AccountIdentity | undefined, githubUserId: bigint, githubLogin: string): NamedUser =>
  ({ id: userId(account, githubUserId), login: account?.key ? undefined : githubLogin });

export const isNamed = ({ id }: NamedUser) => id !== "";

/** The fields of a request that name the user. Every account is at the issuer of the admin's own. */
export const userFieldsOf = ({ id, login }: NamedUser): Pick<MessageInitShape<typeof AddAdminRequestSchema>, "account" | "githubUserId" | "githubLogin"> =>
  login === undefined
    ? { account: { issuer: session.user?.account?.key?.issuer ?? "", subject: id } }
    : { githubUserId: BigInt(id), githubLogin: login };

/** What follows the address of a list to name one of its users. */
export const userPath = (account: AccountIdentity | undefined, githubUserId: bigint): string =>
  account?.key ? query({ issuer: account.key.issuer, subject: account.key.subject }) : `/${String(githubUserId)}`;
