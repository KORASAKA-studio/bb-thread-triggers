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
  const thread = { id: "parent", createdAt: Date.now(), projectId: "p", environmentId: "env", title: "fix", providerId: "codex", parentThreadId: null, originPluginId: null };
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
    created: () => events["thread.created"]({ thread }),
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
  assert.equal(f.requests[0].error, "");
  assert.equal(f.requests[1].error, "provider rejected");
  assert.match((await f.cli("check", "parent", "--event", "thread.failed")).stdout, /already fired/);
  assert.ok(!typesSeen.includes("turn/started"));
});
test("pre-turn rejection lookup pages past newer failures and matches only the request ID", async t => {
  const f = fixture(t);
  const cursors = [];
  f.sdk.threads.events.list = async ({ types, beforeSeq }) => {
    assert.deepEqual(types, ["client/turn/rejected"]);
    cursors.push(beforeSeq);
    const rows = beforeSeq ? [1] : Array.from({ length: 50 }, (_, i) => 51 - i);
    return rows.map(seq => ({ seq, type: "client/turn/rejected",
      data: { requestId: String(seq), message: "rejection " + seq } }));
  };
  await f.failedRequest("1", { errorInfo: null });
  assert.deepEqual(cursors, [undefined, "2"]);
  assert.equal(f.requests[0].error, "rejection 1");
});

test("idle and check match full assistant text while rendering only the output tail", async t => {
  const f = fixture(t);
  delete f.rule.webhook;
  f.rule.match = ["another phrase", "[READY]."];
  Object.assign(f.rule.when, { threads: ["another", f.thread.id], projects: ["project"], title: "^fix$" });
  const tail = "z".repeat(4000);
  const lastAssistantText = "Review [ReAdY].\n" + tail;
  const output = t.mock.method(f.sdk.threads, "output", async ({ threadId }) => {
    assert.equal(threadId, f.thread.id);
    return { output: lastAssistantText };
  });

  const preview = await f.cli("check", f.thread.id);
  assert.match(preview.stdout, /review: matched.*thread ID matches.*latest assistant message matches/);
  assert.ok(preview.stdout.includes(tail));
  assert.doesNotMatch(preview.stdout, /\[ready\]/i);
  assert.equal(f.children.length, 0);
  await f.events["thread.idle"]({ thread: f.thread, lastAssistantText });
  assert.equal(output.mock.callCount(), 1);
  assert.equal(f.children.length, 1);
  assert.equal(f.children[0].prompt, "thread.idle " + tail + "  a.ts (+1 -1)");
});

test("idle trusts supplied assistant text and falls back when it is unavailable", async t => {
  const f = fixture(t);
  delete f.rule.webhook;
  f.thread.title = "ready for review";
  f.rule.match = "ready for review";
  const output = t.mock.method(f.sdk.threads, "output", async () => ({ output: "Ready for Review" }));

  for (const lastAssistantText of ["Still working", ""]) {
    await f.events["thread.idle"]({ thread: f.thread, lastAssistantText });
  }
  assert.equal(output.mock.callCount(), 0);
  assert.equal(f.children.length, 0);

  await f.events["thread.idle"]({ thread: f.thread, lastAssistantText: null });
  assert.equal(output.mock.callCount(), 1);
  assert.equal(f.children.length, 1);
  assert.match(f.children[0].prompt, /thread.idle Ready for Review/);
});

