import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import register from "../server.ts";

function fixture(t, db = new DatabaseSync(":memory:")) {
  t.after(() => { if (db.isOpen) db.close(); });
  const events = {}, children = [], logs = [], calls = [], requests = [];
  const state = { rev: "1", turn: "t1", git: true, files: true, marked: false, token: randomUUID() };
  const rule = { name: "review", on: ["thread.idle", "thread.failed", "interaction.pending"],
    when: { codeChanged: true }, run: { model: "reviewer", provider: "codex", promptFile: "skills/test.md" },
    webhook: { url: "https://example.invalid/review", secretSetting: "webhookSecret" } };
  const global = { version: 1, rules: [{ ...rule, enabled: false }] };
  const project = { version: 1, rules: [rule] };
  const root = "C:\\repo";
  const data = new Map([["C:\\home\\.bb\\thread-triggers.yml", global],
    [root + "\\.bb\\thread-triggers.json", project], [root + "\\.bb\\skills\\test.md", "{{event}} {{outputTail}} {{error}} {{changedFiles}}"]]);
  const thread = { id: "parent", projectId: "p", environmentId: "env", title: "fix", providerId: "codex", parentThreadId: null, originPluginId: null };
  let cli, dispose;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, rule.webhook.url);
    assert.ok(options.headers.Authorization === "Bearer " + state.token);
    requests.push(JSON.parse(options.body));
    return new Response(null, { status: state.http ?? 204 });
  });
  const bb = {
    pluginId: "plugin", onDispose(fn) { dispose = fn; }, cli: { register(value) { cli = value; } },
    settings: { define(schema) {
      assert.equal(schema.webhookSecret.secret, true);
      return { get: async () => ({ globalRulesPath: "~/.bb/thread-triggers.yml", webhookSecret: state.token }) };
    } },
    storage: { database: () => db, migrate: (_, statements) => {
      const { user_version: index } = db.prepare("PRAGMA user_version").get();
      for (const sql of statements.slice(index)) db.exec(sql);
      db.exec("PRAGMA user_version = " + statements.length);
    } },
    experimental_hooks: { on: (name, fn) => { events[name] = fn; } },
    events: { on: (name, fn) => { events[name] = fn; } },
    log: { warn: msg => logs.push(msg), info: msg => logs.push(msg) },
    sdk: {
      threadSections: { list: async () => [{ id: "sec_review", name: "Review" }] },
      projects: { get: async () => ({ name: "project", sources: [{ type: "local_path", path: root, hostId: "windows" }] }) },
      environments: { get: async () => ({ hostId: "windows" }) },
      hosts: { directory: async () => ({ directory: "C:\\home" }),
        pathsExist: async ({ paths }) => ({ existence: Object.fromEntries(paths.map(p => [p, data.has(p)])) }) },
      files: { read: async ({ hostId, path }) => {
        assert.equal(hostId, "windows");
        assert.ok(data.has(path));
        const entry = data.get(path);
        return { content: typeof entry === "string" ? entry : JSON.stringify(entry), contentEncoding: "utf8" };
      } },
      plugins: { callRpc: async ({ method, input, outputSchema }) => {
        calls.push(input);
        if (state.beforeRpc) await state.beforeRpc();
        if (!state.git) return outputSchema.parse({ outcome: "not_applicable" });
        return outputSchema.parse(method === "workspaceStatus" ? { outcome: "available", workspace: { branch: { defaultBranch: "trunk" } } } :
          { outcome: "available", truncated: false, shortstat: "1 file", mergeBaseRef: "trunk", files: state.paths ?? (state.files ?
            [{ path: "a.ts", revision: state.rev, changeKind: "modified", additions: 1, deletions: 1 }] : []) });
      } },
      threads: { get: async () => thread, getPluginMetadata: async () => ({ threadTriggers: state.marked }),
        defaultExecutionOptions: async () => ({ model: "author" }), output: async () => ({ output: "last reply" }),
        events: { list: async ({ types }) => types.includes("client/turn/requested")
          ? [{ type: "client/turn/requested", data: { requestId: state.turn } }]
          : [{ scope: { kind: "turn", turnId: state.turn } }] },
        spawn: async args => { children.push(args); return { id: "child" + children.length }; } },
    },
  };
  register(bb);
  return { state, rule, thread, calls, requests, children, logs, dispose, sdk: bb.sdk, db,
    dispatch: (context = {}) => events["message.dispatch"]({ thread, ...context }),
    events,
    failedRequest: (requestId, details = {}) => events["turn.failed"]({ threadId: thread.id, requestId, turnId: null, ...details }),
    idle: () => events["thread.idle"]({ thread, lastAssistantText: "z".repeat(4100) }),
    fail: () => events["turn.failed"]({ threadId: thread.id, requestId: state.rev, turnId: null, errorInfo: { category: "internal", providerCode: "failed test" } }),
    pending: () => events["interaction.pending"]({ thread, interaction: { turnId: state.turn } }),
    cli: (...args) => cli.run(args, { projectId: "p" }),
  };
}
test("CLI preview resolves remote Windows prompt and project override without side effects", async t => {
  const f = fixture(t);
  const rules = JSON.parse((await f.cli("rules", "--json")).stdout);
  assert.equal(rules[0].source, "C:\\repo\\.bb\\thread-triggers.json");
  assert.equal((await f.cli("validate")).exitCode, 0);
  assert.match((await f.cli("check", "parent")).stdout, /thread.idle last reply  a.ts/);
  assert.deepEqual(f.children, []);
  assert.deepEqual(f.requests, []);
  assert.equal((await f.cli("history", "--json")).stdout, "[]");
});
test("overlapping events share a SQLite claim and changed revision starts another child", async t => {
  const f = fixture(t);
  await Promise.all([f.idle(), f.idle()]);
  assert.equal(f.children.length, 1);
  const [child] = f.children;
  assert.deepEqual(child.environment, { type: "reuse", environmentId: "env" });
  assert.equal(child.visibility, "visible");
  assert.equal(child.parentNotifications, "off");
  assert.ok(child.pluginMetadata.threadTriggers);
  assert.equal(f.requests[0].outputTail.length, 4000);
  assert.ok(f.calls.some(c => c.target?.type === "all" && c.target.mergeBaseBranch === "trunk"));
  assert.match((await f.cli("check", "parent")).stdout, /already fired/);
  f.state.rev = "2";
  await f.fail();
  assert.match(f.children[1].prompt, /failed test/);
  const rows = JSON.parse((await f.cli("history", "--limit", "1", "--json")).stdout);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].webhookStatus, "204");
  assert.equal(rows[0].child, "child2");
});
test("non-git path rules skip, webhook-only pending events dedupe by turn", async t => {
  const f = fixture(t);
  f.state.git = false;
  await f.idle();
  assert.match(f.logs.join(" "), /not_applicable/);
  assert.equal(f.children.length, 0);
  delete f.rule.run;
  delete f.rule.when;
  f.state.http = 503;
  await f.pending();
  await f.pending();
  f.state.turn = "t2";
  await f.pending();
  assert.equal(f.requests.length, 2);
  assert.equal(JSON.parse((await f.cli("history", "--json")).stdout)[0].webhookStatus, "503");
  assert.ok(!f.logs.join(" ").includes(f.state.token));
});
test("empty diff, both loop guards and disposal prevent dispatch", async t => {
  const f = fixture(t);
  f.state.files = false;
  await f.idle();
  f.state.files = true;
  f.state.marked = true;
  await f.idle();
  f.state.marked = false;
  f.thread.originPluginId = "plugin";
  await f.idle();
  f.thread.originPluginId = null;
  f.dispose();
  await f.idle();
  assert.equal(f.children.length, 0);
  assert.equal(f.requests.length, 0);
});

