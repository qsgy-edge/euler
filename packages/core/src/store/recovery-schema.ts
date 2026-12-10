import type { DatabaseSync } from 'node:sqlite';
import { check, sha256 } from '../contracts.ts';
import { fileProvenanceDDL } from './file-provenance.ts';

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

// Only exact historical stores are admitted, and only through the restore entry point.
const legacy = new Map([
  [38, ['97902c7ca3bf9c279af128bb50412014324363aeffa7e2ac2f57d1ceb62f9088', '7c3c68c94850c43c316b9bb2c3bde55aaa883a5690702286d14578f3357cd19e']],
  [37, ['bfd6724d57d5e9333b9ee86ae3d048838285ef8cb837d5f043892f408144ee85', '4b66ead33e87f1aa5b12cff331c5bb74897ba54cbb08c9d24ad73a1115f73aa1']],
  [34, ['68e9a8ea46fca0ba00ab083e11a96695347878a4480c31ba21c5198d7baf8220', '504bed1cbc975b28fce4bd57c7d9b6086780aaedf606907b0dec2e0c1b2df523']],
  [35, ['c418460f69df526cdf6632200a0de68c01a4027475a4dbe50ebfcaf7931e64c4', 'b003096270620af5a872b8b6237b417941c61343c7239b1aa435656b2c974d6a']],
  [36, ['cc4cac6925ee20fc712af2be179a22ef0641e86e9b68f003a6520c4e5e2589e3', '5c7125a30268feb38c6030f16e80ea7e243551c2e662ef532be7af79d299a945']],
]);
export function checkStoreSchema(db: DatabaseSync, currentDigest: string, storeId: string, appId: string, osUser: string, allowLegacy: boolean) {
  const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
  const old = allowLegacy ? legacy.get(version) : undefined;
  check(version === 39 || old, 'unsupported-probe-schema');
  const row = db.prepare('SELECT * FROM schema_meta WHERE singleton=1').get();
  check(row && row.store_id === storeId && row.schema_version === version && row.app_id === appId && row.os_user === osUser
    && row.ddl_hash === (old ? old[0] : currentDigest), 'store-schema-identity-mismatch');
  if (old) {
    const objects = db.prepare('SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name').all();
    check(old.slice(1).includes(sha256(JSON.stringify(objects))), 'unsupported-probe-schema');
  }
  return version;
}

// The selected private stage takes its read history from the validated current store.
export function convertRecoveryStage(stage: DatabaseSync, currentDigest: string) {
  const meta = stage.prepare('SELECT * FROM schema_meta').get()!;
  const schema = stage.prepare("SELECT sql FROM sqlite_schema WHERE name='schema_meta'").get()!;
  const guards = stage.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name='schema_meta' AND type='trigger'").all();
  stage.exec('DROP TABLE schema_meta');
  stage.exec(String(schema.sql).replace(`CHECK(schema_version=${meta.schema_version})`, 'CHECK(schema_version=39)'));
  for (const guard of guards) stage.exec(String(guard.sql));
  stage.prepare('INSERT INTO schema_meta VALUES (1,?,39,?,?,?)').run(meta.store_id!, currentDigest, meta.app_id!, meta.os_user!);
  if (Number(meta.schema_version) < 37) {
    if (meta.schema_version !== 34) stage.exec('DROP TABLE store_recovery_reads');
    else stage.exec(receiptGuard);
    stage.exec(readTables);
  }
  if (Number(meta.schema_version) < 38) stage.exec(ownerSeals);
  stage.exec(ownerIssues);
  if (Number(meta.schema_version) < 36) {
    const writes = stage.prepare('SELECT * FROM controlled_file_writes').all();
    stage.exec('DROP TABLE controlled_file_writes');
    stage.exec(fileProvenanceDDL);
    for (const row of writes) {
      stage.prepare('INSERT INTO file_versions VALUES (?,?,?,?)').run(row.run_id!,row.call_id!,row.registration!,row.digest!);
      stage.prepare('INSERT INTO controlled_file_writes VALUES (?,?)').run(row.run_id!,row.call_id!);
    }
  }
  stage.exec('PRAGMA user_version=39');
}