test("failed and pending events use the output fallback and check rejects mismatched threads", async t => {
  const f = fixture(t);
  delete f.rule.webhook;
  f.rule.match = "ready for review";
  f.rule.when.threads = ["Parent"];
  let latestOutput = "Ready for review";
  f.sdk.threads.output = async () => ({ output: latestOutput });

  assert.match((await f.cli("check", f.thread.id)).stdout, /review: skipped.*thread outside threads filter/);
  await f.pending();
  assert.equal(f.children.length, 0);

  f.rule.when.threads = [f.thread.id];
  latestOutput = null;
  assert.match((await f.cli("check", f.thread.id)).stdout, /review: skipped.*latest assistant message fails match filter/);
  await f.failedRequest("missing-output", { errorInfo: { category: "internal", providerCode: "ready for review" } });
  assert.equal(f.children.length, 0);
  f.sdk.threads.output = async () => { throw Error("output unavailable"); };
  assert.match((await f.cli("check", f.thread.id)).stdout, /review: skipped.*latest assistant message fails match filter/);

  f.sdk.threads.output = async () => ({ output: "Ready for review" });
  await f.failedRequest("with-output", { errorInfo: { category: "internal" } });
  await f.pending();
  assert.deepEqual(f.children.map(child => child.prompt.split(" ")[0]), ["thread.failed", "interaction.pending"]);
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

function clock(t) {
  let now = 100;
  t.mock.method(Date, "now", () => now);
  return n => { now = n; };
}
function useRows(f, rows) {
  f.sdk.threads.events.list = async ({ types, beforeSeq, limit }) => rows
    .filter(r => types.includes(r.type) && (!beforeSeq || r.seq < Number(beforeSeq)))
    .sort((a, b) => b.seq - a.seq).slice(0, Number(limit));
}
function turnRow(type, turnId, seq, createdAt, data = {}) {
  return { type, seq, createdAt, scope: { kind: "turn", turnId }, data };
}
function started(f, seq, createdAt) {
  f.state.turn = "t" + seq;
  useRows(f, [turnRow("turn/started", f.state.turn, seq, createdAt),
    turnRow("turn/completed", f.state.turn, seq + 1, createdAt)]);
}

test("creation is asynchronous and registers no admission hook or Git capture for an unrelated project", async t => {
  const f = fixture(t);
  assert.equal(f.events["message.dispatch"], undefined);
  f.rule.when = {};
  await f.created();
  assert.equal(f.calls.length, 0);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM lifecycle_baselines").get().n, 0);
});

test("timely creation baseline survives restart and idle rolls forward even when a rule skips", async t => {
  const tick = clock(t);
  const first = fixture(t);
  first.state.paths = [file("old.sql"), file("restored.sql"), file("kind.sql")];
  await first.created();
  first.dispose();
  const f = fixture(t, first.db);
  f.rule.when = { changed: ["**/*.sql"] };
  started(f, 1, 110);
  tick(120);
  f.state.paths = [...first.state.paths, file("new.ts")];
  await f.idle();
  assert.equal(f.children.length, 0);
  assert.match(f.logs.join(" "), /pre-turn baseline/);
  started(f, 2, 130);
  tick(140);
  f.state.paths = [file("old.sql"), file("kind.sql", "1", "added"), file("new.sql"), file("new.ts")];
  await f.idle();
  assert.match(f.requests[0].changedFiles, /restored.sql/);
  assert.match(f.requests[0].changedFiles, /kind.sql/);
  assert.match(f.requests[0].changedFiles, /new.sql/);
  assert.doesNotMatch(f.requests[0].changedFiles, /old.sql|new.ts/);
  assert.match((await f.cli("check", "parent")).stdout, /pre-turn baseline/);
  await f.idle();
  assert.equal(f.children.length, 1);
});

test("a creation capture completing at or after turn start falls back, including on check", async t => {
  const tick = clock(t);
  const f = fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.state.beforeRpc = () => { entered.resolve(); return release.promise; };
  const capture = f.created();
  await entered.promise;
  tick(120);
  release.resolve();
  await capture;
  for (const start of [115, 120]) {
    started(f, 1, start);
    assert.match((await f.cli("check", "parent")).stdout, /captured too late; using full current diff/);
  }
  tick(130);
  await f.idle();
  assert.equal(f.children.length, 1);
  assert.match(f.logs.join(" "), /captured too late/);
});

test("missing baseline and unknown start both explain full diff mode", async t => {
  const tick = clock(t);
  const f = fixture(t);
  tick(120);
  started(f, 1, 110);
  assert.match((await f.cli("check", "parent")).stdout, /no usable baseline; using full current diff/);
  f.sdk.threads.events.list = async () => [];
  await f.idle();
  assert.match(f.logs.join(" "), /turn start unavailable; using full current diff/);
  assert.equal(f.children.length, 1);
});

test("failed evaluation saves its diff for the next turn even for an idle-only rule", async t => {
  const tick = clock(t);
  const f = fixture(t);
  f.rule.on = "thread.idle";
  await f.fail();
  assert.equal(f.children.length, 0);
  tick(130);
  started(f, 2, 120);
  await f.idle();
  assert.match(f.logs.join(" "), /delta contains 0/);
  assert.equal(f.children.length, 0);
});

test("pending and idle claim the same change on a checkout with pre-existing edits", async t => {
  const tick = clock(t);
  const f = fixture(t);
  f.state.paths = [file("old.sql")];
  await f.created();
  tick(130);
  started(f, 2, 120);
  f.state.paths.push(file("new.ts"));
  await f.pending();
  await f.idle();
  assert.equal(f.children.length, 1);
  assert.equal(f.requests.length, 1);
  assert.match((await f.cli("check", "parent")).stdout, /already fired/);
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

test("idle ignores newer rejected requests and nested completions across history pages", async t => {
  const tick = clock(t), f = fixture(t);
  await f.created();
  tick(160);
  const rows = [turnRow("turn/started", "outer", 1, 90), turnRow("turn/completed", "outer", 2, 110)];
  for (let n = 0; n < 27; n++) {
    rows.push(turnRow("turn/started", "nested" + n, 3 + 2*n, 120, { parentToolCallId: "tool" }),
      turnRow("turn/completed", "nested" + n, 4 + 2*n, 130));
  }
  rows.push(turnRow("client/turn/requested", "unused", 90, 140, { target: { kind: "new-turn" } }),
    turnRow("client/turn/rejected", "unused", 91, 150));
  useRows(f, rows);
  assert.match((await f.cli("check", "parent")).stdout, /baseline captured too late; using full current diff/);
  rows.push(turnRow("turn/completed", "unmatched", 92, 155));
  assert.match((await f.cli("check", "parent")).stdout, /turn start unavailable; using full current diff/);
});

test("a new turn can restore an earlier tree or repeat a previous delta", async t => {
  const tick = clock(t), f = fixture(t);
  f.state.paths = [];
  await f.created();
  for (const [i, paths] of [[file("a")], [file("a"), file("b")], [file("a")], [file("a"), file("b")]].entries()) {
    started(f, i + 1, 110 + 20*i);
    tick(120 + 20*i);
    f.state.paths = paths;
    await f.pending();
    await f.idle();
    assert.equal(f.requests.length, i + 1);
  }
  assert.match(f.requests[2].changedFiles, /b \(\+0 -0\)/);
  assert.doesNotMatch(f.requests[2].changedFiles, /a \(/);
});

test("fallback pending and correlated idle share one claim within the provider turn", async t => {
  const tick = clock(t), f = fixture(t);
  await f.created();
  f.state.rev = "edited";
  f.state.turn = "t2";
  tick(130);
  useRows(f, []);
  await f.pending();
  started(f, 2, 110);
  await f.idle();
  assert.equal(f.requests.length, 1);
  assert.match(f.logs.join(" "), /using full current diff/);
  assert.match(f.logs.join(" "), /pre-turn baseline/);
});

test("idle on a clean checkout delivers after restart when pending belonged to an earlier turn", async t => {
  const first = fixture(t);
  delete first.rule.when;
  first.state.files = false;
  first.state.turn = "t1";
  await first.pending();
  assert.equal(first.children.length, 1);
  assert.equal(first.requests.length, 1);
  first.dispose();

  const restarted = fixture(t, first.db);
  delete restarted.rule.when;
  restarted.state.files = false;
  restarted.state.turn = "t2";
  await restarted.idle();
  assert.equal(restarted.children.length, 1);
  assert.equal(restarted.requests.length, 1);
});

test("pending without a turn ID and correlated idle deliver once, including after restart", async t => {
  const tick = clock(t), first = fixture(t);
  await first.created();
  tick(130);
  first.state.rev = "edited";
  first.state.turn = null;
  await first.pending();
  assert.equal(first.requests.length, 1);
  first.dispose();
  const f = fixture(t, first.db);
  f.state.rev = "edited";
  started(f, 2, 110);
  assert.match((await f.cli("check", "parent")).stdout, /already fired/);
  await f.idle();
  tick(140);
  await f.idle();
  assert.equal(f.requests.length, 0);
  assert.equal(f.children.length, 0);
  assert.equal(JSON.parse((await f.cli("history", "--json")).stdout).length, 1);
});

test("baseline pending and idle with failed event history deliver once across idle replays", async t => {
  const tick = clock(t), f = fixture(t);
  await f.created();
  started(f, 2, 110);
  tick(130);
  f.state.rev = "edited";
  await f.pending();
  assert.match(f.logs.join(" "), /pre-turn baseline/);
  f.sdk.threads.events.list = async () => { throw Error("history unavailable"); };
  await f.idle();
  tick(140);
  await f.idle();
  assert.match(f.logs.join(" "), /using full current diff/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.children.length, 1);
});

test("a consumed pending correlation allows a later turn to restore the same tree", async t => {
  const tick = clock(t), f = fixture(t);
  f.state.paths = [];
  await f.created();
  started(f, 1, 110);
  tick(120);
  f.state.paths = [file("a")];
  f.state.turn = null;
  await f.pending();
  await f.idle();
  assert.equal(f.requests.length, 1);
  started(f, 2, 130);
  tick(140);
  f.state.paths.push(file("b"));
  await f.idle();
  started(f, 3, 150);
  tick(160);
  f.state.paths = [file("a")];
  await f.idle();
  assert.equal(f.requests.length, 3);
  assert.match(f.requests[2].changedFiles, /b \(\+0 -0\)/);
});

test("a new active turn expires an unresolved pending claim even when the prior idle was missed", async t => {
  const tick = clock(t), f = fixture(t);
  await f.created();
  tick(120);
  f.state.rev = "edited";
  f.state.turn = null;
  await f.pending();
  await f.events["thread.active"]({ thread: f.thread });
  started(f, 2, 130);
  tick(140);
  await f.idle();
  assert.equal(f.requests.length, 2);
});

test("a later recorded turn start excludes a pending claim left open across downtime", async t => {
  const tick = clock(t), first = fixture(t);
  await first.created();
  tick(120);
  first.state.rev = "edited";
  first.state.turn = null;
  await first.pending();
  first.dispose();
  const f = fixture(t, first.db);
  f.state.rev = "edited";
  started(f, 2, 130);
  tick(140);
  await f.idle();
  assert.equal(f.children.length, 1);
});

test("an idle evaluation that finishes ahead of unresolved pending still shares its claim", async t => {
  const tick = clock(t), f = fixture(t);
  await f.created();
  started(f, 2, 110);
  tick(130);
  f.state.turn = null;
  f.state.rev = "edited";
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const read = f.sdk.threads.getPluginMetadata;
  f.sdk.threads.getPluginMetadata = async args => {
    f.sdk.threads.getPluginMetadata = read;
    entered.resolve();
    await gate.promise;
    return read(args);
  };
  const pending = f.pending();
  await entered.promise;
  await f.idle();
  gate.resolve();
  await pending;
  assert.equal(f.children.length, 1);
  assert.equal(f.requests.length, 1);
});

test("pre-turn rejection message takes priority over structured classification", async t => {
  const f = fixture(t);
  f.sdk.threads.events.list = async () => [{ type: "client/turn/rejected", data: { requestId: "r", message: "quota exhausted" } }];
  await f.failedRequest("r", { errorInfo: { category: "rate-limit", httpStatusCode: 429 } });
  await f.failedRequest("missing", { errorInfo: { category: "unauthorized" } });
  assert.deepEqual(f.requests.map(r => r.error), ["quota exhausted", "unauthorized"]);
});

test("validation logs omit raw values, names and unknown keys while validate retains diagnostics", async t => {
  const f = fixture(t);
  const marker = randomUUID();
  f.rule.name = marker;
  f.rule.when.changed = ["[" + marker];
  f.rule[marker] = true;
  await f.idle();
  assert.ok(!f.logs.join(" ").includes(marker));
  assert.match(f.logs.join(" "), /rule 1 when.changed.0: Invalid changed-file pattern/);
  assert.match(f.logs.join(" "), /Unknown field/);
  const result = await f.cli("validate");
  assert.equal(result.exitCode, 1);
  assert.ok(result.stderr.includes("[" + marker));
});