test("disposal during an SDK read stops both subsequent actions", async t => {
  const f = fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.state.beforeRpc = () => { entered.resolve(); return release.promise; };
  const pending = f.idle();
  await entered.promise;
  f.dispose();
  release.resolve();
  await pending;
  assert.equal(f.children.length, 0);
  assert.equal(f.requests.length, 0);
});

test("unreadable prompt still allows webhook delivery and records partial result", async t => {
  const f = fixture(t);
  f.rule.run.promptFile = "missing.md";
  f.rule.when.base = "release";
  await f.idle();
  const row = JSON.parse((await f.cli("history", "--json")).stdout)[0];
  assert.equal(row.spawnStatus, "failed");
  assert.equal(row.webhookStatus, "204");
  assert.equal(f.calls[0].target.mergeBaseBranch, "release");
  assert.match(f.logs.join(" "), /cannot read prompt file/);
});

test("idle events with empty diff use the recorded turn for dedupe", async t => {
  const f = fixture(t);
  f.state.files = false;
  delete f.rule.when;
  await f.idle();
  await f.idle();
  f.state.turn = "next";
  await f.idle();
  assert.equal(f.children.length, 2);
});

test("failed requests before a provider turn each deliver once, regardless of older turns", async t => {
  const f = fixture(t);
  f.state.files = false;
  delete f.rule.run;
  delete f.rule.when;
  const typesSeen = [];
  f.sdk.threads.events.list = async ({ types }) => {
    typesSeen.push(...types);
    if (types.includes("client/turn/requested")) return [{ type: "client/turn/requested", data: { requestId: "second" } }];
    if (types.includes("client/turn/rejected")) return [{ type: "client/turn/rejected", data: { requestId: "second", message: "provider rejected" } }];
    return [{ scope: { kind: "turn", turnId: "older" } }];
  };
  assert.equal(f.events["thread.failed"], undefined);
  await f.failedRequest("first");
  await Promise.all([f.failedRequest("second"), f.failedRequest("second")]);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].error, "");
  assert.match((await f.cli("check", "parent", "--event", "thread.failed")).stdout, /already fired/);
  assert.ok(!typesSeen.includes("turn/started"));
});
test("output and model reads fail independently and preserve dispatch", async t => {
  const f = fixture(t);
  f.rule.run.skipIfSameModel = true;
  f.sdk.threads.output = async () => { throw Error(); };
  await f.fail();
  assert.equal(f.requests[0].outputTail, "");
  assert.equal(f.requests[0]["thread.model"], "author");
  f.state.rev = "2";
  f.sdk.threads.output = async () => ({ output: "available" });
  f.sdk.threads.defaultExecutionOptions = async () => { throw Error(); };
  const check = await f.cli("check", "parent");
  assert.match(check.stdout, /model unknown.*treating it as different/);
  await f.fail();
  assert.equal(f.requests[1].outputTail, "available");
  assert.equal(f.requests[1]["thread.model"], "");
  assert.match(f.logs.join(" "), /parent model unknown/);
});
test("exact environment path wins over the default source on the same host", async t => {
  const f = fixture(t);
  f.sdk.projects.get = async () => ({ name: "p", sources: [
    { path: "C:\\wrong", hostId: "windows", isDefault: true },
    { path: "C:\\repo", hostId: "windows" },
  ] });
  f.sdk.environments.get = async () => ({ hostId: "windows", path: "c:/Repo/" });
  await f.idle();
  assert.equal(f.children.length, 1);
});
for (const action of ["spawn", "webhook"]) {
  test("disposal during " + action + " leaves the history claim pending", async t => {
    const f = fixture(t);
    let readSignal;
    f.sdk.threads.getPluginMetadata = async ({ signal }) => { readSignal = signal; return {}; };
    if (action === "spawn") f.sdk.threads.spawn = async () => { f.dispose(); return { id: "late" }; };
    else t.mock.method(globalThis, "fetch", async () => { f.dispose(); throw Error("aborted"); });
    await f.idle();
    assert.equal(readSignal.aborted, true);
    const row = f.db.prepare("SELECT * FROM triggers").get();
    assert.equal(row.webhookStatus, "pending");
    assert.equal(row.spawnStatus, action === "spawn" ? "pending" : "created");
  });
}
test("children inherit the parent section and support explicit section name or ID", async t => {
  const f = fixture(t);
  f.thread.sectionId = "sec_parent";
  await f.idle();
  assert.equal(f.children[0].sectionId, "sec_parent");
  for (const section of ["Review", "sec_review"]) {
    f.state.rev = section;
    f.rule.run.section = section;
    await f.idle();
    assert.equal(f.children.at(-1).sectionId, "sec_review");
  }
  f.state.rev = "missing";
  f.rule.run.section = "Missing";
  assert.match((await f.cli("check", "parent")).stdout, /cannot resolve sidebar section/);
  await f.idle();
  assert.equal(f.children.length, 3);
  assert.equal(f.requests.length, 4);
});

