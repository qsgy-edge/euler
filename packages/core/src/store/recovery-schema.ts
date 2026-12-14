import { DatabaseSync } from 'node:sqlite';
import { check } from '../contracts.ts';

const receiptGuard = `CREATE TRIGGER immutable_recovery_receipt BEFORE UPDATE OF receipt,digest,operation_id ON store_recovery_events
BEGIN SELECT RAISE(ABORT,'append-only'); END;`;
const readTables = `
CREATE TABLE store_recovery_sessions (
  operation_id TEXT NOT NULL REFERENCES store_recovery_events(operation_id), session_id TEXT NOT NULL,
  project_id TEXT, prefix_bytes INTEGER CHECK(prefix_bytes>0), prefix_key TEXT, digest TEXT NOT NULL,
  CHECK((prefix_bytes IS NULL)=(prefix_key IS NULL)), CHECK(length(prefix_key)=64),
  PRIMARY KEY(operation_id,session_id)
) STRICT;
CREATE TABLE store_recovery_reads (
  operation_id TEXT NOT NULL, session_id TEXT NOT NULL, read_key TEXT NOT NULL CHECK(length(read_key)=64),
  access TEXT NOT NULL CHECK(access IN ('local','restricted')), digest TEXT NOT NULL,
  PRIMARY KEY(operation_id,session_id,read_key),
  FOREIGN KEY(operation_id,session_id) REFERENCES store_recovery_sessions(operation_id,session_id)
) STRICT;
ALTER TABLE sessions ADD COLUMN registered_after_recovery TEXT REFERENCES store_recovery_events(operation_id);
` + ['store_recovery_sessions','store_recovery_reads'].map(table => `
CREATE TRIGGER owned_${table}_insert BEFORE INSERT ON ${table}
WHEN euler_store_writer()!=1 BEGIN SELECT RAISE(ABORT,'store-owned-identity'); END;
CREATE TRIGGER immutable_${table}_update BEFORE UPDATE ON ${table}
WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER immutable_${table}_delete BEFORE DELETE ON ${table}
WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT,'append-only'); END;
`).join('');
// Independently address the first recovery fence for an owner. A missing/changed
// marker must not look like a fresh owner, including after its plan is purged.
const ownerSeals = `CREATE TABLE store_recovery_owner_seals (
  owner_key TEXT PRIMARY KEY CHECK(length(owner_key)=64), operation_id TEXT NOT NULL REFERENCES store_recovery_events(operation_id)
) STRICT;
CREATE TRIGGER owned_store_recovery_owner_seals_insert BEFORE INSERT ON store_recovery_owner_seals
WHEN euler_store_writer()!=1 BEGIN SELECT RAISE(ABORT,'store-owned-identity'); END;
CREATE TRIGGER immutable_store_recovery_owner_seals_update BEFORE UPDATE ON store_recovery_owner_seals
BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER immutable_store_recovery_owner_seals_delete BEFORE DELETE ON store_recovery_owner_seals
WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT,'append-only'); END;`;
const ownerIssues = `CREATE TABLE store_owner_issues (
  kind TEXT NOT NULL CHECK(kind IN ('job','maintenance','migration')), owner_id TEXT NOT NULL,
  operation_id TEXT NOT NULL REFERENCES store_recovery_events(operation_id),
  purpose TEXT NOT NULL CHECK(purpose='worker' OR (purpose='coordinator' AND kind='maintenance')), digest TEXT NOT NULL CHECK(length(digest)=64),
  PRIMARY KEY(kind,owner_id)
) STRICT;
CREATE TRIGGER owned_store_owner_issues_insert BEFORE INSERT ON store_owner_issues
WHEN euler_store_writer()!=1 BEGIN SELECT RAISE(ABORT,'store-owned-identity'); END;
CREATE TRIGGER immutable_store_owner_issues_update BEFORE UPDATE ON store_owner_issues
BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER immutable_store_owner_issues_delete BEFORE DELETE ON store_owner_issues
WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT,'append-only'); END;`;
export const recoveryReadDDL = readTables + receiptGuard + ownerSeals + ownerIssues;

export const probeSchemaVersion = 41;

function catalog(db: DatabaseSync) {
  const objects = db.prepare(`SELECT type,name,tbl_name,sql FROM sqlite_schema
    WHERE name NOT GLOB 'sqlite_stat[1-4]' ORDER BY type,name`).all();
  // Switching the rebuilt FTS table quotes its name and the names of its shadow tables.
  for (const row of objects) if (row.type === 'table' && typeof row.sql === 'string') {
    row.sql = row.sql.replace(/^(CREATE (?:VIRTUAL )?TABLE )(['"])(search_fts(?:_\w+)?)\2/, '$1$3');
  }
  const ftsTable = (row: typeof objects[number]) => row.type === 'table' && /^search_fts(?:_\w+)?$/.test(String(row.name));
  return {
    canonical: JSON.stringify(objects.filter(row => !ftsTable(row))),
    fts: JSON.stringify(objects.filter(ftsTable)),
  };
}

const expectedCatalogs = new Map<string, ReturnType<typeof catalog>>();
export function checkStoreConstraints(db: DatabaseSync, ddl: string, scope: 'canonical' | 'all' = 'all') {
  if (!expectedCatalogs.has(ddl)) {
    const reference = new DatabaseSync(':memory:');
    try {
      reference.exec(ddl);
      expectedCatalogs.set(ddl, catalog(reference));
    } finally { reference.close(); }
  }
  const actual = catalog(db), expected = expectedCatalogs.get(ddl)!;
  check(actual.canonical === expected.canonical, 'store-schema-constraints-mismatch');
  if (actual.fts === expected.fts) return 'healthy';
  check(scope === 'canonical', 'store-schema-constraints-mismatch');
  return 'projection-failed';
}

export function checkStoreSchema(db: DatabaseSync, currentDigest: string, storeId: string, appId: string, osUser: string) {
  check(db.prepare('PRAGMA user_version').get()!.user_version === probeSchemaVersion, 'unsupported-probe-schema');
  const row = db.prepare('SELECT * FROM schema_meta WHERE singleton=1').get();
  check(row && row.store_id === storeId && row.schema_version === probeSchemaVersion && row.app_id === appId
    && row.os_user === osUser && row.ddl_hash === currentDigest, 'store-schema-identity-mismatch');
}
