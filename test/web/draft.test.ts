// SPDX-License-Identifier: Apache-2.0
import { expect, it } from "vitest";
import { draftFrom, draftProblems, emptyDraft, imageAdvice, importManifest, manifestOf } from "../../web/src/lib/draft";
import { DIGEST, exampleManifest } from "../fixtures/example-app";

const rules = { allowReserved: false };
const imported = (json: unknown) => {
  const result = importManifest(JSON.stringify(json), rules);
  if (!result.ok) throw new Error(result.message);
  return result;
};

it("keeps every field of a manifest through the editor", () => {
  expect(manifestOf(draftFrom(exampleManifest()))).toEqual(exampleManifest());
  expect(draftProblems(draftFrom(exampleManifest()), rules).size).toBe(0);
});

it("keeps tags as one text with commas, and sends them as a list", () => {
  const draft = draftFrom({ ...exampleManifest(), tags: ["chat", "self-hosted"] });
  expect(draft.text.tags).toBe("chat, self-hosted");
  expect(manifestOf(draft)).toEqual({ ...exampleManifest(), tags: ["chat", "self-hosted"] });
  draft.text.tags = " chat,agents ,, ";
  expect(manifestOf(draft).tags).toEqual(["chat", "agents"]);
  draft.text.tags = "chat, Two words";
  expect([...draftProblems(draft, rules).keys()]).toEqual(["tags[1]"]);
  draft.text.tags = " , ";
  expect(manifestOf(draft)).toEqual(exampleManifest());
});

it("finds what the server would refuse", () => {
  const draft = draftFrom(exampleManifest());
  draft.text["container.image"] = "ghcr.io/example-org/example-app:latest";
  draft.text["container.port"] = "80a";
  draft.text.name = "scope";
  draft.volumes = draft.volumes.map((volume) => ({ ...volume, mount_path: "/data" }));
  draft.env = draft.env.map((env) => ({ ...env, secret: true, default: "x" }));
  draft.platforms = [];
  expect([...draftProblems(draft, rules).keys()].sort()).toEqual([
    "container.env[0].default", "container.env[1].default", "container.image", "container.platforms",
    "container.port", "container.volumes[1].mount_path", "name",
  ]);
  expect(draftProblems(draft, { allowReserved: true }).has("name")).toBe(false);
  expect(draftProblems(emptyDraft(), rules).get("label")).toBe("is required");
});

it("imports JSON, reports its problems and leaves out what it can't use", () => {
  const good = imported({
    ...exampleManifest(), icon_url: "https://elsewhere.example/icon.png", entry_digest: DIGEST,
    security_scan: { status: "passed" },
    release_artifacts: { release_id: "rel_1", artifact_base_url: "https://elsewhere.example/v1" },
  });
  expect(good).toMatchObject({ label: "Example App", droppedIcon: true });
  expect(good.problems.size).toBe(0);
  expect(JSON.stringify(good.draft)).not.toContain("elsewhere");

  const bad = imported({ label: "X", container: { env: "none", volumes: [1, { name: 2 }] }, surprise: 1 });
  expect(bad.problems.get("")).toContain("surprise");
  expect(bad.draft).toMatchObject({ env: [], volumes: [{}] });

  expect(importManifest("{", rules)).toMatchObject({ ok: false });
  expect(importManifest("[]", rules)).toMatchObject({ ok: false });
  expect(importManifest('{"apps":[]}', rules)).toMatchObject({ ok: false });
});

it.each([
  ["ghcr.io/me/app", /version tag/],
  ["localhost:5000/me/app", /version tag/],
  [`ghcr.io/me/app:latest@${DIGEST}`, /latest/],
  ["ghcr.io/me/app:1.0.0", /imagetools inspect ghcr\.io\/me\/app:1\.0\.0$/],
  ["ghcr.io/me/app:1.0.0@sha256:abc", /64 lowercase/],
  [`ghcr.io/you/app:1.0.0@${DIGEST}`, /not under your GitHub name/],
])("advises about the image %s", (image, advice) => {
  expect(imageAdvice(image, "me")).toMatchObject({ ok: false, text: expect.stringMatching(advice) as string });
});

it("accepts a pinned image of the publisher", () => {
  expect(imageAdvice(`ghcr.io/Me/app:1.0.0@${DIGEST}`, "me")?.ok).toBe(true);
  expect(imageAdvice("", "me")).toBeUndefined();
});