function file(path, revision = "1", changeKind = "modified") {
  return { path, revision, changeKind, additions: 1, deletions: 0 };
}

test("persisted per-path baseline limits globs and prompts to dispatch edits", async t => {
  const first = fixture(t);
  first.rule.when = { changed: ["**/*.sql"] };
  first.state.paths = [file("old.sql"), file("restore.sql"), file("kind.sql"), file("__proto__")];
  assert.deepEqual(await first.dispatch(), { action: "proceed" });
  first.dispose();
  const f = fixture(t, first.db);
  f.rule.when = { changed: ["**/*.sql"] };
  f.state.paths = [...first.state.paths, file("new.ts")];
  await f.idle();
  assert.equal(f.children.length, 0);
  f.state.paths = [file("old.sql"), file("kind.sql", "1", "added"), file("new.sql"), file("__proto__")];
  await f.idle();
  const paths = f.requests[0].changedFiles;
  assert.match(paths, /restore\.sql \(\+0 -0\)/);
  assert.match(paths, /kind\.sql/);
  assert.match(paths, /new\.sql/);
  assert.doesNotMatch(paths, /old\.sql|__proto__/);
  await f.idle();
  assert.equal(f.children.length, 1);
});

test("idle freezes its baseline before the next dispatch can replace it", async t => {
  const f = fixture(t);
  await f.dispatch();
  f.state.rev = "2";
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.sdk.threads.getPluginMetadata = async () => { entered.resolve(); await release.promise; return {}; };
  const idle = f.idle();
  await entered.promise;
  await f.dispatch();
  release.resolve();
  await idle;
  assert.equal(f.children.length, 1);
  assert.match((await f.cli("check", "parent")).stdout, /dispatch delta contains 0/);
});

