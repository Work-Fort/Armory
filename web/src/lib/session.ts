// SPDX-License-Identifier: Apache-2.0
// Who is signed in. What a user may do is decided by the server on every
// request; this only chooses what to show.
import { MeResponseSchema, type UserProfile } from "@workfort/proto";
import { call, run } from "./api";

const RETURN_KEY = "armory:return";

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

/** Sign-in always ends at "/", so the page to go back to is kept in this tab. */
export function rememberReturn(): void {
  sessionStorage.setItem(RETURN_KEY, location.pathname + location.search);
}

export function takeReturn(): string | undefined {
  const path = sessionStorage.getItem(RETURN_KEY);
  sessionStorage.removeItem(RETURN_KEY);
  // One leading slash only: "//host" would be another site.
  return path !== null && /^\/(?![/\\])/.test(path) ? path : undefined;
}
