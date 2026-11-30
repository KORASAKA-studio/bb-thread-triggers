import { posix, win32 } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { mergeRules, parseRules, type Rule, type RuleSet } from "./rules.ts";
import type { Diff } from "./match.ts";

export function pathApi(path: string) {
  if (path.startsWith("//")) return win32;
  return /^(?:[A-Za-z]:|\\\\)/.test(path) ? win32 : posix;
}
export async function readText(bb: BbPluginApi, hostId: string, path: string, signal: AbortSignal) {
  const result = await bb.sdk.files.read({ hostId, path, signal });
  if (!("content" in result) || result.contentEncoding !== "utf8") throw new Error("expected a UTF-8 text file");
  return result.content;
}
export async function loadRules(bb: BbPluginApi, globalPath: string, signal: AbortSignal, projectId?: string, environmentId?: string | null, detail: "safe" | "detailed" = "safe") {
  const project = projectId ? await bb.sdk.projects.get({ projectId, signal }) : undefined;
  const env = environmentId ? await bb.sdk.environments.get({ environmentId, signal }) : undefined;
  const source = project?.sources.find(s => s.hostId === env?.hostId && env?.path &&
      pathApi(env.path).relative(env.path, s.path) === "")
    ?? project?.sources.find(s => s.hostId === env?.hostId && s.isDefault)
    ?? project?.sources.find(s => s.hostId === env?.hostId)
    ?? project?.sources.find(s => s.isDefault) ?? project?.sources[0];
  const globalHost = env?.hostId ?? source?.hostId ?? (await bb.sdk.system.config({ signal })).primaryHostId;
  const sets: RuleSet[] = [];
  const hosts = new Map<Rule, string>();
  async function load(hostId: string, paths: string[]) {
    const { existence } = await bb.sdk.hosts.pathsExist({ hostId, paths, signal });
    const path = paths.find(p => existence[p]);
    if (!path) return;
    try {
      const set = parseRules(await readText(bb, hostId, path, signal), path, detail);
      for (const rule of set.rules) hosts.set(rule, hostId);
      sets.push(set);
    }
    catch { sets.push({ rules: [], errors: [path + ": cannot read rules file"] }); }
  }
  try {
    if (!globalHost) throw new Error();
    let path = globalPath;
    if (/^~(?:[\\/]|$)/.test(path)) {
      const home = (await bb.sdk.hosts.directory({ hostId: globalHost, signal })).directory;
      path = pathApi(home).join(home, path.slice(2));
    }
    if (!pathApi(path).isAbsolute(path)) throw new Error();
    await load(globalHost, [path]);
  } catch { sets.push({ rules: [], errors: ["globalRulesPath: cannot resolve or read path on host"] }); }
  if (source) {
    const paths = ["yml", "yaml", "json"].map(ext => pathApi(source.path).join(source.path, ".bb", "thread-triggers." + ext));
    try { await load(source.hostId, paths); }
    catch { sets.push({ rules: [], errors: [paths[0] + ": cannot inspect project rules"] }); }
  }
  return { ...mergeRules(...sets), project, hosts };
}

const unavailable = z.object({ outcome: z.enum(["unavailable", "not_applicable"]) });
const status = z.union([unavailable, z.object({ outcome: z.literal("available"),
  workspace: z.object({ branch: z.object({ defaultBranch: z.string() }) }) })]);
const files = z.union([unavailable, z.object({ outcome: z.literal("available"),
  files: z.array(z.object({ path: z.string(), additions: z.number(), deletions: z.number(), revision: z.string(), changeKind: z.string() })),
  truncated: z.boolean(), shortstat: z.string(), mergeBaseRef: z.string().nullable() })]);
export async function readDiff(bb: BbPluginApi, environmentId: string | null, signal: AbortSignal, base?: string): Promise<Diff> {
  const missing = (reason: string): Diff => ({ files: [], stat: "", base: "", problem: reason });
  if (!environmentId) return missing("no environment");
  const args = { pluginId: "bb--git", signal };
  try {
    if (!base) {
      const result = await bb.sdk.plugins.callRpc({ ...args, method: "workspaceStatus", input: { environmentId }, outputSchema: status });
      if (result.outcome !== "available") return missing("git " + result.outcome);
      base = result.workspace.branch.defaultBranch;
    }
    signal.throwIfAborted();
    const result = await bb.sdk.plugins.callRpc({ ...args, method: "files", outputSchema: files,
      input: { environmentId, target: { type: "all", mergeBaseBranch: base }, ignoreWhitespace: false } });
    if (result.outcome !== "available") return missing("git " + result.outcome);
    if (result.truncated) return missing("git file list truncated");
    return { files: result.files, stat: result.shortstat, base: result.mergeBaseRef ?? base };
  } catch { return missing("git RPC unavailable"); }
}
