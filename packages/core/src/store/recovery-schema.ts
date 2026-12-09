import type { DatabaseSync } from 'node:sqlite';
import { check, sha256 } from '../contracts.ts';

import { fileProvenanceDDL } from './file-provenance.ts';

export const recoveryReadDDL = `
CREATE TABLE store_recovery_reads (
  operation_id TEXT PRIMARY KEY REFERENCES store_recovery_events(operation_id), coverage TEXT NOT NULL, digest TEXT NOT NULL
) STRICT;
CREATE TRIGGER owned_store_recovery_reads_insert BEFORE INSERT ON store_recovery_reads
WHEN euler_store_writer()!=1 BEGIN SELECT RAISE(ABORT,'store-owned-identity'); END;
CREATE TRIGGER immutable_store_recovery_reads_update BEFORE UPDATE ON store_recovery_reads
WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER immutable_store_recovery_reads_delete BEFORE DELETE ON store_recovery_reads
WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER immutable_recovery_receipt BEFORE UPDATE OF receipt,digest,operation_id ON store_recovery_events
BEGIN SELECT RAISE(ABORT,'append-only'); END;
`;

const legacyDigest = '68e9a8ea46fca0ba00ab083e11a96695347878a4480c31ba21c5198d7baf8220';
const v35Digest = 'c418460f69df526cdf6632200a0de68c01a4027475a4dbe50ebfcaf7931e64c4';
const v35Layout = 'b003096270620af5a872b8b6237b417941c61343c7239b1aa435656b2c974d6a';
const legacyLayout = '504bed1cbc975b28fce4bd57c7d9b6086780aaedf606907b0dec2e0c1b2df523';

export function checkStoreSchema(db: DatabaseSync, currentDigest: string, storeId: string, appId: string, osUser: string, allowLegacy: boolean) {
  const version = db.prepare('PRAGMA user_version').get()!.user_version;
  check(version === 36 || allowLegacy && (version === 35 || version === 34), 'unsupported-probe-schema');
  const row = db.prepare('SELECT * FROM schema_meta WHERE singleton=1').get();
  check(row && row.store_id === storeId && row.schema_version === version && row.app_id === appId && row.os_user === osUser
    && row.ddl_hash === (version === 34 ? legacyDigest : version === 35 ? v35Digest : currentDigest), 'store-schema-identity-mismatch');
  if (version !== 36) {
    const objects = db.prepare('SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name').all();
    check(sha256(JSON.stringify(objects)) === (version === 34 ? legacyLayout : v35Layout), 'unsupported-probe-schema');
  }
  return version;
}

// Called only inside the stage transaction, after validating the exact legacy catalog.
export function convertRecoveryStage(stage: DatabaseSync, currentDigest: string) {
  const meta = stage.prepare('SELECT * FROM schema_meta').get()!;
  const schema = stage.prepare("SELECT sql FROM sqlite_schema WHERE name='schema_meta'").get()!;
  const guards = stage.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name='schema_meta' AND type='trigger'").all();
  stage.exec('DROP TABLE schema_meta');
  stage.exec(String(schema.sql).replace(`CHECK(schema_version=${meta.schema_version})`, 'CHECK(schema_version=36)'));
  for (const guard of guards) stage.exec(String(guard.sql));
  stage.prepare('INSERT INTO schema_meta VALUES (1,?,36,?,?,?)').run(meta.store_id!, currentDigest, meta.app_id!, meta.os_user!);
  if (meta.schema_version === 34) stage.exec(recoveryReadDDL);
  const writes = stage.prepare('SELECT * FROM controlled_file_writes').all();
  stage.exec('DROP TABLE controlled_file_writes');
  stage.exec(fileProvenanceDDL);
  for (const row of writes) {
    stage.prepare('INSERT INTO file_versions VALUES (?,?,?,?)').run(row.run_id!,row.call_id!,row.registration!,row.digest!);
    stage.prepare('INSERT INTO controlled_file_writes VALUES (?,?)').run(row.run_id!,row.call_id!);
  }
  stage.exec('PRAGMA user_version=36');
}
