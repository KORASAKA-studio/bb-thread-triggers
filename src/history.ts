import type { Baseline } from "./baseline.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export function createHistory(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [`CREATE TABLE triggers (
    time TEXT NOT NULL, rule TEXT NOT NULL, parent TEXT NOT NULL, fingerprint TEXT NOT NULL,
    child TEXT, spawnStatus TEXT, webhookStatus TEXT, PRIMARY KEY(rule,parent,fingerprint)
  )`, `CREATE TABLE turn_snapshots (
    thread TEXT NOT NULL, environment TEXT NOT NULL, request TEXT NOT NULL, base TEXT NOT NULL,
    fingerprint TEXT NOT NULL, PRIMARY KEY(thread,environment,request,base)
  ) WITHOUT ROWID`, `CREATE TABLE dispatch_baselines (
    thread TEXT PRIMARY KEY, environment TEXT, generation TEXT NOT NULL, request TEXT, maps TEXT
  ) WITHOUT ROWID`]);
  const begin = db.prepare("INSERT OR REPLACE INTO dispatch_baselines VALUES(?,?,?,?,NULL)");
  const save = db.prepare("UPDATE dispatch_baselines SET maps=? WHERE thread=? AND generation=?");
  const lookup = db.prepare("SELECT maps FROM dispatch_baselines WHERE thread=? AND environment=?");
  const claim = db.prepare("INSERT OR IGNORE INTO triggers VALUES(?,?,?,?,NULL,?,?)");
  const key = " WHERE rule=? AND parent=? AND fingerprint=?";
  const seen = db.prepare("SELECT 1 FROM triggers" + key);
  const spawn = db.prepare("UPDATE triggers SET child=?, spawnStatus=?" + key);
  const webhook = db.prepare("UPDATE triggers SET webhookStatus=?" + key);
  const recent = db.prepare("SELECT time, rule, parent, child, spawnStatus, webhookStatus FROM triggers ORDER BY rowid DESC LIMIT ?");
  return {
    beginDispatch: (thread: string, env: string | null, generation: string, request: string | null) =>
      begin.run(thread, env, generation, request),
    saveBaseline: (thread: string, generation: string, maps: Baseline[]) =>
      save.run(JSON.stringify(maps), thread, generation),
    baselines: (thread: string, env: string | null): Baseline[] => {
      const row = lookup.get(thread, env) as { maps: string | null } | undefined;
      return row?.maps ? JSON.parse(row.maps) : [];
    },
    claim: (id: string[], run: boolean, hook: boolean) => Boolean(claim.run(new Date().toISOString(), ...id, run ? "pending" : null, hook ? "pending" : null).changes),
    seen: (id: string[]) => Boolean(seen.get(...id)),
    spawned: (id: string[], child: string | null) => spawn.run(child, child ? "created" : "failed", ...id),
    delivered: (id: string[], status: string) => webhook.run(status, ...id),
    recent: (limit: number) => recent.all(limit),
  };
}
