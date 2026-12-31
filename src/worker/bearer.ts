// SPDX-License-Identifier: Apache-2.0
// The bearer tokens of the services that hand things in.
import { errorResponse } from "./responses";
import { configList } from "./verification-report";

const sha256 = (text: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));

/** Returns the refusal, if any. `tokens` are the accepted ones, separated by commas. */
export async function refuseBearer(
  request: Request,
  tokens: string | undefined,
  forbidden: string,
): Promise<Response | undefined> {
  const token = /^Bearer +([\w.~+/-]+=*)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (token === undefined) {
    return errorResponse(401, "unauthenticated", "a bearer token is required", {
      headers: { "WWW-Authenticate": "Bearer" },
    });
  }
  // Hashed, so that all have the same length, and compared with every token, so
  // that the time doesn't tell which one was close.
  const given = await sha256(token);
  let allowed = false;
  for (const known of await Promise.all(configList(tokens).map(sha256))) {
    if (crypto.subtle.timingSafeEqual(given, known)) allowed = true;
  }
  return allowed ? undefined : errorResponse(403, "forbidden", forbidden);
}
