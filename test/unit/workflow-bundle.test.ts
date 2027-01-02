// SPDX-License-Identifier: Apache-2.0
import { create, fromJson, toJson, type DescMessage, type JsonObject, type JsonValue } from "@bufbuild/protobuf";
import {
  CatalogAppSchema, CatalogSchema, CatalogWorkflowSchema, GetCatalogWorkflowResponseSchema,
  ListCatalogWorkflowsResponseSchema, WorkflowBundleSchema, WorkflowPreviewSummarySchema,
} from "@workfort/proto";
import { describe, expect, it } from "vitest";
import { entryDigest, jcs } from "../../src/worker/entry-digest";
import { expressionProblem } from "../../src/worker/expression";
import { MANIFEST_KEYS, validateManifest } from "../../src/worker/manifest";
import { sha256Hex, WRITE_OPTIONS } from "../../src/worker/wire";
import { BUNDLE_MAX, readBundle } from "../../src/worker/workflow-bundle";
import { ARMORY_KEYS, canonicalWorkflow, validateWorkflow, WORKFLOW_KEYS, workflowDigest } from "../../src/worker/workflow-manifest";
import { previewSummary } from "../../src/worker/workflow-summary";
import { bundleVectors, bundleWith, exampleWorkflow, fullBundle, minimalBundle, workflowVectors } from "../fixtures/workflow-vectors";

const problemsOf = (text: string) => {
  const result = readBundle(text);
  return result.ok ? [] : result.errors;
};
const refused = (text: string, path: string, message = "") => {
  const problems = problemsOf(text);
  const found = problems.filter((problem) => problem.path === path && problem.message.includes(message));
  expect(found, JSON.stringify(problems)).not.toEqual([]);
};
const accepted = (text: string) => { expect(problemsOf(text)).toEqual([]); };
/** The smallest bundle with more text in it, so that its form isn't the only problem. */
const minimalText = (find: string, replace: string) => {
  expect(minimalBundle.canonical).toContain(find);
  return minimalBundle.canonical.replace(find, replace);
};

