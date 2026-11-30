import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Diff, FileChange } from "./match.ts";
import type { Rule } from "./rules.ts";
type PathMap = Record<string, Pick<FileChange, "revision" | "changeKind">>;
export interface Baseline { capturedAt: number; ref: string; paths: PathMap | null }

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

export function baselineBases(rules: Rule[], projectId: string, projectName: string) {
  const applicable = rules.filter(r => r.enabled && (!r.when.projects ||
    r.when.projects.includes(projectId) || r.when.projects.includes(projectName)));
  if (!applicable.some(r => r.when.changed || r.when.codeChanged)) return [];
  return [...new Set(applicable.filter(r => r.on.includes("thread.idle") || r.on.includes("interaction.pending")).map(r => r.when.base ?? ""))];
}

export function captureMap(diff: Diff, capturedAt: number): Baseline {
  const paths = diff.problem ? null : Object.fromEntries(diff.files.map(f =>
    [normalized(f.path), { revision: f.revision, changeKind: f.changeKind }]));
  return { paths, ref: diff.base, capturedAt };
}

interface Start { turnId: string; createdAt: number; seq: number }

export async function turnStart(bb: BbPluginApi, threadId: string, endAt: number, signal: AbortSignal, pendingTurn?: string) {
  // Insertion order is completion order, newest first. An unmatched newer
  // completion must not silently borrow an older top-level turn's start.
  const completed = new Map<string, Start | undefined>();
  let beforeSeq: string | undefined;
  while (!signal.aborted) {
    const rows = await bb.sdk.threads.events.list({ threadId, signal, beforeSeq, order: "desc", limit: "50",
      types: pendingTurn ? ["turn/started"] : ["turn/completed", "turn/started"] });
    for (const row of rows) {
      if (row.scope.kind !== "turn" || !Number.isFinite(row.createdAt) || row.createdAt > endAt) continue;
      const turnId = row.scope.turnId;
      if (row.type === "turn/completed") {
        if (!pendingTurn && !completed.has(turnId)) completed.set(turnId, undefined);
      } else if (row.type === "turn/started") {
        const start = { turnId, createdAt: row.createdAt, seq: row.seq };
        if (pendingTurn === turnId) return row.data.parentToolCallId ? undefined : start;
        if (!completed.has(turnId)) continue;
        if (row.data.parentToolCallId) completed.delete(turnId);
        else completed.set(turnId, start);
        const newest = completed.values().next().value;
        if (newest) return newest;
      }
    }
    if (rows.length < 50) break;
    beforeSeq = String(rows[rows.length - 1].seq);
  }
}
