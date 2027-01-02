// SPDX-License-Identifier: Apache-2.0
import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const NOW = "2026-12-26T12:00:00Z";

function insertApp(id: string, { status = "published", label = "Slate", manifest = "{}", owner = "owner_account" } = {}) {
  return env.DB.prepare(
    `INSERT INTO apps (id, ${owner}, owner_github_login, manifest_json, category, label,
       tagline, description, status, published_revision_id, created_at, updated_at)
     VALUES (?, 1, 'octocat', ?, 'productivity', ?, 'Shared whiteboard', 'Draw together', ?,
       'rev_1', ?, ?)`,
  )
    .bind(id, manifest, label, status, NOW, NOW)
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

describe("the tags in apps_fts", () => {
  const manifest = (...tags: string[]) => JSON.stringify({ tags });

  it("are found, and follow the manifest", async () => {
    await insertApp("tagged", { manifest: manifest("chat", "self-hosted") });
    await insertApp("plain");
    for (const query of ["tags:chat", "hosted", '"self hosted"']) expect(await search(query), query).toEqual(["tagged"]);
    await env.DB.prepare("UPDATE apps SET manifest_json = ? WHERE id = 'tagged'").bind(manifest("matrix")).run();
    expect(await search("chat")).toEqual([]);
    expect(await search("matrix")).toEqual(["tagged"]);
  });

  it("come with the migration, which keeps the published apps searchable", async () => {
    await reset();
    const first = env.TEST_MIGRATIONS.findIndex(({ name }) => name.startsWith("0009"));
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, first));
    const owner = "owner_github_id";
    await insertApp("old", { owner });
    await insertApp("hidden", { status: "delisted", owner });
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    expect(await search("whiteboard")).toEqual(["old"]);
    await env.DB.exec("UPDATE apps SET status = 'delisted'");
    expect(await search("whiteboard")).toEqual([]);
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
      `INSERT INTO submissions (id, app_id, submitter_account, status,
         created_at, updated_at) VALUES ('sub_1', 'slate', 1, 'pending', ?, ?)`,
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
      `INSERT INTO audit_log VALUES ('a1', 1, 'octocat', 'approve', 'app', 'slate', '{}', '${NOW}', NULL, NULL, NULL, NULL, NULL)`,
    );
    await expect(env.DB.exec("UPDATE audit_log SET action = 'x'")).rejects.toThrow(/append-only/);
    await expect(env.DB.exec("DELETE FROM audit_log")).rejects.toThrow(/append-only/);
  });
});
