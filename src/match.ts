import { createHash } from "node:crypto";
import type { Rule, EventName } from "./rules.ts";

export interface FileChange { path: string; additions: number; deletions: number; revision: string; changeKind: string }
export interface Diff { files: FileChange[]; stat: string; base: string; problem?: string }
export interface Subject {
  projectId: string; projectName: string; title: string; provider: string; model: string;
  parentThreadId: string | null; ownChild: boolean; event: EventName;
}
export function isOwnChild(pluginId: string, origin: string | null, metadata?: Record<string, unknown>) {
  return origin === pluginId || metadata?.threadTriggers === true;
}
export function filterFiles(files: FileChange[], patterns?: Rule["when"]["changed"]) {
  if (!patterns) return files;
  const include = patterns.filter(p => !p.negative);
  const exclude = patterns.filter(p => p.negative);
  return files.filter(file => {
    const path = file.path.replaceAll("\\", "/");
    return (!include.length || include.some(p => p.matches(path))) && !exclude.some(p => p.matches(path));
  });
}
export function match(rule: Rule, s: Subject, diff: Diff) {
  const w = rule.when, reasons: string[] = [];
  if (s.ownChild) reasons.push("own child thread");
  if (!rule.enabled) reasons.push("rule disabled");
  if (rule.topLevelOnly && s.parentThreadId) reasons.push("parentThreadId set with topLevelOnly");
  if (!rule.on.includes(s.event)) reasons.push("event " + s.event + " outside " + rule.on.join(", "));
  if (w.projects && !w.projects.some(p => p === s.projectId || p === s.projectName)) reasons.push("project outside projects filter");
  if (w.title && !new RegExp(w.title).test(s.title)) reasons.push("title fails regex " + w.title);
  if (w.providers && !w.providers.includes(s.provider)) reasons.push("provider " + s.provider + " outside providers filter");
  if (rule.run?.skipIfSameModel && rule.run.provider === s.provider && rule.run.model === s.model) reasons.push("same provider and model");
  const files = filterFiles(diff.files, w.changed);
  if (w.changed || w.codeChanged) {
    if (diff.problem) reasons.push(diff.problem);
    else if (!files.length) reasons.push(w.changed ? "no changed path matches " + w.changed.map(p => p.pattern).join(", ") : "codeChanged requires a non-empty diff");
  }
  return { files, reasons };
}

export function describeMatch(rule: Rule, s: Subject, files: FileChange[]) {
  const facts = ["event " + s.event];
  if (rule.topLevelOnly) facts.push("top-level thread");
  if (rule.when.projects) facts.push("project " + s.projectName + " (" + s.projectId + ")");
  if (rule.when.title) facts.push("title matches " + rule.when.title);
  if (rule.when.providers) facts.push("provider " + s.provider);
  if (rule.run?.skipIfSameModel && s.model) facts.push("reviewer differs from " + s.provider + "/" + s.model);
  if (rule.when.changed) facts.push("paths match " + rule.when.changed.map(p => p.pattern).join(", "));
  if (rule.when.changed || rule.when.codeChanged) facts.push(files.length + " matching changed files");
  return facts.join(", ");
}
export function fingerprint(files: FileChange[], turnId: string, includeKind = false) {
  const revisions = files.map(f => {
    const identity = [f.path.replaceAll("\\", "/"), f.revision];
    if (includeKind) identity.push(f.changeKind);
    return JSON.stringify(identity);
  }).sort();
  return createHash("sha256").update(JSON.stringify(revisions.length ? ["diff", revisions] : ["turn", turnId])).digest("hex");
}
