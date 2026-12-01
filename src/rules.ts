import { parseDocument } from "yaml";
import { z } from "zod";
import picomatch from "picomatch";

export const eventSchema = z.enum(["thread.idle", "thread.failed", "interaction.pending"]);
export type EventName = z.infer<typeof eventSchema>;
const text = z.string().min(1);
const list = z.array(text).min(1);
const glob = z.string().transform((pattern, ctx) => {
  const negative = pattern.startsWith("!");
  const body = negative ? pattern.slice(1) : pattern;
  try {
    if (!body.trim()) throw new Error();
    const matches = picomatch(body, { dot: true, nonegate: true, windows: false, strictBrackets: true, debug: true });
    return { pattern, negative, matches };
  } catch {
    ctx.addIssue({ code: "custom", message: "Invalid changed glob " + JSON.stringify(pattern) });
    return z.NEVER;
  }
});
const when = z.strictObject({
  projects: list.optional(), threads: list.optional(), providers: list.optional(), changed: z.array(glob).min(1).optional(),
  codeChanged: z.boolean().optional(), base: text.optional(),
  title: text.refine(value => {
    try { new RegExp(value); return true; } catch { return false; }
  }, "Invalid title regex").optional(),
});
const run = z.strictObject({
  title: text.optional(), prompt: text.optional(), promptFile: text.optional(),
  provider: text, model: text, reasoning: text.optional(), section: text.optional(),
  permissionMode: z.enum(["auto", "full", "accept-edits"]).optional(),
  skipIfSameModel: z.boolean().default(false),
}).refine(v => Boolean(v.prompt) !== Boolean(v.promptFile), "Specify exactly one of prompt and promptFile");
const webhook = z.strictObject({
  url: z.url({ protocol: /^https?$/ }), secretSetting: z.literal("webhookSecret").optional(),
}).refine(value => {
  if (!value.secretSetting || !URL.canParse(value.url)) return true;
  const url = new URL(value.url);
  return url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}, { path: ["url"], message: "secretSetting requires HTTPS except on localhost, 127.0.0.1 or ::1" });
const schema = z.strictObject({
  name: text, enabled: z.boolean().default(true), topLevelOnly: z.boolean().default(true),
  on: z.union([eventSchema.transform(v => [v]), z.array(eventSchema).min(1)]),
  match: z.union([text.transform(v => [v]), list]).optional(),
  when: when.default({}), run: run.optional(), webhook: webhook.optional(),
}).refine(v => v.run || v.webhook, "Specify run, webhook, or both");

export type Rule = z.infer<typeof schema> & { source: string };
export interface RuleSet { rules: Rule[]; errors: string[] }

export function parseRules(content: string, source: string, detail: "safe" | "detailed" = "detailed"): RuleSet {
  const rules: Rule[] = [], errors: string[] = [];
  let raw: unknown;
  try {
    if (source.endsWith(".json")) raw = JSON.parse(content);
    else {
      const doc = parseDocument(content, { prettyErrors: false });
      if (doc.errors.length) {
        const issue = doc.errors[0];
        throw new Error(issue.code + " at offset " + issue.pos[0]);
      }
      raw = doc.toJS({ maxAliasCount: 100 });
    }
  } catch (err) {
    // JSON parser messages can quote sensitive document text.
    const reason = source.endsWith(".json") ? "invalid JSON" :
      err instanceof Error && /^[A-Z_]+ at offset \d+$/.test(err.message) ? err.message : "invalid YAML";
    return { rules, errors: [source + ": " + reason] };
  }
  const file = z.strictObject({ version: z.literal(1), rules: z.array(z.unknown()) }).safeParse(raw);
  if (!file.success) return { rules, errors: [source + ": expected version 1 and a rules array"] };
  const names = new Set<string>();
  for (const [index, entry] of file.data.rules.entries()) {
    const result = schema.safeParse(entry);
    const label = source + " rule " + (index + 1) +
      (detail === "detailed" && entry && typeof entry === "object" && "name" in entry && typeof entry.name === "string" ? " (" + entry.name + ")" : "");
    if (!result.success) {
      for (const issue of result.error.issues) {
        const field = issue.path.join(".") || "rule";
        let reason = issue.message;
        if (detail === "safe") {
          if (issue.code === "unrecognized_keys") reason = "Unknown field";
          else if (field.startsWith("when.changed.")) reason = "Invalid changed-file pattern";
          else if (field === "when.title") reason = "Invalid title expression";
          else reason = "Invalid field value or combination";
        }
        errors.push(label + " " + field + ": " + reason);
      }
      continue;
    }
    if (names.has(result.data.name)) { errors.push(label + ": duplicate name"); continue; }
    names.add(result.data.name);
    rules.push({ ...result.data, source });
  }
  return { rules, errors };
}

export function mergeRules(...sets: RuleSet[]): RuleSet {
  const effective = new Map<string, Rule>();
  for (const set of sets) for (const rule of set.rules) effective.set(rule.name, rule);
  return { rules: [...effective.values()], errors: sets.flatMap(set => set.errors) };
}
