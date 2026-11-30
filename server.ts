import type { BbPluginApi, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { eventSchema, type EventName } from "./src/rules.ts";
import { describeMatch, fingerprint, isOwnChild, match, type Diff } from "./src/match.ts";
import { render, renderPrompt } from "./src/template.ts";
import { loadRules, pathApi, readDiff, readText } from "./src/host.ts";
import { createHistory } from "./src/history.ts";

type Thread = PluginThreadEventPayloads["thread.idle"]["thread"];
type Details = { output?: string | null; error?: string | null; turnId?: string; failedRequest?: string };
const usage = {
  rules: "rules [--project <id>] [--json]", validate: "validate [--project <id>]",
  check: "check <threadId> [--event thread.idle]", history: "history [--limit N] [--json]",
};

export default function register(bb: BbPluginApi) {
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  bb.onDispose(() => lifetime.abort());
  const settings = bb.settings.define({
    globalRulesPath: { type: "string", label: "Global rules path", default: "~/.bb/thread-triggers.yml" },
    webhookSecret: { type: "string", label: "Webhook bearer token", secret: true },
  });
  const history = createHistory(bb);
  const capturing = new Map<string, Promise<void>>();
  const unboundStarts = new Map<string, string>();

  async function latestRequest(threadId: string, signal: AbortSignal) {
    const [row] = await bb.sdk.threads.events.list({ threadId, signal, types: ["client/turn/requested"], order: "desc", limit: "1" });
    return row?.type === "client/turn/requested" ? row.data.requestId : undefined;
  }

  async function snapshot(thread: Thread) {
    const { id: threadId, environmentId } = thread;
    if (!environmentId || isOwnChild(bb.pluginId, thread.originPluginId)) return;
    const metadata = await bb.sdk.threads.getPluginMetadata({ threadId, signal });
    if (isOwnChild(bb.pluginId, thread.originPluginId, metadata)) return;
    const request = await latestRequest(threadId, signal);
    const identity = request ?? "active:" + thread.updatedAt;
    if (!request) unboundStarts.set(threadId, identity);
    const config = await settings.get();
    const loaded = await loadRules(bb, config.globalRulesPath, signal, thread.projectId, environmentId);
    const bases = new Set(loaded.rules.filter(r => r.enabled && r.on.includes("thread.idle") && r.when.codeChanged)
      .map(r => r.when.base));
    await Promise.all([...bases].map(async base => {
      const diff = await readDiff(bb, environmentId, signal, base);
      signal.throwIfAborted();
      if (!diff.problem) history.snapshot(threadId, environmentId, identity, base ?? "", fingerprint(diff.files, ""));
    }));
  }

  bb.events.on("thread.active", ({ thread }) => {
    if (signal.aborted) return;
    unboundStarts.delete(thread.id);
    const work = snapshot(thread).catch(() => {
      if (!signal.aborted) bb.log.warn(thread.id + ": turn-start snapshot unavailable");
    }).finally(() => {
      if (capturing.get(thread.id) === work) capturing.delete(thread.id);
    });
    capturing.set(thread.id, work);
    return work;
  });

  async function evaluate(thread: Thread, event: EventName, details: Details, dry: boolean, signal: AbortSignal) {
    const threadId = thread.id;
    const messages: string[] = [];
    let owned = isOwnChild(bb.pluginId, thread.originPluginId);
    if (event === "thread.idle") await capturing.get(threadId);
    signal.throwIfAborted();
    if (!owned) owned = isOwnChild(bb.pluginId, thread.originPluginId, await bb.sdk.threads.getPluginMetadata({ threadId, signal }));
    if (owned && !dry) return messages;
    const config = await settings.get();
    const loaded = await loadRules(bb, config.globalRulesPath, signal, thread.projectId, thread.environmentId);
    for (const error of loaded.errors) { messages.push(error); bb.log.warn(error); }
    if (!loaded.rules.length) return messages;
    const args = { threadId, signal };
    const [options, output] = await Promise.all([
      bb.sdk.threads.defaultExecutionOptions(args).catch(() => null),
      details.output ?? bb.sdk.threads.output(args).then(r => r.output ?? "").catch(() => ""),
    ]);
    const subject = { projectId: thread.projectId, projectName: loaded.project?.name ?? "",
      title: thread.title ?? thread.titleFallback ?? "", provider: thread.providerId,
      model: options?.model ?? "", parentThreadId: thread.parentThreadId, ownChild: owned, event };
    const diffs = new Map<string, Diff>();
    let turn = details.turnId;
    let request: Promise<string | undefined> | undefined;
    let error = details.error;
    if ((dry || details.failedRequest) && event === "thread.failed") {
      const [row] = await bb.sdk.threads.events.list({ ...args, order: "desc", limit: "1", types: ["system/error", "client/turn/rejected"] }).catch(() => []);
      if (row?.type === "system/error" || (row?.type === "client/turn/rejected" && (!details.failedRequest || row.data.requestId === details.failedRequest))) error = row.data.message;
    }
    for (const rule of loaded.rules) {
      signal.throwIfAborted();
      try {
        const base = rule.when.base ?? "";
        let diff = diffs.get(base);
        if (!diff) {
          diff = await readDiff(bb, thread.environmentId, signal, rule.when.base);
          diffs.set(base, diff);
        }
        const { files, reasons } = match(rule, subject, diff);
        // thread.failed carries the failure text. Only turn.failed carries the
        // request identity needed for live delivery when the diff is empty.
        if (!dry && event === "thread.failed") {
          if (diff.files.length && details.failedRequest) continue;
          if (!diff.files.length && !details.failedRequest) continue;
        }
        if (!subject.model && rule.run?.skipIfSameModel) {
          const note = rule.name + ": parent model unknown; treating it as different for skipIfSameModel";
          messages.push(note);
          if (!dry) bb.log.info(note);
        }
        if (event === "thread.idle" && rule.when.codeChanged && !diff.problem && thread.environmentId) {
          request ??= latestRequest(threadId, signal).catch(() => undefined);
          const identity = unboundStarts.get(threadId) ?? await request;
          signal.throwIfAborted();
          const baseline = identity && history.baseline(threadId, thread.environmentId, identity, base);
          if (baseline === fingerprint(diff.files, "")) reasons.push("diff unchanged since turn-start snapshot");
          else if (dry) messages.push(rule.name + (baseline ? ": diff changed since turn-start snapshot" :
            ": no turn-start snapshot; using current diff"));
        }
        if (rule.run && !rule.webhook && !thread.environmentId) reasons.push("no environment to reuse");
        if (!reasons.length && !files.length && event === "thread.failed") {
          const id = details.failedRequest ?? await latestRequest(threadId, signal);
          if (id) turn = "request:" + id;
          else reasons.push("no failed request identity for dedupe");
        } else if (!reasons.length && !files.length && !turn) {
          const [row] = await bb.sdk.threads.events.list({ ...args, types: ["turn/started", "turn/completed"], order: "desc", limit: "1" });
          if (row?.scope.kind === "turn") turn = row.scope.turnId;
          else reasons.push("no turn identity for dedupe");
        }
        const key = [rule.name, threadId, fingerprint(diff.files, turn ?? "")];
        signal.throwIfAborted();
        if (!reasons.length && history.seen(key)) reasons.push("already fired for this fingerprint");
        if (reasons.length) {
          const message = rule.name + ": skipped — " + reasons.join(", ");
          messages.push(message);
          if (!dry && diff.problem && (rule.when.changed || rule.when.codeChanged)) bb.log.info(message);
          continue;
        }
        const vars = {
          "thread.id": threadId, "thread.title": subject.title, "thread.provider": subject.provider,
          "thread.model": subject.model, "project.id": thread.projectId, "project.name": subject.projectName,
          event, "rule.name": rule.name, changedCount: String(files.length), baseRef: diff.base,
          changedFiles: files.map(f => f.path + " (+" + f.additions + " -" + f.deletions + ")").join("\n"),
          diffStat: diff.stat, outputTail: output.slice(-4000), error: error ?? "",
        };
        let prompt = "";
        let spawnProblem = "";
        let sectionId = thread.sectionId;
        if (rule.run) {
          if (!thread.environmentId) spawnProblem = "no environment to reuse";
          else {
            if (rule.run.section) {
              const target = rule.run.section;
              const sections = await bb.sdk.threadSections.list({ signal }).catch(() => []);
              const byId = sections.find(s => s.id === target);
              const byName = sections.filter(s => s.name === target);
              const section = byId ?? (byName.length === 1 ? byName[0] : undefined);
              if (section) sectionId = section.id;
              else spawnProblem = "cannot resolve sidebar section " + target;
            }
            try {
              let template = rule.run.prompt;
              if (template === undefined) {
                const paths = pathApi(rule.source);
                const path = paths.resolve(paths.dirname(rule.source), rule.run.promptFile!);
                template = await readText(bb, loaded.hosts.get(rule)!, path, signal);
              }
              prompt = renderPrompt(template, vars);
            } catch { spawnProblem = "cannot read prompt file " + rule.run.promptFile; }
          }
        }
        if (spawnProblem) {
          messages.push(rule.name + ": child skipped — " + spawnProblem);
          if (!dry && !signal.aborted) bb.log.warn(messages[messages.length - 1]);
          if (!rule.webhook) continue;
        }
        messages.push(rule.name + ": matched — " + describeMatch(rule, subject, files) + (dry && prompt ? "\n" + prompt : ""));
        signal.throwIfAborted();
        if (dry || !history.claim(key, Boolean(rule.run), Boolean(rule.webhook))) continue;
        if (spawnProblem) history.spawned(key, null);
        else if (rule.run && thread.environmentId) {
          const run = rule.run;
          try {
            const child = await bb.sdk.threads.spawn({ projectId: thread.projectId, parentThreadId: threadId,
              prompt, title: render(run.title ?? "{{rule.name}}: {{thread.title}}", vars),
              environment: { type: "reuse", environmentId: thread.environmentId },
              providerId: run.provider, model: run.model, reasoningLevel: run.reasoning, permissionMode: run.permissionMode,
              visibility: "visible", sectionId, parentNotifications: "off", pluginMetadata: { threadTriggers: true, rule: rule.name } });
            if (signal.aborted) return messages;
            history.spawned(key, child.id);
          } catch {
            if (signal.aborted) return messages;
            history.spawned(key, null);
            bb.log.warn(rule.name + ": child spawn failed");
          }
        }
        if (rule.webhook && !signal.aborted) {
          let status: string;
          try {
            const headers: Record<string, string> = { "Content-Type": "application/json" };
            if (rule.webhook.secretSetting) {
              if (!config.webhookSecret) throw new Error();
              headers.Authorization = "Bearer " + config.webhookSecret;
            }
            const response = await fetch(rule.webhook.url, { method: "POST", headers, redirect: "manual",
              signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]), body: JSON.stringify(vars) });
            status = String(response.status);
            await response.body?.cancel();
          } catch { status = "failed"; }
          if (signal.aborted) return messages;
          history.delivered(key, status);
          if (!/^2\d\d$/.test(status)) bb.log.warn(rule.name + ": webhook " + status);
        }
      } catch {
        const message = rule.name + ": evaluation failed (check prompt file and SDK access)";
        messages.push(message);
        if (!signal.aborted) bb.log.warn(message);
      }
    }
    return messages;
  }
  async function handle(thread: Thread, event: EventName, details: Details) {
    if (signal.aborted) return;
    try { await evaluate(thread, event, details, false, signal); }
    catch { if (!signal.aborted) bb.log.warn(thread.id + " " + event + ": cannot evaluate thread"); }
  }
  bb.events.on("thread.idle", p => handle(p.thread, "thread.idle", { output: p.lastAssistantText }));
  bb.events.on("thread.failed", p => handle(p.thread, "thread.failed", { error: p.error }));
  bb.events.on("turn.failed", async p => {
    if (signal.aborted) return;
    try {
      const thread = await bb.sdk.threads.get({ threadId: p.threadId, signal });
      await handle(thread, "thread.failed", { failedRequest: p.requestId });
    } catch { if (!signal.aborted) bb.log.warn(p.threadId + ": cannot inspect failed request"); }
  });
  bb.events.on("interaction.pending", p => handle(p.thread, "interaction.pending", { turnId: p.interaction.turnId ?? undefined }));

  bb.cli.register({ name: "thread-triggers", summary: "Inspect rules, preview triggers and view delivery history",
    commands: Object.entries(usage).map(([name, args]) => ({ name, summary: args, usage: "bb thread-triggers " + args })),
    async run(argv, ctx) {
      const [command, ...rest] = argv;
      const cliSignal = ctx.signal ? AbortSignal.any([signal, ctx.signal]) : signal;
      const ok = (stdout: string) => ({ exitCode: 0, stdout });
      try {
        if (!Object.hasOwn(usage, command)) return { exitCode: command && command !== "--help" ? 1 : 0, stdout: Object.values(usage).join("\n") };
        const json = { type: "boolean" } as const, string = { type: "string" } as const;
        const options: ParseArgsOptionsConfig = command === "history" ? { json, limit: string } : command === "check" ? { event: string } :
          command === "rules" ? { project: string, json } : { project: string };
        options.help = { type: "boolean" };
        const { values, positionals } = parseArgs({ args: rest, options, allowPositionals: true });
        if (values.help) return ok(usage[command as keyof typeof usage]);
        if (positionals.length !== (command === "check" ? 1 : 0)) throw new Error();
        if (command === "check") {
          const event = eventSchema.parse(values.event ?? "thread.idle");
          const thread = await bb.sdk.threads.get({ threadId: positionals[0], signal: cliSignal });
          return ok((await evaluate(thread, event, {}, true, cliSignal)).join("\n\n") || "No effective rules");
        }
        if (command === "history") {
          const limit = Number(values.limit ?? 30);
          if (!Number.isSafeInteger(limit) || limit < 1) throw new Error();
          const rows = history.recent(limit);
          return ok(values.json ? JSON.stringify(rows) : rows.map(r => Object.values(r as object).map(v => v ?? "-").join("\t")).join("\n") || "No history");
        }
        const config = await settings.get();
        const result = await loadRules(bb, config.globalRulesPath, cliSignal, typeof values.project === "string" ? values.project : ctx.projectId);
        const list = result.rules.map(r => ({ name: r.name, source: r.source, enabled: r.enabled, on: r.on }));
        const stdout = command === "validate" ? result.rules.length + " valid rules" : values.json ? JSON.stringify(list) :
          list.map(r => r.name + "\t" + r.source + (r.enabled ? "" : " (disabled)")).join("\n") || "No effective rules";
        return { exitCode: result.errors.length ? 1 : 0, stdout, stderr: result.errors.join("\n") };
      } catch { return { exitCode: 1, stderr: "Check arguments and SDK access. Usage: " + usage[command as keyof typeof usage] }; }
    },
  });
}
