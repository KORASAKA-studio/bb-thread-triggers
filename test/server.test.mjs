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
          { outcome: "available", truncated: false, shortstat: "1 file", mergeBaseRef: "trunk", files: state.files ?
            [{ path: "a.ts", revision: state.rev, additions: 1, deletions: 1 }] : [] });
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
    active: () => events["thread.active"]({ thread }),
    failedRequest: id => events["turn.failed"]({ threadId: thread.id, requestId: id, turnId: null }),
    idle: () => events["thread.idle"]({ thread, lastAssistantText: "z".repeat(4100) }),
    fail: () => events["thread.failed"]({ thread, error: "failed test" }),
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
  await f.fail();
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
  await f.fail();
  await f.failedRequest("first");
  await Promise.all([f.failedRequest("second"), f.failedRequest("second"), f.fail()]);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].error, "provider rejected");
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
test("dirty turn-start snapshot survives restart and compares against the same request and base", async t => {
  const first = fixture(t);
  first.rule.when.base = "release";
  await first.active();
  first.dispose();
  const f = fixture(t, first.db);
  f.rule.when.base = "release";
  assert.match((await f.cli("check", "parent")).stdout, /unchanged since turn-start snapshot/);
  await f.idle();
  assert.equal(f.children.length, 0);
  f.state.rev = "edit";
  assert.match((await f.cli("check", "parent")).stdout, /changed since turn-start snapshot/);
  await f.idle();
  assert.equal(f.children.length, 1);
  f.state.turn = "missed-start";
  f.state.rev = "next";
  assert.match((await f.cli("check", "parent")).stdout, /no turn-start snapshot; using current diff/);
  await f.idle();
  assert.equal(f.children.length, 2);
});
test("idle waits for a concurrent active snapshot and later turns capture a new baseline", async t => {
  const f = fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.state.beforeRpc = () => { entered.resolve(); return release.promise; };
  const active = f.active();
  await entered.promise;
  const idle = f.idle();
  release.resolve();
  await Promise.all([active, idle]);
  assert.equal(f.children.length, 0);
  f.state.turn = "second";
  f.state.rev = "already-dirty";
  await f.active();
  await f.idle();
  assert.equal(f.children.length, 0);
  f.state.rev = "edited";
  await f.idle();
  assert.equal(f.children.length, 1);
});
