// Trusted single-host controller store. SQLite provides cross-process locking.
// Requires Node >=22.13 with node:sqlite. Place DB on a dedicated persistent
// local filesystem, never inside a worker or on a shared network filesystem.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync, lstatSync, openSync, closeSync, constants } from "node:fs";
import { planRun } from "./lifecycle.mjs";
import { dirname, isAbsolute } from "node:path";

const transitions = {
  reserved: ["starting"],
  starting: ["running", "stopping"],
  running: ["stopping"],
  stopping: ["stopped"],
  stopped: []
};
export function openRunStore(path) {
  if (typeof path !== "string" || !isAbsolute(path)) throw Error("absolute store path required");
  mkdirSync(dirname(path), {recursive:true, mode:0o700});
  const parent = lstatSync(dirname(path));
  if (!parent.isDirectory() || (parent.mode & 0o077) !== 0) throw Error("private store directory required");
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  closeSync(fd);
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1 || (file.mode & 0o077) !== 0) throw Error("private regular store file required");
  const db = new DatabaseSync(path);
  chmodSync(path,0o600);
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS runs (
      name TEXT PRIMARY KEY, ticket_id INTEGER NOT NULL, revision INTEGER NOT NULL,
      claim_id INTEGER NOT NULL UNIQUE, repo TEXT NOT NULL, commit_sha TEXT NOT NULL,
      expires_at INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('reserved','starting','running','stopping','stopped')),
      updated_at INTEGER NOT NULL, UNIQUE(ticket_id,revision)
    ) STRICT;`);
  const get = name => db.prepare("SELECT * FROM runs WHERE name=?").get(name);
  const transaction = fn => {
    db.exec("BEGIN IMMEDIATE");
    try { const r=fn(); db.exec("COMMIT"); return r; }
    catch(e) { db.exec("ROLLBACK"); throw e; }
  };
  return {
    reserve(plan,claim,now=Date.now()) {
      if (!plan || !/^sesh-[0-9a-f]{64}$/.test(plan.name) ||
          !claim || !Number.isSafeInteger(claim.id) || claim.id<1 ||
          !Number.isSafeInteger(claim.ready_revision) || claim.ready_revision<1 ||
          !Number.isSafeInteger(claim.claim_id) || claim.claim_id<1 ||
          !/^montymi\/[a-zA-Z0-9_.-]+$/.test(plan.repo?.name??"") ||
          !/^[0-9a-f]{40}$/.test(plan.repo?.commit??"") ||
          !Number.isSafeInteger(plan.expiresAt) || !Number.isSafeInteger(now) ||
          plan.expiresAt-now<40_000) throw Error("invalid reservation");
      const canonical = planRun(claim,plan.repo,now);
      if (canonical.name !== plan.name || canonical.expiresAt !== plan.expiresAt) throw Error("reservation binding mismatch");
      return transaction(()=>{
        db.prepare("INSERT INTO runs VALUES(?,?,?,?,?,?,?,'reserved',?)")
          .run(plan.name,claim.id,claim.ready_revision,claim.claim_id,plan.repo.name,plan.repo.commit,plan.expiresAt,now);
        return get(plan.name);
      });
    },
    mark(next,name,expected,now=Date.now()) {
      if (!Number.isSafeInteger(now)) throw Error("invalid transition time");
      return transaction(()=>{
        const row=get(name), allowed=Array.isArray(expected)?expected:[expected];
        if(!row || now < row.updated_at || !allowed.includes(row.state) || !transitions[row.state]?.includes(next))
          throw Error("run transition conflict");
        if((next==="starting"||next==="running") && row.expires_at-now<30_000)
          throw Error("run lease expired");
        const result=db.prepare("UPDATE runs SET state=?,updated_at=? WHERE name=? AND state=?")
          .run(next,now,name,row.state);
        if(result.changes!==1) throw Error("run transition conflict");
        return get(name);
      });
    },
    get,
    unresolved() {return db.prepare("SELECT * FROM runs WHERE state!='stopped' ORDER BY updated_at").all();},
    close(){db.close();}
  };
}
