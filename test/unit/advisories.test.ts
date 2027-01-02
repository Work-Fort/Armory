// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { changedAdvisories, type Advisory, type Release } from "../../src/worker/advisories";

const NOW = "2027-01-02T03:04:05Z";
const ID = "CVE-1";

/** A release whose scan at `time` found `codes`. */
const release = (version: string, time: number, codes: string[] = [], change: Partial<Release> = {}): Release => ({
  version, entry_digest: `e${version}`, precedence: String(time).padStart(3, "0"), db_version: String(time).padStart(3, "0"),
  status: codes.length > 0 ? "failed" : "passed", waived: 0, missing: 0,
  critical: JSON.stringify(codes.map((code) => ({ code, summary: `About ${code}`, remediation: "Update" }))),
  contents: JSON.stringify([`c${version}`, "shared"]), platforms: "[]", ...change,
});
const unscanned = (version: string): Release => ({
  version, entry_digest: null, precedence: null, db_version: null, status: null, waived: 0, missing: null, critical: null, contents: null, platforms: null,
});
/** The advisories after each of these states. */
function after(...states: Release[][]): Advisory[] {
  let stored: Advisory[] = [];
  for (const releases of states) {
    const changes = changedAdvisories(releases, stored, NOW).map(({ advisory }) => advisory);
    stored = [...stored.filter(({ advisory_id: id }) => !changes.some((changed) => changed.advisory_id === id)), ...changes];
    expect(changedAdvisories(releases, stored, NOW), "it is stable").toEqual([]);
  }
  return stored;
}
const only = (...states: Release[][]) => after(...states)[0];

describe("changedAdvisories", () => {
  it("makes one for each critical problem, and none without", () => {
    expect(after([release("1", 1)])).toEqual([]);
    expect(after([release("1", 1, ["B", "A"])])).toMatchObject([{ advisory_id: "A" }, { advisory_id: "B" }]);
    expect(only([release("1", 1, [ID])])).toEqual({
      advisory_id: ID, version: 1, status: "active", summary: "About CVE-1. Update", entry_digests: ["e1"], content_digests: ["c1", "shared"],
      fixed_version: null, published_at: NOW,
    });
  });

  it("is resolved only by a later release whose scan is as new as what is known", () => {
    const bad = release("1", 5, [ID]);
    expect(only([bad, release("2", 5)])).toMatchObject({ status: "resolved", fixed_version: "2", content_digests: ["c1"] });
    // Scanned before anybody knew of the problem.
    expect(only([bad, release("2", 4)])).toMatchObject({ status: "active", fixed_version: null });
    expect(only([bad, unscanned("2")])).toMatchObject({ status: "active" });
    expect(only([bad, release("2", 6, [], { status: "inconclusive" })])).toMatchObject({ status: "active" });
    expect(only([bad, release("2", 6, ["other"], { missing: 1 })])).toMatchObject({ status: "active" });
    // An earlier release is no fix, nor is one before another bad one.
    expect(only([release("0", 9), bad])).toMatchObject({ status: "active" });
    expect(only([bad, release("2", 6), release("3", 6, [ID])])).toMatchObject({ status: "active", entry_digests: ["e1", "e3"] });
  });

  it("keeps a release affected until a finished scan clears it", () => {
    const bad = [release("1", 1, [ID])];
    expect(only(bad, [release("1", 2, [], { status: "inconclusive" })])).toMatchObject({ version: 1, status: "active" });
    expect(only(bad, [unscanned("1")])).toMatchObject({ version: 1, entry_digests: ["e1"] });
    expect(only(bad, [release("1", 2)])).toMatchObject({ version: 2, status: "withdrawn", entry_digests: ["e1"], summary: "About CVE-1. Update" });
    expect(only(bad, [release("1", 2)], bad)).toMatchObject({ version: 3, status: "active" });
  });

  it("is waived only if every affected release is, and a fix counts more", () => {
    const waived = release("1", 1, [ID], { waived: 1 });
    expect(only([waived])).toMatchObject({ status: "waived" });
    expect(only([waived, release("2", 1, [ID])])).toMatchObject({ status: "active" });
    expect(only([waived, release("2", 2)])).toMatchObject({ status: "resolved" });
  });

  it("names the releases that are new in it, without those that are waived", () => {
    const first = [release("1", 1, [ID])];
    expect(changedAdvisories(first, [], NOW).map(({ added }) => added)).toEqual([[{ digest: "e1", version: "1" }]]);
    const both = [...first, release("2", 1, [ID]), release("3", 1, [ID], { waived: 1 })];
    expect(changedAdvisories(both, after(first), NOW).map(({ added }) => added)).toEqual([[{ digest: "e2", version: "2" }]]);
  });
});
