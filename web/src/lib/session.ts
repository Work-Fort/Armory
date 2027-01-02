// SPDX-License-Identifier: Apache-2.0
// Who is signed in. What a user may do is decided by the server on every
// request; this only chooses what to show.
import { MeResponseSchema, type UserProfile } from "@workfort/proto";
import { call, run } from "./api";

class Session extends EventTarget {
  user: UserProfile | undefined;
  /** False until the first answer, so that pages don't flash the sign-in notice. */
  known = false;

  async refresh(): Promise<void> {
    try {
      const me = await call(MeResponseSchema, "/api/v1/me");
      this.user = me.authenticated ? me.user : undefined;
    } catch {
      this.user = undefined;
    }
    this.known = true;
    this.dispatchEvent(new Event("change"));
  }

  async signOut(): Promise<void> {
    await run("/auth/logout", { method: "POST" });
    await this.refresh();
  }
}

export const session = new Session();
