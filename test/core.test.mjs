import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { parseRules, mergeRules } from "../src/rules.ts";
import { filterFiles, fingerprint, isOwnChild, match } from "../src/match.ts";
import { render, renderPrompt } from "../src/template.ts";

const spec = { name: "review", on: "thread.idle", run: { provider: "codex", model: "one", prompt: "Review" } };
const parse = (...rules) => parseRules(JSON.stringify({ version: 1, rules }), "project.json");
const rule = parse(spec).rules[0];
const subject = { event: "thread.idle", provider: "codex", model: "one", projectId: "p", projectName: "App", title: "fix button", threadId: "thr_parent", lastAssistant: "" };
const file = { path: "src/a.ts", additions: 1, deletions: 1, revision: "one" };
const diff = { files: [file], stat: "", base: "main" };

test("example YAML parses and every prompt file exists", () => {
  const url = new URL("../examples/thread-triggers.yml", import.meta.url);
  const result = parseRules(readFileSync(url, "utf8"), url.pathname);
  assert.deepEqual(result.errors, []);
  assert.equal(result.rules.length, 3);
  for (const r of result.rules) {
    assert.equal(r.run.skipIfSameModel, true);
    assert.match(readFileSync(new URL(r.run.promptFile, url), "utf8"), /Checked \/ Not checked/);
  }
});
test("validation isolates bad regex, event, prompt and unknown keys", () => {
  const result = parse({ ...spec, when: { title: "[" } }, { ...spec, on: "other" },
    { ...spec, run: { ...spec.run, promptFile: "file" } }, { ...spec, whn: {} }, spec);
  assert.equal(result.errors.length, 4);
  assert.deepEqual(result.rules, [rule]);
});
test("rejects malformed documents, versions, duplicate names and missing actions", () => {
  for (const [input, path] of [["version: [", "a.yml"], ["{", "a.json"], ["version: 2\nrules: []", "a.yml"]])
    assert.equal(parseRules(input, path).errors.length, 1);
  assert.equal(parse(spec, spec).errors.length, 1);
  assert.equal(parse({ name: "empty", on: "thread.failed" }).errors.length, 1);
});
test("project override can disable a global rule", () => {
  const other = { ...spec, name: "independent" };
  const result = mergeRules(parse(spec, other), parse({ ...spec, enabled: false }));
  assert.deepEqual(result.rules.map(r => [r.name, r.enabled]), [["review", false], ["independent", true]]);
});
test("globs normalize Windows paths and apply exclusions regardless of order", () => {
  const files = ["src\\db\\a.sql", "src/db/a.md", "docs/a.sql", ".config/test"].map(path => ({ ...file, path }));
  const compile = changed => parse({ ...spec, when: { changed } }).rules[0].when.changed;
  assert.deepEqual(filterFiles(files, compile(["!**/*.md", "src/**"])), [files[0]]);
  assert.deepEqual(filterFiles(files, compile(["!src/**"])), files.slice(2));
});
test("event arrays, project id/name, title and provider conditions", () => {
  const multi = parse({ ...spec, on: ["interaction.pending", "thread.failed"],
    when: { projects: ["App"], providers: ["codex"], title: "^fix" } }).rules[0];
  assert.deepEqual(match(multi, { ...subject, event: "thread.failed" }, diff).reasons, []);
  assert.equal(match(multi, { ...subject, title: "", projectName: "", provider: "" }, diff).reasons.length, 4);
});
test("match and threads accept nonempty strings in their documented shapes", () => {
  const single = parse({ ...spec, match: "[ready]", when: { threads: ["thr_parent"] } });
  assert.deepEqual(single.errors, []);
  assert.deepEqual(single.rules[0].match, ["[ready]"]);
  assert.deepEqual(single.rules[0].when.threads, ["thr_parent"]);
  const multiple = parse({ ...spec, match: ["first", "second"] });
  assert.deepEqual(multiple.errors, []);
  assert.deepEqual(multiple.rules[0].match, ["first", "second"]);

  for (const fields of [
    ...[null, 123, "", [], ["ok", ""], ["ok", false]].map(match => ({ match })),
    ...[null, "thr_parent", [], [""], [123]].map(threads => ({ when: { threads } })),
    { when: { match: "ready" } },
  ]) {
    const result = parse({ ...spec, ...fields, name: "invalid" }, spec);
    assert.equal(result.errors.length, 1);
    assert.deepEqual(result.rules, [rule]);
  }
});
test("assistant text and exact triggering thread ID combine with other filters", () => {
  const filtered = parse({ ...spec, topLevelOnly: false, match: ["other phrase", "[READY]."],
    when: { threads: ["thr_other", "thr_parent"], projects: ["App"], title: "^fix (button|menu)$",
      providers: ["codex"], codeChanged: true } }).rules[0];
  const eligible = { ...subject, lastAssistant: "Review [ReAdY]. Proceed", parentThreadId: "thr_ancestor" };
  assert.deepEqual(match(filtered, eligible, diff).reasons, []);
  assert.deepEqual(match(filtered, { ...eligible, lastAssistant: "Other Phrase" }, diff).reasons, []);
  const byId = { ...filtered, when: { ...filtered.when, projects: ["p"] } };
  assert.deepEqual(match(byId, eligible, diff).reasons, []);

  for (const threadId of ["THR_PARENT", "thr_parent_suffix", "parent"]) {
    assert.deepEqual(match(filtered, { ...eligible, threadId, parentThreadId: "thr_parent" }, diff).reasons,
      ["thread outside threads filter"]);
  }
  for (const lastAssistant of ["", "Review READY.", "Review [READY]!", "fix button"]) {
    assert.deepEqual(match(filtered, { ...eligible, lastAssistant }, diff).reasons,
      ["latest assistant message fails match filter"]);
  }
  assert.equal(match(filtered, { ...eligible, event: "thread.failed", title: "Fix button", projectName: "app", provider: "other" },
    { ...diff, files: [] }).reasons.length, 5);
  assert.deepEqual(match(rule, subject, diff).reasons, []);
});
test("codeChanged uses filtered files and declines non-git or incomplete diffs", () => {
  const r = { ...rule, when: { codeChanged: true } };
  assert.equal(match(r, subject, { ...diff, files: [] }).reasons.length, 1);
  assert.equal(match(r, subject, { ...diff, problem: "git not_applicable" }).reasons[0], "git not_applicable");
  assert.equal(match(parse({ ...spec, when: { changed: ["*.css"], codeChanged: true } }).rules[0], subject, diff).reasons.length, 1);
  assert.deepEqual(match(r, subject, diff).reasons, []);
});
test("skipIfSameModel compares both provider and model", () => {
  const r = { ...rule, run: { ...rule.run, skipIfSameModel: true } };
  assert.deepEqual(match(r, subject, diff).reasons, ["same provider and model"]);
  assert.deepEqual(match(r, { ...subject, provider: "other" }, diff).reasons, []);
});
test("origin and metadata guard own children even with topLevelOnly disabled", () => {
  assert.ok(isOwnChild("plugin", "plugin"));
  assert.ok(isOwnChild("plugin", null, { threadTriggers: true }));
  assert.equal(isOwnChild("plugin", "other", {}), false);
  assert.deepEqual(match({ ...rule, topLevelOnly: false }, { ...subject, ownChild: true }, diff).reasons, ["own child thread"]);
  assert.equal(match(rule, { ...subject, parentThreadId: "parent" }, diff).reasons.length, 1);
});
test("templates replace once, leave unknown names empty and add fallback context", () => {
  const vars = { "thread.id": "parent", changedFiles: "a (+1 -0)", outputTail: "{{nested}}" };
  assert.equal(render("{{ outputTail }}:{{unknown}}:{{constructor}}", vars), "{{nested}}::");
  assert.equal(renderPrompt("{{ changedFiles }}", vars), vars.changedFiles);
  assert.match(renderPrompt("Review", vars), /Parent thread: parent\nChanged files:\na \(\+1 -0\)/);
});
test("fingerprints are order-independent, revision-sensitive and turn-scoped without files", () => {
  const other = { ...file, path: "b" };
  assert.equal(fingerprint([file, other], "A"), fingerprint([other, file], "B"));
  assert.notEqual(fingerprint([file], "A"), fingerprint([{ ...file, revision: "two" }], "A"));
  assert.notEqual(fingerprint([], "A"), fingerprint([], "B"));
});

