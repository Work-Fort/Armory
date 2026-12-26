// SPDX-License-Identifier: Apache-2.0
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const NOW = "2026-12-26T12:00:00Z";

function insertApp(id: string, { status = "published", label = "Slate" } = {}) {
  return env.DB.prepare(
    `INSERT INTO apps (id, owner_github_id, owner_github_login, manifest_json, category, label,
       tagline, description, status, published_revision_id, created_at, updated_at)
     VALUES (?, 1, 'octocat', '{}', 'productivity', ?, 'Shared whiteboard', 'Draw together', ?,
       'rev_1', ?, ?)`,
  )
    .bind(id, label, status, NOW, NOW)
    .run();
}

async function search(query: string): Promise<unknown[]> {
  const { results } = await env.DB.prepare(
    "SELECT id FROM apps_fts WHERE apps_fts MATCH ? ORDER BY rank",
  )
    .bind(query)
    .all<{ id: string }>();
  return results.map(({ id }) => id);
}

describe("apps_fts", () => {
  it("finds published apps by every indexed column", async () => {
    await insertApp("slate-board");
    await insertApp("hidden", { status: "delisted" });
    for (const query of ["board", "slate", "whiteboard", "draw", "productivity"]) {
      expect(await search(query), query).toEqual(["slate-board"]);
    }
  });

  it("follows edits, delisting, relisting and deletion", async () => {
    await insertApp("slate-board");
    await insertApp("other", { label: "Other" });

    await env.DB.exec("UPDATE apps SET label = 'Canvas' WHERE id = 'slate-board'");
    expect(await search("canvas")).toEqual(["slate-board"]);
    expect(await search("label:slate")).toEqual([]);

    await env.DB.exec("UPDATE apps SET status = 'delisted' WHERE id = 'slate-board'");
    expect(await search("whiteboard")).toEqual(["other"]);

    await env.DB.exec("UPDATE apps SET status = 'published' WHERE id = 'slate-board'");
    expect(await search("canvas")).toEqual(["slate-board"]);

    await env.DB.exec("DELETE FROM apps WHERE id = 'slate-board'");
    expect(await search("whiteboard")).toEqual(["other"]);
  });
});

describe("constraints", () => {
  it("limits app ids to 40 characters and to the known statuses", async () => {
    await insertApp("a".repeat(40));
    await expect(insertApp("a".repeat(41))).rejects.toThrow(/CHECK/);
    await expect(insertApp("b", { status: "draft" })).rejects.toThrow(/CHECK/);
  });

  it("ties revisions to a submission and numbers them once", async () => {
    const revision = (id: string, submission: string) =>
      env.DB.prepare(
        `INSERT INTO submission_revisions (id, submission_id, revision_number, manifest_json, created_at)
         VALUES (?, ?, 1, '{}', ?)`,
      )
        .bind(id, submission, NOW)
        .run();
    await env.DB.prepare(
      `INSERT INTO submissions (id, app_id, submitter_github_id, submitter_github_login, status,
         created_at, updated_at) VALUES ('sub_1', 'slate', 1, 'octocat', 'pending', ?, ?)`,
    )
      .bind(NOW, NOW)
      .run();
    await revision("rev_1", "sub_1");
    await expect(revision("rev_2", "sub_1")).rejects.toThrow(/UNIQUE/);
    await expect(revision("rev_3", "missing")).rejects.toThrow(/FOREIGN KEY/);
  });

  it("keeps catalog_meta to one row", async () => {
    const { results } = await env.DB.prepare("SELECT * FROM catalog_meta").all();
    expect(results).toEqual([{ id: 1, updated_at: "2026-12-26T00:00:00Z", version: 1 }]);
    await expect(
      env.DB.exec("INSERT INTO catalog_meta (id, updated_at) VALUES (2, 'x')"),
    ).rejects.toThrow(/CHECK/);
  });

  it("makes audit_log append-only", async () => {
    await env.DB.exec(
      `INSERT INTO audit_log VALUES ('a1', 1, 'octocat', 'approve', 'app', 'slate', '{}', '${NOW}')`,
    );
    await expect(env.DB.exec("UPDATE audit_log SET action = 'x'")).rejects.toThrow(/append-only/);
    await expect(env.DB.exec("DELETE FROM audit_log")).rejects.toThrow(/append-only/);
  });
});