describe("TestArmoryWorkflowManifestAndDigest", () => {
  it.each(bundleVectors.bundles)("reads the bundle $id", async ({ canonical, bundle, bundle_digest, bundle_size_bytes }) => {
    expect(readBundle(canonical)).toMatchObject({ ok: true, size: bundle_size_bytes });
    expect(jcs(bundle)).toBe(canonical);
    expect(`sha256:${await sha256Hex(canonical)}`).toBe(bundle_digest);
  });

  it.each(bundleVectors.refused_bytes)("refuses the bytes $id: $why", ({ bytes }) => {
    expect(readBundle(bytes).ok).toBe(false);
  });

  it("finds repeated and unknown keys before it decodes, and says where", () => {
    refused(minimalText('"key":"todo"', '"key":"todo","key":"other"'), "", 'has the key "key" twice');
    // Written differently, but the same key.
    refused(minimalText('"key":"todo"', '"key":"todo","\\u006bey":"other"'), "", 'has the key "key" twice');
    refused(minimalText('"type":"task"', '"agent_id":"agt_1","type":"task"'), "steps[0]", '"agent_id"');
    refused(minimalText('"from_step"', '"fromStep"'), "transitions[0]", '"fromStep"');
    // The same key in another object, or as a value, is fine.
    accepted(minimalText('"name":"To do"', '"name":"key"'));
  });

  it("refuses archives, hidden characters, and files that are too large or too deep", () => {
    refused("PK\u0003\u0004rest of a zip", "", "not an archive");
    refused("x", "", "must be JSON");
    refused("[]", "", "must be a JSON object");
    refused("", "", "must be JSON");
    refused(" ".repeat(BUNDLE_MAX + 1), "", "at most 524288 bytes");
    // Counted in bytes: these are two each.
    refused(`"${"é".repeat(BUNDLE_MAX / 2)}"`, "", "at most 524288 bytes");
    refused("[".repeat(200_000), "", "at most 16 deep");
    for (const char of ["\u202e", "\u200b", "\u0000", "\u2028", "\ufeff", "\u{e0041}"]) {
      refused(bundleWith(["steps", 0, "name"], `Plan${char}`), "steps[0].name", "invisible");
      refused(bundleWith(["steps", 0, "timed_wake", "prompt"], `Go${char}`), "steps[0].timed_wake.prompt", "invisible");
      refused(bundleWith(["preview_screens", 0, "items", 0, "tags", 0], `a${char}`), "preview_screens[0].items[0].tags[0]", "invisible");
    }
  });

  it("reads a large file quickly, whatever is in it", () => {
    const keys = Array.from({ length: 40_000 }, (_, i) => `"k${String(i)}":1`).join(",");
    for (const text of [`{${keys}}`, `{"a":"${"\\\\".repeat(200_000)}"}`, `{"a":"${"{{".repeat(200_000)}"}`, '"'.repeat(400_000)]) {
      const start = performance.now();
      expect(readBundle(text).ok).toBe(false);
      expect(performance.now() - start).toBeLessThan(2000);
    }
  });

  it.each(workflowVectors.entries)("has the entry_digest of the contract: $id", async ({ published, canonical, entry_digest }) => {
    const message = fromJson(CatalogWorkflowSchema, published);
    expect(canonicalWorkflow(message)).toBe(canonical);
    expect(await workflowDigest(message)).toBe(entry_digest);
  });

  it("checks exactly the keys of the contract", () => {
    const { workflow } = workflowVectors.manifest_keys;
    expect([...WORKFLOW_KEYS, "bundle_digest", "bundle_size_bytes"].sort()).toEqual([...workflow].sort());
    expect(CatalogWorkflowSchema.fields.map(({ name }) => name).sort()).toEqual([...new Set([...WORKFLOW_KEYS, ...ARMORY_KEYS])].sort());
    for (const key of ARMORY_KEYS) {
      const result = validateWorkflow({ ...exampleWorkflow(), [key]: null });
      expect(result.ok ? [] : result.errors).toEqual([{ path: key, message: "is not accepted: this field is set automatically" }]);
    }
    expect(validateWorkflow(exampleWorkflow())).toMatchObject({ ok: true });
    expect(validateWorkflow({ ...exampleWorkflow(), container: {} })).toMatchObject({ ok: false });
    expect(validateWorkflow(exampleWorkflow("flow"))).toMatchObject({ ok: false, errors: [{ path: "name" }] });
    expect(validateWorkflow(exampleWorkflow("flow"), { allowReserved: true })).toMatchObject({ ok: true });
    // The address of every bundle starts with this.
    expect(validateWorkflow(exampleWorkflow("sha256"), { allowReserved: true })).toMatchObject({ ok: false });
  });

  it("keeps Catalog.apps as it was: workflows are beside them", async () => {
    for (const { id, body } of workflowVectors.catalogs) {
      const catalog = fromJson(CatalogSchema, body);
      const written = toJson(CatalogSchema, catalog, WRITE_OPTIONS) as { apps: JsonObject[]; workflows: JsonObject[] };
      expect(written.apps, id).toEqual(body.apps);
      expect(written.workflows, id).toEqual(body.workflows ?? []);
      for (const app of catalog.apps) expect(await entryDigest(app)).toBe(app.entryDigest);
    }
    const manifestKeys: readonly string[] = MANIFEST_KEYS.app;
    expect(CatalogAppSchema.fields.some(({ name }) => /workflow|bundle/.test(name))).toBe(false);
    expect(manifestKeys.some((key) => /workflow|bundle/.test(key))).toBe(false);
    expect(validateManifest(exampleWorkflow())).toMatchObject({ ok: false });
  });

  it("writes the public answers as the contract does", () => {
    for (const { type, body } of workflowVectors.responses) {
      const schema: DescMessage = type.endsWith("ListCatalogWorkflowsResponse") ? ListCatalogWorkflowsResponseSchema : GetCatalogWorkflowResponseSchema;
      expect(toJson(schema, fromJson(schema, body), WRITE_OPTIONS)).toEqual(body);
    }
  });

  it("counts what is in a bundle as the contract does", () => {
    for (const [id, text] of [["base", fullBundle.canonical], ["minimal", minimalBundle.canonical]] as const) {
      const result = readBundle(text);
      const entry = workflowVectors.entries.find((candidate) => candidate.id === id);
      const counted = result.ok ? create(WorkflowPreviewSummarySchema, previewSummary(result.bundle)) : undefined;
      expect(counted && toJson(WorkflowPreviewSummarySchema, counted, WRITE_OPTIONS), id).toEqual({
        ...toJson(WorkflowPreviewSummarySchema, create(WorkflowPreviewSummarySchema), WRITE_OPTIONS) as JsonObject,
        ...entry?.published.preview_summary as JsonObject,
      });
    }
  });

  it("has a check for every field of a bundle", () => {
    // A later Proto can add a field. Then this fails, and the field needs a rule in Rules before it is listed here.
    const fields: string[] = [];
    const seen = new Set<string>();
    const visit = (desc: DescMessage) => {
      if (seen.has(desc.name)) return;
      seen.add(desc.name);
      for (const field of desc.fields) {
        fields.push(`${desc.name}.${field.name}`);
        if (field.message) visit(field.message);
      }
    };
    visit(WorkflowBundleSchema);
    expect(fields.sort()).toMatchSnapshot();
  });
});