test("authenticated webhooks validate HTTPS or exact loopback destinations", () => {
  const validate = (url, auth = true) => parse({ name: "hook", on: "thread.failed",
    webhook: { url, ...(auth ? { secretSetting: "webhookSecret" } : {}) } });
  for (const host of ["example.org", "localhost.example.org", "localhost@untrusted.example", "127.0.0.2"]) {
    assert.match(validate("http://" + host).errors[0], /secretSetting requires HTTPS/);
  }
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) assert.deepEqual(validate("http://" + host + ":8090").errors, []);
  assert.deepEqual(validate("https://example.org").errors, []);
  assert.deepEqual(validate("http://example.org", false).errors, []);
  assert.ok(validate("invalid").errors.length);
});
test("invalid globs fail during load and leave valid siblings available", () => {
  for (const pattern of ["!", "", "[invalid", "[z-a]"]) {
    const result = parse({ ...spec, name: "broken", when: { changed: [pattern] } }, spec);
    assert.deepEqual(result.rules.map(r => r.name), ["review"]);
    assert.ok(result.errors[0].includes("Invalid changed glob " + JSON.stringify(pattern)));
  }
});
test("local install instructions install locked dependencies first", () => {
  const doc = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.match(doc.split("## First rule")[0], /npm ci\r?\nbb plugin install \.\r?\n/);
});

test("marketplace overview ships beside the manifest in the supported format", () => {
  const overview = readFileSync(new URL("../PLUGIN_OVERVIEW.md", import.meta.url), "utf8");
  assert.ok(overview.length > 0 && overview.length <= 4000);
  assert.doesNotMatch(overview, /^# |<html|!\[/mi);
  assert.match(overview, /Thread Triggers by Korasaka/);
  assert.match(overview, /MIT License/);
});
