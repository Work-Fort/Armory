// SPDX-License-Identifier: Apache-2.0
import { noStore } from "./responses";

/** Reads the catalog's last change from D1, which also proves D1 is reachable and migrated. */
export async function health(env: Cloudflare.Env): Promise<Response> {
  try {
    const updatedAt = await env.DB.prepare(
      "SELECT updated_at FROM catalog_meta WHERE id = 1",
    ).first<string>("updated_at");
    if (updatedAt === null) throw new Error("catalog_meta has no row");
    return noStore(Response.json({ status: "ok", updated_at: updatedAt }));
  } catch (error) {
    console.error("health: D1 check failed", error);
    return noStore(Response.json({ status: "unavailable" }, { status: 503 }));
  }
}
