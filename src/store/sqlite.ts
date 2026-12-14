import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const schema = `
  CREATE TABLE sessions (
    binding_id TEXT PRIMARY KEY,
    identity TEXT NOT NULL,
    tree_id TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation > 0),
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
    completed INTEGER NOT NULL DEFAULT 0,
    data TEXT NOT NULL CHECK (json_valid(data)),
    updated_at INTEGER NOT NULL,
    UNIQUE (identity, generation),
    UNIQUE (binding_id, tree_id)
  ) STRICT;
  CREATE UNIQUE INDEX current_binding ON sessions(identity) WHERE active = 1;

  CREATE TABLE delegations (
    delegation_id TEXT PRIMARY KEY,
    binding_id TEXT NOT NULL,
    tree_id TEXT NOT NULL,
    caller TEXT NOT NULL,
    signature TEXT NOT NULL,
    status TEXT NOT NULL,
    writer INTEGER NOT NULL DEFAULT 0 CHECK (writer IN (0,1)),
    version INTEGER NOT NULL DEFAULT 1,
    data TEXT NOT NULL CHECK (json_valid(data)),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (delegation_id, binding_id),
    FOREIGN KEY (binding_id, tree_id) REFERENCES sessions(binding_id, tree_id)
  ) STRICT;
  CREATE UNIQUE INDEX tree_writer ON delegations(tree_id) WHERE writer = 1;
  CREATE INDEX by_caller ON delegations(caller, created_at);

  CREATE TABLE turns (
    stage_id TEXT PRIMARY KEY,
    delegation_id TEXT NOT NULL REFERENCES delegations,
    token_hash TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL,
    status TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    version INTEGER NOT NULL DEFAULT 1,
    data TEXT NOT NULL CHECK (json_valid(data)),
    UNIQUE (delegation_id, stage_id)
  ) STRICT;

  CREATE TABLE snapshots (
    snapshot_id TEXT PRIMARY KEY,
    delegation_id TEXT NOT NULL REFERENCES delegations,
    stage_id TEXT,
    operation_id TEXT NOT NULL,
    status TEXT NOT NULL,
    data TEXT NOT NULL CHECK (json_valid(data)),
    FOREIGN KEY (delegation_id, stage_id) REFERENCES turns(delegation_id, stage_id)
  ) STRICT;
  CREATE INDEX by_delegation ON snapshots(delegation_id);

  CREATE TABLE audit_logs (
    event_id INTEGER PRIMARY KEY,
    binding_id TEXT NOT NULL REFERENCES sessions,
    delegation_id TEXT,
    stage_id TEXT,
    operation_id TEXT,
    kind TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('intent','event','result')),
    signature TEXT,
    data TEXT NOT NULL CHECK (json_valid(data)),
    created_at INTEGER NOT NULL,
    CHECK (stage_id IS NULL OR delegation_id IS NOT NULL),
    CHECK (phase = 'event' OR (delegation_id IS NOT NULL AND operation_id IS NOT NULL)),
    FOREIGN KEY (delegation_id, binding_id) REFERENCES delegations(delegation_id, binding_id),
    FOREIGN KEY (delegation_id, stage_id) REFERENCES turns(delegation_id, stage_id)
  ) STRICT;
  CREATE UNIQUE INDEX operation_phase ON audit_logs(delegation_id, operation_id, phase)
    WHERE phase <> 'event';
  CREATE INDEX by_time ON audit_logs(delegation_id, created_at);
  CREATE INDEX by_phase ON audit_logs(phase, delegation_id, operation_id);
  PRAGMA user_version = 1;
`;

export function fault(code: string) {
  return Object.assign(new Error(code), { code });
}

export function health(db: DatabaseSync) {
  return {
    journal_mode: db.prepare('PRAGMA journal_mode').get()?.journal_mode,
    foreign_keys: db.prepare('PRAGMA foreign_keys').get()?.foreign_keys === 1,
    user_version: db.prepare('PRAGMA user_version').get()?.user_version,
    tables: db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
      .all().map(row => row.name),
  };
}

