import { randomUUID } from "node:crypto";
import type { BbPluginApi, MessageDispatchHookContext } from "@get-bb/plugin-sdk";
import { loadRules, readDiff } from "./host.ts";
import type { createHistory } from "./history.ts";
import type { FileChange } from "./match.ts";

type PathMap = Record<string, Pick<FileChange, "revision" | "changeKind">>;
export interface Baseline { base: string; ref: string; paths: PathMap }

function normalized(path: string) { return path.replaceAll("\\", "/"); }

export function turnDelta(files: FileChange[], paths: PathMap): FileChange[] {
  const remaining = new Set(Object.keys(paths));
  const delta = files.filter(file => {
    const key = normalized(file.path);
    if (!remaining.delete(key)) return true;
    return paths[key].revision !== file.revision || paths[key].changeKind !== file.changeKind;
  });
  for (const path of remaining) {
    delta.push({ path, revision: paths[path].revision, changeKind: "left-diff", additions: 0, deletions: 0 });
  }
  return delta;
}

export function registerBaseline(bb: BbPluginApi, history: ReturnType<typeof createHistory>,
  globalPath: () => Promise<string>, lifetime: AbortSignal) {
  const cache = new Map<string, { expires: number; bases: string[] }>();

  async function capture(ctx: MessageDispatchHookContext, environmentId: string, signal: AbortSignal) {
    const { thread } = ctx;
    const cacheKey = JSON.stringify([thread.projectId, environmentId]);
    let entry = cache.get(cacheKey);
    if (!entry || entry.expires <= Date.now()) {
      const path = await globalPath();
      signal.throwIfAborted();
      const loaded = await loadRules(bb, path, signal, thread.projectId, environmentId);
      signal.throwIfAborted();
      const rules = loaded.rules.filter(r => r.enabled && (!r.when.projects ||
        r.when.projects.some(p => p === thread.projectId || p === loaded.project?.name)));
      const bases = rules.some(r => r.when.codeChanged || r.when.changed)
        ? [...new Set(rules.filter(r => r.on.includes("thread.idle")).map(r => r.when.base ?? ""))] : [];
      entry = { expires: Date.now() + 30_000, bases };
      if (!loaded.errors.length) {
        if (cache.size >= 128) cache.delete(cache.keys().next().value!);
        cache.set(cacheKey, entry);
      }
    }
    const result = await Promise.all(entry.bases.map(async base => {
      const diff = await readDiff(bb, environmentId, signal, base || undefined);
      signal.throwIfAborted();
      if (diff.problem) return;
      const paths = Object.fromEntries(diff.files.map(f => [normalized(f.path), { revision: f.revision, changeKind: f.changeKind }]));
      return { base, ref: diff.base, paths };
    }));
    return result.filter(b => b !== undefined);
  }

  bb.experimental_hooks.on("message.dispatch", async ctx => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const signal = AbortSignal.any([lifetime, controller.signal]);
    try {
      const { thread } = ctx;
      if (signal.aborted || thread.originPluginId === bb.pluginId) return { action: "proceed" };
      const env = ctx.environment?.id ?? thread.environmentId ??
        (ctx.environmentIntent?.kind === "environment" ? ctx.environmentIntent.environmentId : null);
      const generation = randomUUID();
      const request = "requestId" in ctx && typeof ctx.requestId === "string" ? ctx.requestId : null;
      // Invalidate synchronously. Timeout, missing environment and capture failure all leave NULL.
      const deadline = performance.now() + 2000;
      history.beginDispatch(thread.id, env, generation, request);
      if (env) {
        const stopped = new Promise<undefined>(resolve => {
          signal.addEventListener("abort", () => resolve(undefined), { once: true });
          timer = setTimeout(() => controller.abort(), Math.max(0, deadline - performance.now()));
        });
        const maps = await Promise.race([stopped, capture(ctx, env, signal)]);
        if (maps?.length && !signal.aborted && performance.now() < deadline)
          history.saveBaseline(thread.id, generation, maps);
      }
    } catch {
      if (!lifetime.aborted) bb.log.warn("Could not capture dispatch baseline");
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    return { action: "proceed" };
  });
}
