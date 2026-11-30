import type { BbPluginApi } from "@get-bb/plugin-sdk";

export function createHistory(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [`CREATE TABLE triggers (
    time TEXT NOT NULL, rule TEXT NOT NULL, parent TEXT NOT NULL, fingerprint TEXT NOT NULL,
    child TEXT, spawnStatus TEXT, webhookStatus TEXT, PRIMARY KEY(rule,parent,fingerprint)
  )`, `CREATE TABLE turn_snapshots (
    thread TEXT NOT NULL, environment TEXT NOT NULL, request TEXT NOT NULL, base TEXT NOT NULL,
    fingerprint TEXT NOT NULL, PRIMARY KEY(thread,environment,request,base)
  ) WITHOUT ROWID`]);
  const snapshot = db.prepare("INSERT OR IGNORE INTO turn_snapshots VALUES(?,?,?,?,?)");
  const lookup = db.prepare("SELECT fingerprint FROM turn_snapshots WHERE thread=? AND environment=? AND request=? AND base=?");
  const claim = db.prepare("INSERT OR IGNORE INTO triggers VALUES(?,?,?,?,NULL,?,?)");
  const key = " WHERE rule=? AND parent=? AND fingerprint=?";
  const seen = db.prepare("SELECT 1 FROM triggers" + key);
  const spawn = db.prepare("UPDATE triggers SET child=?, spawnStatus=?" + key);
  const webhook = db.prepare("UPDATE triggers SET webhookStatus=?" + key);
  const recent = db.prepare("SELECT time, rule, parent, child, spawnStatus, webhookStatus FROM triggers ORDER BY rowid DESC LIMIT ?");
  return {
    snapshot: (thread: string, env: string, request: string, base: string, hash: string) =>
      snapshot.run(thread, env, request, base, hash),
    baseline: (thread: string, env: string, request: string, base: string) =>
      (lookup.get(thread, env, request, base) as { fingerprint: string } | undefined)?.fingerprint,
    claim: (id: string[], run: boolean, hook: boolean) => Boolean(claim.run(new Date().toISOString(), ...id, run ? "pending" : null, hook ? "pending" : null).changes),
    seen: (id: string[]) => Boolean(seen.get(...id)),
    spawned: (id: string[], child: string | null) => spawn.run(child, child ? "created" : "failed", ...id),
    delivered: (id: string[], status: string) => webhook.run(status, ...id),
    recent: (limit: number) => recent.all(limit),
  };
}
