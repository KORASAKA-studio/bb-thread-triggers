import { baselineBases, captureMap, turnDelta, turnStart } from "./src/baseline.ts";
import type { BbPluginApi, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { eventSchema, type EventName } from "./src/rules.ts";
import { describeMatch, fingerprint, isOwnChild, match, type Diff } from "./src/match.ts";
import { render, renderPrompt } from "./src/template.ts";
import { loadRules, pathApi, readDiff, readText } from "./src/host.ts";
import { createHistory } from "./src/history.ts";

type Thread = PluginThreadEventPayloads["thread.idle"]["thread"];
type Details = { lastAssistant?: string | null; error?: string | null; turnId?: string; failedRequest?: string; observedAt?: number };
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
  bb.events.on("thread.active", ({ thread }) => {
    if (signal.aborted) return;
    try { history.expireCycle(thread.id); }
    catch { bb.log.warn(thread.id + ": cannot expire pending correlation"); }
  });
  bb.events.on("thread.created", async ({ thread }) => {
    const env = thread.environmentId;
    if (!env || signal.aborted || thread.originPluginId === bb.pluginId) return;
    try {
      const config = await settings.get();
      const loaded = await loadRules(bb, config.globalRulesPath, signal, thread.projectId, env);
      const bases = baselineBases(loaded.rules, thread.projectId, loaded.project?.name ?? "");
      await Promise.all(bases.map(async base => {
        const diff = await readDiff(bb, env, signal, base || undefined);
        if (!signal.aborted) history.saveBaseline(thread.id, env, base, "created", thread.createdAt, captureMap(diff, Date.now()));
      }));
    } catch { if (!signal.aborted) bb.log.warn(thread.id + ": creation baseline unavailable"); }
  });

  async function latestRequest(threadId: string, signal: AbortSignal) {
    const [row] = await bb.sdk.threads.events.list({ threadId, signal, types: ["client/turn/requested"], order: "desc", limit: "1" });
    return row?.type === "client/turn/requested" ? row.data.requestId : undefined;
  }

  async function evaluate(thread: Thread, event: EventName, details: Details, dry: boolean, signal: AbortSignal) {
    const threadId = thread.id;
    const messages: string[] = [];
    let owned = isOwnChild(bb.pluginId, thread.originPluginId);
    const endAt = details.observedAt ?? thread.updatedAt ?? Date.now();
    signal.throwIfAborted();
    // Both handlers retain the same token even if their async reads finish out of order.
    const cycle = !owned && event !== "thread.failed" ? history.pendingCycle(threadId, event, endAt, details.turnId, dry) : undefined;
    if (!owned) owned = isOwnChild(bb.pluginId, thread.originPluginId, await bb.sdk.threads.getPluginMetadata({ threadId, signal }));
    if (owned && !dry) return messages;
    const config = await settings.get();
    const loaded = await loadRules(bb, config.globalRulesPath, signal, thread.projectId, thread.environmentId);
    for (const error of loaded.errors) { messages.push(error); bb.log.warn(error); }
    if (!loaded.rules.length) return messages;
    const args = { threadId, signal };
    const [options, lastAssistant] = await Promise.all([
      bb.sdk.threads.defaultExecutionOptions(args).catch(() => null),
      details.lastAssistant ?? bb.sdk.threads.output(args).then(r => r.output ?? "").catch(() => ""),
    ]);
    const subject = { threadId, lastAssistant, projectId: thread.projectId, projectName: loaded.project?.name ?? "",
      title: thread.title ?? thread.titleFallback ?? "", provider: thread.providerId,
      model: options?.model ?? "", parentThreadId: thread.parentThreadId, ownChild: owned, event };
    const bases = baselineBases(loaded.rules, thread.projectId, subject.projectName);
    let pendingTurn = details.turnId;
    if (dry && event === "interaction.pending") {
      const pending = await bb.sdk.threads.interactions.list(args);
      pendingTurn = pending.sort((a, b) => b.createdAt - a.createdAt)[0]?.turnId ?? undefined;
    }
    const compareTurn = event === "thread.idle" || (event === "interaction.pending" && !!pendingTurn);
    const start = compareTurn && bases.length
      ? await turnStart(bb, threadId, endAt, signal, pendingTurn).catch(() => undefined) : undefined;
    const origin = event === "thread.failed" ? "failed:" + details.failedRequest : "idle:" + (start?.seq ?? endAt);
    const diffs = new Map<string, Diff>();
    const captureTimes = new Map<string, number>();
    let turn = start?.turnId ?? pendingTurn;
    const failedRequest = details.failedRequest ?? (dry && event === "thread.failed" ? await latestRequest(threadId, signal) : undefined);
    for (const rule of loaded.rules) {
      signal.throwIfAborted();
      try {
        const base = rule.when.base ?? "";
        let diff = diffs.get(base);
        if (!diff) {
          diff = await readDiff(bb, thread.environmentId, signal, rule.when.base);
          captureTimes.set(base, Date.now());
          diffs.set(base, diff);
        }
        let candidates = diff.files;
        let deltaTurn: string | undefined;
        if (event !== "thread.failed" && !diff.problem) {
          signal.throwIfAborted();
          const baseline = thread.environmentId && history.baseline(threadId, thread.environmentId, base, origin, endAt);
          let mode: string;
          if (start && baseline && baseline.paths && baseline.ref === diff.base && baseline.capturedAt < start.createdAt) {
            candidates = turnDelta(diff.files, baseline.paths);
            deltaTurn = start.turnId;
            mode = "pre-turn baseline; delta contains " + candidates.length + " changed paths";
          } else {
            const why = !start ? "turn start unavailable" :
              baseline && baseline.capturedAt >= start.createdAt ? "baseline captured too late" : "no usable baseline";
            mode = why + "; using full current diff";
          }
          if (dry) messages.push(rule.name + ": " + mode);
          else if (rule.enabled && rule.on.includes(event)) bb.log.info(rule.name + ": " + mode);
        }
        const { files, reasons } = match(rule, subject, { ...diff, files: candidates });
        if (!subject.model && rule.run?.skipIfSameModel) {
          const note = rule.name + ": parent model unknown; treating it as different for skipIfSameModel";
          messages.push(note);
          if (!dry) bb.log.info(note);
        }
        if (rule.run && !rule.webhook && !thread.environmentId) reasons.push("no environment to reuse");
        if (event === "thread.failed") {
          if (failedRequest) turn = "request:" + failedRequest;
          else reasons.push("no failed request identity for dedupe");
        } else if (!reasons.length && !diff.files.length && !turn) {
          const [row] = await bb.sdk.threads.events.list({ ...args, types: ["turn/started", "turn/completed"], order: "desc", limit: "1" });
          if (row?.scope.kind === "turn") turn = row.scope.turnId;
          else reasons.push("no turn identity for dedupe");
        }
        const id = deltaTurn ? fingerprint(candidates, deltaTurn, "delta") :
          fingerprint(event === "thread.failed" ? [] : diff.files, turn ?? "");
        const key = [rule.name, threadId, id];
        // A baseline may become available between pending and idle. Recognize
        // the same full tree within this turn even when the two modes differ.
        const scopeTurn = start?.turnId ?? pendingTurn;
        const turnWork = event !== "thread.failed" && scopeTurn ? fingerprint(diff.files, scopeTurn, "delta") : null;
        const pairWork = cycle && rule.on.includes("interaction.pending") && rule.on.includes("thread.idle") &&
          (!cycle.turn || !turn || cycle.turn === turn) && (!start || cycle.pendingAt >= start.createdAt)
          ? fingerprint(diff.files, cycle.token, "delta") : null;
        signal.throwIfAborted();
        if (!reasons.length && history.seen(key, turnWork, pairWork, dry)) reasons.push("already fired for this fingerprint");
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
          diffStat: diff.stat, outputTail: lastAssistant.slice(-4000), error: details.error ?? "",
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
        if (dry || !history.claim(key, Boolean(rule.run), Boolean(rule.webhook), turnWork, pairWork)) continue;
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
    if (!dry && !signal.aborted && thread.environmentId && (event === "thread.idle" || event === "thread.failed")) {
      for (const base of bases) {
        const diff = diffs.get(base);
        const capturedAt = captureTimes.get(base);
        if (diff && capturedAt !== undefined)
          history.saveBaseline(threadId, thread.environmentId, base, origin, endAt, captureMap(diff, capturedAt));
      }
    }
    return messages;
  }
  async function handle(thread: Thread, event: EventName, details: Details) {
    if (signal.aborted) return;
    try { await evaluate(thread, event, details, false, signal); }
    catch { if (!signal.aborted) bb.log.warn(thread.id + " " + event + ": cannot evaluate thread"); }
  }
  bb.events.on("thread.idle", p => handle(p.thread, "thread.idle", { lastAssistant: p.lastAssistantText }));
  bb.events.on("turn.failed", async p => {
    if (signal.aborted) return;
    try {
      const observedAt = Date.now();
      const thread = await bb.sdk.threads.get({ threadId: p.threadId, signal });
      let error = p.errorInfo ? [p.errorInfo.category, p.errorInfo.providerCode, p.errorInfo.httpStatusCode]
        .filter(value => value != null).join(" / ") : "";
      if (!p.turnId || !error) {
        let beforeSeq: string | undefined;
        while (!signal.aborted) {
          const rows = await bb.sdk.threads.events.list({ threadId: p.threadId, signal, beforeSeq,
            order: "desc", limit: "50", types: p.turnId ? ["system/error", "provider/error"] : ["client/turn/rejected"] }).catch(() => []);
          const row = rows.find(r => p.turnId ? r.scope.kind === "turn" && r.scope.turnId === p.turnId :
            r.type === "client/turn/rejected" && r.data.requestId === p.requestId);
          if (row?.type === "system/error" || row?.type === "provider/error" || row?.type === "client/turn/rejected") { error = row.data.message || error; break; }
          if (rows.length < 50) break;
          beforeSeq = String(rows[rows.length - 1].seq);
        }
      }
      await handle(thread, "thread.failed", { failedRequest: p.requestId, error, observedAt });
    } catch { if (!signal.aborted) bb.log.warn(p.threadId + ": cannot inspect failed request"); }
  });
  bb.events.on("interaction.pending", p => handle(p.thread, "interaction.pending",
    { turnId: p.interaction.turnId ?? undefined, observedAt: p.interaction.createdAt }));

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
        const result = await loadRules(bb, config.globalRulesPath, cliSignal, typeof values.project === "string" ? values.project : ctx.projectId, undefined, command === "validate" ? "detailed" : "safe");
        const list = result.rules.map(r => ({ name: r.name, source: r.source, enabled: r.enabled, on: r.on }));
        const stdout = command === "validate" ? result.rules.length + " valid rules" : values.json ? JSON.stringify(list) :
          list.map(r => r.name + "\t" + r.source + (r.enabled ? "" : " (disabled)")).join("\n") || "No effective rules";
        return { exitCode: result.errors.length ? 1 : 0, stdout, stderr: result.errors.join("\n") };
      } catch { return { exitCode: 1, stderr: "Check arguments and SDK access. Usage: " + usage[command as keyof typeof usage] }; }
    },
  });
}
