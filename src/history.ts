import type { BbPluginApi } from "@get-bb/plugin-sdk";

export function createHistory(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [`CREATE TABLE triggers (
    time TEXT NOT NULL, rule TEXT NOT NULL, parent TEXT NOT NULL, fingerprint TEXT NOT NULL,
    child TEXT, spawnStatus TEXT, webhookStatus TEXT, PRIMARY KEY(rule,parent,fingerprint)
  )`]);
  const claim = db.prepare("INSERT OR IGNORE INTO triggers VALUES(?,?,?,?,NULL,?,?)");
  const key = " WHERE rule=? AND parent=? AND fingerprint=?";
  const seen = db.prepare("SELECT 1 FROM triggers" + key);
  const spawn = db.prepare("UPDATE triggers SET child=?, spawnStatus=?" + key);
  const webhook = db.prepare("UPDATE triggers SET webhookStatus=?" + key);
  const recent = db.prepare("SELECT time, rule, parent, child, spawnStatus, webhookStatus FROM triggers ORDER BY rowid DESC LIMIT ?");
  return {
    claim: (id: string[], run: boolean, hook: boolean) => Boolean(claim.run(new Date().toISOString(), ...id, run ? "pending" : null, hook ? "pending" : null).changes),
    seen: (id: string[]) => Boolean(seen.get(...id)),
    spawned: (id: string[], child: string | null) => spawn.run(child, child ? "created" : "failed", ...id),
    delivered: (id: string[], status: string) => webhook.run(status, ...id),
    recent: (limit: number) => recent.all(limit),
  };
}