describe("TestWorkflowInjectionAndGateSafety", () => {
  it.each(bundleVectors.invalid_bundles)("refuses $id", ({ path, value, location }) => {
    refused(bundleWith(path, value), location);
  });

  it("has no place for what belongs to one Fort", () => {
    for (const [key, value] of Object.entries({
      team_id: "t", project_id: "p", lead: "a", integration_configs: [], accepts_items_from: [], protected: true, role_mappings: [],
    })) refused(bundleWith([key], value), "", `"${key}"`);
    refused(bundleWith(["steps", 2, "approval", "allowed_approvers"], ["me"]), "steps[2].approval", "allowed_approvers");
    for (const [key, value] of Object.entries<JsonValue>({
      nexus_url: "https://example.org", config: {}, url: "https://example.org", job: { image: "x" }, command: "id", repo: "a/b", channel: "general",
    })) refused(bundleWith(["hooks", 1, key], value), "hooks[1]", `"${key}"`);
    for (const key of ["agent_id", "agent"]) refused(bundleWith(["starter_rules", 0, "actions", 0, "wake", key], "agt_1"), "starter_rules[0].actions[0].wake");
    refused(bundleWith(["starter_rules", 0, "actions", 0, "wake", "agent_slot"], "agt_1"), "starter_rules[0].actions[0].wake.agent_slot", "slot");
    refused(bundleWith(["hooks", 3, "channel_slot"], "general"), "hooks[3].channel_slot", "slot");
  });

  it("knows only the hooks, actions and events of the contract", () => {
    for (const action of ["run_script", "webhook", "promote_release", "__proto__", "constructor"]) {
      refused(bundleWith(["hooks", 0, "action"], action), "hooks[0].action");
    }
    for (const on of ["hive.model_issue", "upstream.push.x", "upstream.ci.A B"]) refused(bundleWith(["starter_rules", 1, "on"], on), "starter_rules[1].on");
    accepted(bundleWith(["starter_rules", 1, "on"], "upstream.ci.*"));
    refused(bundleWith(["starter_rules", 1, "schedule"], "* * * * *"), "starter_rules[1].schedule");
    refused(bundleWith(["starter_rules", 0, "after"], "soon"), "starter_rules[0].after");
  });

  it("never lets a workflow say where WorkFort acts", () => {
    for (const name of [...bundleVectors.reserved_fields, "combine_branch", "base_branch", "github_pr_number"]) {
      const at = ["starter_rules", 1, "actions", 1, "update_fields", "fields"];
      refused(bundleWith(at, { [name]: "x" }), `${at.join(".").replace(".1.", "[1].").replace("actions.1", "actions[1]")}.${name}`, "can't set");
    }
  });

  it("has Flow's placeholders, and nothing of Go's text/template", () => {
    const at = ["hooks", 3, "text"];
    for (const text of ["{{.Env}}", "{{template \"x\"}}", "{{range item.tags}}x{{end}}", "{{with $x := 1}}{{end}}", "{{printf \"%s\" 1}}",
      "{{- item.title -}}", "{{call item.x}}", "{{item.title", "item.title}}", "{{item.title}} }}", "{{/* x */}}", "{{}}", "{{item.title | exec('id')}}"]) {
      refused(bundleWith(at, text), "hooks[3].text", "placeholders");
    }
    for (const text of ["{{item.title}}", "{{ item.fields.risk | default('no') | upper }}", "{{\"plain\"}} {{number}}", "no { braces }"]) accepted(bundleWith(at, text));
    refused(bundleWith(["steps", 0, "timed_wake", "prompt"], "{{item.fields.secret}}"), "steps[0].timed_wake.prompt");
    refused(bundleWith(["starter_rules", 0, "actions", 0, "wake", "prompt"], "{{item.title}}"), "starter_rules[0].actions[0].wake.prompt");
  });

  const scope = { names: ["item", "approval"], methods: ["glob"] };
  it.each([
    "item.fields.risk != \"high\" || size(item.fields.checks) > 0", "true", "!(item.x in ['a', \"b\"]) && approval.count >= 2",
    "item.tags.exists(t, t.startsWith('v') && item.tags.all(u, u != t))", "has(item.fields.x) ? item.fields['x'] == 1.5 : -1 < 2u",
    "{'a': [1, 2]}.a[0] == 1", "item.title.matches('^v[0-9]+$')", " item.a\n&& item.b ", "item.repo.glob('v*')",
  ])("reads the expression %s", (source) => { expect(expressionProblem(source, scope)).toBeUndefined(); });

  it.each([
    "", "item.", "item &&", "1 2", "item.x = 1", "(item.x", "item.x)", "'open", "item; true", "`x`", "item.x ? 1", "[1,,2]", "$x", "item.exists(1, true)", "//x",
  ])("refuses what is no expression: %j", (source) => { expect(expressionProblem(source, scope)).toBe("is not a valid expression"); });

  it("refuses expressions that read one Fort, or what nobody knows", () => {
    for (const source of ["actor.id == 'x'", "item.milestone_id == ''", "item['milestone_key'] == ''", "instance.id == ''"]) {
      expect(expressionProblem(source, scope)).toContain("belong to one Fort");
    }
    expect(expressionProblem("item['act' + 'or'] == ''", scope)).toBeDefined();
    expect(expressionProblem("item['\\x61ctor'] == ''", scope)).toContain("plain text");
    expect(expressionProblem("env.SECRET == ''", scope)).toBe("has an unknown name env");
    expect(expressionProblem("fetch('https://example.org')", scope)).toBe("has an unknown function fetch");
    expect(expressionProblem("item.constructor('x')", scope)).toBe("has an unknown function constructor");
    // The name of a macro is gone after it.
    expect(expressionProblem("item.tags.all(t, t != '') && t == ''", scope)).toBe("has an unknown name t");
  });

  it("refuses expressions that are costly or deep", () => {
    expect(expressionProblem("true||".repeat(200), scope)).toContain("at most 1000 characters");
    expect(expressionProblem(`${"(".repeat(300)}1${")".repeat(300)}`, scope)).toBe("is nested too deeply");
    expect(expressionProblem(`${"[".repeat(300)}1${"]".repeat(300)}`, scope)).toBe("is nested too deeply");
    expect(expressionProblem(Array(240).fill("1").join("+"), scope)).toBe("is too complex");
    expect(expressionProblem("!".repeat(900) + "true", scope)).toBe("is too complex");
    expect(expressionProblem("item.a.all(b, item.a.all(c, item.a.all(d, d == b)))", scope)).toBe("is nested too deeply");
    refused(bundleWith(["transitions", 0, "guard"], `${"(".repeat(300)}1${")".repeat(300)}`), "transitions[0].guard", "deeply");
    refused(bundleWith(["starter_rules", 0, "when"], "item.a.all(b, item.a.all(c, item.a.all(d, d == b)))"), "starter_rules[0].when", "deeply");
    refused(bundleWith(["starter_rules", 0, "when"], "actor == 'x'"), "starter_rules[0].when", "one Fort");
  });

  it("refuses HTML, scripts and addresses that are not https in what people see", () => {
    const urls = ["javascript:alert(1)", "data:text/html,x", "http://example.org", "//example.org", "https://a:b@example.org", "https:example.org", "https://", "file:///etc/passwd", "https://exa mple.org"];
    for (const url of urls) {
      refused(bundleWith(["ui_config", "content_blocks", 5, "links", 0, "url"], url), "ui_config.content_blocks[5].links[0].url");
      refused(bundleWith(["ui_config", "content_blocks", 1, "text"], `[x](${url})`), "ui_config.content_blocks[1].text");
      refused(bundleWith(["ui_config", "content_blocks", 1, "text"], `[x]\n\n[x]: ${url}`), "ui_config.content_blocks[1].text");
      refused(bundleWith(["preview_screens", 2, "items", 0, "fields", 0, "text"], `[x](${url})`), "preview_screens[2].items[0].fields[0]");
    }
    accepted(bundleWith(["ui_config", "content_blocks", 1, "text"], "[x](https://example.org/a \"Title\") and a < b"));
    const html = ["<img src=x onerror=alert(1)>", "<script>x</script>", "<b>x</b>", "</div>", "<!-- x -->", "<style>*{}</style>"];
    for (const text of html) {
      refused(bundleWith(["ui_config", "content_blocks", 1, "text"], text), "ui_config.content_blocks[1].text", "HTML");
      refused(bundleWith(["ui_config", "field_hints", 0, "label"], text), "ui_config.field_hints[0].label", "HTML");
      refused(bundleWith(["preview_screens", 0, "name"], text), "preview_screens[0].name", "HTML");
      refused(bundleWith(["preview_screens", 0, "items", 0, "title"], text), "preview_screens[0].items[0].title", "HTML");
    }
    refused(bundleWith(["ui_config", "content_blocks", 1, "text"], "![x](https://example.org/a.png)"), "ui_config.content_blocks[1].text", "images");
    refused(bundleWith(["preview_screens", 0, "items", 0, "title"], "javascript:alert(1)"), "preview_screens[0].items[0].title", "https://");
    refused(bundleWith(["ui_config", "css"], "x"), "ui_config", '"css"');
    refused(bundleWith(["ui_config", "content_blocks", 0, "type"], "__proto__"), "ui_config.content_blocks[0].type");
  });

  it("finds credentials in any text", () => {
    // Put together here, so that no scanner takes this file for a leak.
    const secrets = [
      ["gh", "p_", "a1".repeat(18)], ["AK", "IA", "ABCDEFGH12345678"], ["-----BEGIN RSA ", "PRIVATE KEY-----"], ["s", "fk_", "a1b2c3d4e5f6a7b8c9"],
      ["f", "lk_", "a1b2c3d4e5f6a7b8c9"], ["sk-", "ant-", "a1".repeat(15)], ["Bear", "er ", "a1b2c3d4e5f6a7b8c9d0e1"], ["pass", "word: ", "hunter2hunter2"],
      ["https://me:", "pw", "@example.org/"],
    ].map((parts) => parts.join(""));
    for (const secret of secrets) {
      refused(bundleWith(["steps", 0, "timed_wake", "prompt"], `Use ${secret}`), "steps[0].timed_wake.prompt", "password, key or token");
      refused(bundleWith(["preview_screens", 0, "items", 0, "title"], secret), "preview_screens[0].items[0].title", "password, key or token");
      refused(bundleWith(["starter_rules", 1, "vars"], { team: secret }), "starter_rules[1].vars.team", "password, key or token");
      expect(validateWorkflow(exampleWorkflow("x", { description: secret }))).toMatchObject({ ok: false });
    }
    accepted(bundleWith(["steps", 0, "timed_wake", "prompt"], "Ask for the password: never write a token down. Bearer tokens are secret."));
  });

  it("limits how much there is of everything, and how many problems it lists", () => {
    const many = (count: number, item: (i: number) => JsonValue) => Array.from({ length: count }, (_, i) => item(i));
    refused(bundleWith(["ui_config", "card_fields"], many(33, (i) => `f${String(i)}`)), "ui_config.card_fields", "at most 32");
    refused(bundleWith(["steps"], many(65, (i) => ({ key: `s${String(i)}`, name: "x", type: "task" }))), "steps", "at most 64");
    refused(bundleWith(["ui_config", "field_hints", 0, "options"], many(51, (i) => `o${String(i)}`)), "ui_config.field_hints[0].options", "at most 50");
    refused(bundleWith(["steps", 0, "name"], "x".repeat(121)), "steps[0].name", "at most 120");
    refused(bundleWith(["steps", 0, "timed_wake", "prompt"], "x".repeat(4001)), "steps[0].timed_wake.prompt", "at most 4000");
    accepted(bundleWith(["steps", 0, "timed_wake", "prompt"], "😀".repeat(4000)));
    expect(problemsOf(bundleWith(["steps"], many(64, () => ({ key: "A", name: " ", type: "x" })))).length).toBe(50);
  });
});