test("late completion of an older dispatch cannot overwrite the newest baseline", async t => {
  const f = fixture(t);
  f.rule.when.base = "main";
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const rpc = f.sdk.plugins.callRpc;
  let first = true;
  f.sdk.plugins.callRpc = async args => {
    const result = await rpc(args);
    if (first) { first = false; entered.resolve(); await release.promise; }
    return result;
  };
  const earlier = f.dispatch({ requestId: "older" });
  await entered.promise;
  f.state.rev = "2";
  await f.dispatch({ requestId: "newer" });
  release.resolve();
  await earlier;
  assert.equal(f.db.prepare("SELECT request FROM dispatch_baselines").get().request, "newer");
  await f.idle();
  assert.equal(f.children.length, 0);
});

test("dispatch timeout proceeds, clears the previous baseline and ignores a late SDK response", async t => {
  const f = fixture(t);
  await f.dispatch();
  const release = Promise.withResolvers();
  f.state.beforeRpc = () => release.promise;
  const started = performance.now();
  assert.deepEqual(await f.dispatch(), { action: "proceed" });
  assert.ok(performance.now() - started < 4000);
  release.resolve();
  f.state.beforeRpc = undefined;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.db.prepare("SELECT maps FROM dispatch_baselines").get().maps, null);
  assert.match((await f.cli("check", "parent")).stdout, /no dispatch baseline; using full current diff/);
  await f.idle();
  assert.match(f.logs.join(" "), /no dispatch baseline/);
  assert.equal(f.children.length, 1);
});

test("dispatch caches rule eligibility and skips Git for projects without diff rules", async t => {
  const f = fixture(t);
  f.rule.when = {};
  const reads = t.mock.method(f.sdk.projects, "get");
  await f.dispatch();
  await f.dispatch();
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(f.calls.length, 0);
  f.thread.environmentId = "other";
  f.sdk.projects.get = async () => { throw Error("unavailable"); };
  assert.deepEqual(await f.dispatch(), { action: "proceed" });
  assert.equal(f.db.prepare("SELECT maps FROM dispatch_baselines").get().maps, null);
});

test("failures dedupe by request even across diff edits and correlate only their own errors", async t => {
  const f = fixture(t);
  f.rule.when.base = "main";
  f.sdk.threads.events.list = async () => [
    { type: "system/error", scope: { kind: "thread" }, data: { message: "unscoped" } },
    { type: "system/error", scope: { kind: "turn", turnId: "other" }, data: { message: "wrong" } },
    { type: "system/error", scope: { kind: "turn", turnId: "mine" }, data: { message: "my failure" } },
  ];
  await f.failedRequest("a", { turnId: "mine" });
  assert.equal(f.calls.length, 1);
  await f.failedRequest("b", { turnId: "missing" });
  f.state.rev = "changed-after-failure";
  await f.failedRequest("a");
  await f.failedRequest("c", { turnId: "mine", errorInfo: { category: "rate-limit", httpStatusCode: 429 } });
  assert.deepEqual(f.requests.map(r => r.error), ["my failure", "", "rate-limit / 429"]);
});

test("forward and backward UNC paths select the same Windows source", async t => {
  const f = fixture(t);
  f.sdk.projects.get = async () => ({ name: "p", sources: [
    { path: "C:\\wrong", hostId: "windows", isDefault: true },
    { path: "\\\\Server\\Share\\Repo", hostId: "windows" },
  ] });
  f.sdk.environments.get = async () => ({ hostId: "windows", path: "//server/share/repo/" });
  const paths = [];
  f.sdk.hosts.pathsExist = async args => { paths.push(...args.paths); return { existence: {} }; };
  await f.idle();
  assert.ok(paths.includes("\\\\Server\\Share\\Repo\\.bb\\thread-triggers.yml"));
});