// No tables or ongoing transaction. The OS releases this exclusive lock on
// process exit. Keep it separate so WAL readers can still inspect the store.
// On 22.5, prepared statements can delay close, so only use exec on the lock.
function takeOwnership(dir: string) {
  const owner = new DatabaseSync(join(dir, 'owner.lock'));
  try {
    owner.exec(`PRAGMA locking_mode = EXCLUSIVE; PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL; BEGIN EXCLUSIVE; COMMIT;`);
    return owner;
  } catch (error) {
    owner.close();
    if ((error as { errcode?: number }).errcode === 5) throw fault('STORE_IN_USE');
    throw error;
  }
}

function verifyIntegrity(db: DatabaseSync) {
  if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').all().length) {
    throw fault('DAMAGED_STORE');
  }
}

function backupBeforeUpgrade(db: DatabaseSync, dir: string) {
  // Include committed WAL frames. Copying only the main file can lose receipts.
  const path = join(dir, `v0-${Date.now()}-${randomUUID()}.backup.sqlite`);
  db.prepare('VACUUM INTO ?').run(path);
  chmodSync(path, 0o600);
  const backup = new DatabaseSync(path);
  try {
    backup.exec('PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON');
    verifyIntegrity(backup);
  } finally {
    backup.close();
  }
}

function connect(dir: string) {
  const path = join(dir, 'gemux.sqlite');
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing?.size === 0) throw fault('DAMAGED_STORE');
  const db = new DatabaseSync(path);
  try {
    if (!existing) chmodSync(path, 0o600);
    db.exec('PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF');
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    if (version !== 0 && version !== 1) throw fault('UNSUPPORTED_STORE_VERSION');
    if (existing) verifyIntegrity(db);
    if (version === 1) {
      const tables = health(db).tables.join(',');
      const indexes = db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'index'
        AND name IN ('tree_writer', 'current_binding', 'operation_phase')`).all();
      if (tables !== 'audit_logs,delegations,sessions,snapshots,turns' || indexes.length !== 3) {
        throw fault('DAMAGED_STORE');
      }
    }
    if (existing && version === 0) {
      backupBeforeUpgrade(db, dir);
      // The only known predecessor is an initialized, empty SQLite file.
      if (db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').all().length) {
        throw fault('STORE_MIGRATION_FAILED');
      }
    }
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL');
    const info = health(db);
    if (!info.foreign_keys || info.journal_mode !== 'wal') throw fault('STORAGE_UNAVAILABLE');
    if (version === 0) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(schema);
        db.exec('COMMIT');
      } catch {
        db.exec('ROLLBACK');
        throw fault('STORE_MIGRATION_FAILED');
      }
    }
    db.prepare('UPDATE turns SET revoked_at = ?, version = version + 1 WHERE revoked_at IS NULL')
      .run(Date.now());
    return db;
  } catch (error) {
    db.close();
    const code = (error as { errcode?: number }).errcode;
    if (code === 11 || code === 26) throw fault('DAMAGED_STORE'); // SQLITE_CORRUPT / SQLITE_NOTADB
    throw error;
  }
}

export function openSqlite(stateDir: string) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const uid = process.getuid?.();
  const stat = lstatSync(stateDir);
  if (!stat.isDirectory() || (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077)))) {
    throw fault('UNSAFE_STATE_DIRECTORY');
  }
  const dir = realpathSync(stateDir);
  for (const base of ['gemux.sqlite', 'owner.lock']) {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const file = lstatSync(join(dir, base + suffix), { throwIfNoEntry: false });
      if (file && (!file.isFile() || file.nlink !== 1 || (uid !== undefined && file.uid !== uid))) {
        throw fault('UNSAFE_STATE_FILE');
      }
    }
  }
  const owner = takeOwnership(dir);
  try {
    const db = connect(dir);
    return {
      db, dir,
      close() {
        db.close();
        owner.close();
      },
    };
  } catch (error) {
    owner.close();
    throw error;
  }
}
