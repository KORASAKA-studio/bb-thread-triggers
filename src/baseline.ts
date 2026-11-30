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
  return [...new Set(applicable.filter(r => r.on.includes("thread.idle")).map(r => r.when.base ?? ""))];
}

export function captureMap(diff: Diff, capturedAt: number): Baseline {
  const paths = diff.problem ? null : Object.fromEntries(diff.files.map(f =>
    [normalized(f.path), { revision: f.revision, changeKind: f.changeKind }]));
  return { paths, ref: diff.base, capturedAt };
}

export async function turnStart(bb: BbPluginApi, threadId: string, endAt: number, signal: AbortSignal) {
  let beforeSeq: string | undefined;
  while (!signal.aborted) {
    const rows = await bb.sdk.threads.events.list({ threadId, signal, beforeSeq, order: "desc", limit: "50",
      types: ["turn/started", "client/turn/requested"] });
    for (const row of rows) {
      if (!Number.isFinite(row.createdAt) || row.createdAt > endAt) continue;
      if (row.type === "turn/started" && !row.data.parentToolCallId) return row;
      if (row.type === "client/turn/requested" && row.data.target.kind !== "steer" &&
          !(row.data.target.kind === "auto" && row.data.target.expectedTurnId)) return row;
    }
    if (rows.length < 50) break;
    beforeSeq = String(rows[rows.length - 1].seq);
  }
}
