import type { Baseline } from "./baseline.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";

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
  ) WITHOUT ROWID`, `CREATE TABLE lifecycle_baselines (
    thread TEXT NOT NULL, environment TEXT NOT NULL, base TEXT NOT NULL, origin TEXT NOT NULL,
    boundaryAt INTEGER NOT NULL, capturedAt INTEGER NOT NULL, ref TEXT NOT NULL, paths TEXT,
    PRIMARY KEY (thread, environment, base, origin)
  ) WITHOUT ROWID`, "ALTER TABLE triggers ADD COLUMN turnWork TEXT",
    "CREATE UNIQUE INDEX trigger_turn_work ON triggers(rule,parent,turnWork)",
    "CREATE TABLE pending_cycles (parent TEXT PRIMARY KEY, token TEXT NOT NULL, pendingAt INTEGER NOT NULL, idleAt INTEGER, turn TEXT) WITHOUT ROWID",
    "ALTER TABLE triggers ADD COLUMN pairWork TEXT",
    "ALTER TABLE triggers ADD COLUMN pairedFingerprint TEXT",
    "CREATE UNIQUE INDEX trigger_pair_work ON triggers(rule,parent,pairWork)",
    "CREATE INDEX trigger_paired_fingerprint ON triggers(rule,parent,pairedFingerprint)"]);
  const openPending = db.prepare(`INSERT INTO pending_cycles VALUES(?,?,?,NULL,?)
    ON CONFLICT(parent) DO UPDATE SET
      token=CASE WHEN idleAt IS NOT NULL OR turn<>excluded.turn THEN excluded.token ELSE token END,
      turn=CASE WHEN idleAt IS NOT NULL THEN excluded.turn ELSE coalesce(excluded.turn,turn) END,
      pendingAt=excluded.pendingAt,idleAt=NULL`);
  const cycle = db.prepare("SELECT token,turn,pendingAt FROM pending_cycles WHERE parent=? AND (idleAt IS NULL OR idleAt=?)");
  const closeCycle = db.prepare("UPDATE pending_cycles SET idleAt=? WHERE parent=? AND idleAt IS NULL");
  const expireOlderIdle = db.prepare("DELETE FROM pending_cycles WHERE parent=? AND idleAt<>?");
  const expireCycle = db.prepare("DELETE FROM pending_cycles WHERE parent=?");
  const save = db.prepare(`INSERT INTO lifecycle_baselines VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(thread,environment,base,origin) DO UPDATE SET boundaryAt=excluded.boundaryAt,
      capturedAt=excluded.capturedAt,ref=excluded.ref,paths=excluded.paths
    WHERE excluded.boundaryAt>=boundaryAt AND excluded.capturedAt>=capturedAt`);
  const recentOrigins = `SELECT origin FROM lifecycle_baselines WHERE thread=? AND environment=? AND base=?
    ORDER BY boundaryAt DESC, capturedAt DESC LIMIT 2`;
  const prune = db.prepare("DELETE FROM lifecycle_baselines WHERE thread=? AND environment=? AND base=? AND origin NOT IN (" + recentOrigins + ")");
  const lookup = db.prepare(`SELECT capturedAt,ref,paths FROM lifecycle_baselines
    WHERE thread=? AND environment=? AND base=? AND origin<>? AND boundaryAt<=?
    ORDER BY boundaryAt DESC, capturedAt DESC LIMIT 1`);
  const claim = db.prepare(`INSERT OR IGNORE INTO triggers
    (time,rule,parent,fingerprint,spawnStatus,webhookStatus,turnWork,pairWork) VALUES(?,?,?,?,?,?,?,?)`);
  const key = " WHERE rule=? AND parent=? AND fingerprint=?";
  const seen = db.prepare(`SELECT 1 FROM triggers WHERE rule=? AND parent=?
    AND (fingerprint=? OR turnWork=? OR pairWork=? OR pairedFingerprint=?)`);
  // Remember the other event's ordinary key for replays after the cycle expires.
  const rememberPair = db.prepare(`UPDATE triggers SET pairedFingerprint=?
    WHERE rule=? AND parent=? AND pairWork=? AND fingerprint<>? AND pairedFingerprint IS NULL`);
  function alreadyClaimed(id: string[], turnWork: string | null, pairWork: string | null, dry: boolean) {
    if (!seen.get(...id, turnWork, pairWork, id[2])) return false;
    if (!dry && pairWork) rememberPair.run(id[2], id[0], id[1], pairWork, id[2]);
    return true;
  }
  const spawn = db.prepare("UPDATE triggers SET child=?, spawnStatus=?" + key);
  const webhook = db.prepare("UPDATE triggers SET webhookStatus=?" + key);
  const recent = db.prepare("SELECT time, rule, parent, child, spawnStatus, webhookStatus FROM triggers ORDER BY rowid DESC LIMIT ?");
  return {
    pendingCycle(parent: string, event: "interaction.pending" | "thread.idle", endAt: number, turn: string | undefined, dry: boolean) {
      if (!dry) {
        if (event === "interaction.pending") openPending.run(parent, randomUUID(), endAt, turn ?? null);
        else {
          expireOlderIdle.run(parent, endAt);
          closeCycle.run(endAt, parent);
        }
      }
      return cycle.get(parent, event === "thread.idle" ? endAt : null) as
        { token: string; turn: string | null; pendingAt: number } | undefined;
    },
    expireCycle: (parent: string) => expireCycle.run(parent),
    saveBaseline(thread: string, env: string, base: string, origin: string, boundaryAt: number, snapshot: Baseline) {
      const key = [thread, env, base];
      save.run(...key, origin, boundaryAt, snapshot.capturedAt, snapshot.ref, snapshot.paths && JSON.stringify(snapshot.paths));
      prune.run(...key, ...key);
    },
    baseline(thread: string, env: string, base: string, origin: string, endAt: number): Baseline | undefined {
      const row = lookup.get(thread, env, base, origin, endAt) as
        { capturedAt: number; ref: string; paths: string | null } | undefined;
      if (row) return { ...row, paths: row.paths && JSON.parse(row.paths) };
    },
    claim(id: string[], run: boolean, hook: boolean, turnWork: string | null, pairWork: string | null) {
      if (alreadyClaimed(id, turnWork, pairWork, false)) return false;
      return Boolean(claim.run(new Date().toISOString(), ...id, run ? "pending" : null, hook ? "pending" : null, turnWork, pairWork).changes);
    },
    seen: alreadyClaimed,
    spawned: (id: string[], child: string | null) => spawn.run(child, child ? "created" : "failed", ...id),
    delivered: (id: string[], status: string) => webhook.run(status, ...id),
    recent: (limit: number) => recent.all(limit),
  };
}
