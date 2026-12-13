import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

const schemaSql = 'SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name';

// The 39 → 40 probe adds no business data. Preserve the audited checkpoint's exact
// rows, including rowid-based ordering and all stream, head and control relationships.
export function verifyMigration(db: DatabaseSync, snapshotPath: string, point: string) {
  const snapshot = new DatabaseSync(snapshotPath, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA quick_check').get()!.quick_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    const version = point === 'before-commit' ? 39 : 40;
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, version);
    const expected = snapshot.prepare(schemaSql).all();
    const schema = db.prepare(schemaSql).all();
    const metadata = snapshot.prepare('SELECT * FROM schema_meta').get()!;
    assert.equal(metadata.schema_version, 39);
    const probe = schema.find(row => row.type === 'table' && row.name === 'synthetic_migration_probe');
    if (version === 40) {
      const definition = expected.find(row => row.type === 'table' && row.name === 'schema_meta')!;
      assert.match(String(definition.sql), /CHECK\(schema_version=39\)/);
      definition.sql = String(definition.sql).replace('CHECK(schema_version=39)', 'CHECK(schema_version=40)');
      assert.equal(probe?.sql, 'CREATE TABLE synthetic_migration_probe(value TEXT NOT NULL) STRICT');
      assert.deepEqual(db.prepare('SELECT value FROM synthetic_migration_probe').all().map(row => row.value), ['forward migration committed']);
      metadata.schema_version = version;
      metadata.ddl_hash = createHash('sha256').update(JSON.stringify(schema)).digest('hex');
    }
    assert.deepEqual(version === 39 ? schema : schema.filter(row => row !== probe), expected);
    assert.deepEqual(db.prepare('SELECT * FROM schema_meta').all(), [metadata]);

    const counts: Record<string, number> = {};
    const tables = snapshot.prepare(`SELECT name, wr FROM pragma_table_list
      WHERE schema='main' AND type!='view' AND name NOT IN ('sqlite_schema','schema_meta') ORDER BY name`).all();
    for (const { name, wr } of tables) {
      const table = `"${String(name).replaceAll('"', '""')}"`;
      const sql = wr ? `SELECT * FROM ${table}` : `SELECT rowid AS _rowid,* FROM ${table} ORDER BY rowid`;
      const rows = snapshot.prepare(sql).all();
      assert.ok(isDeepStrictEqual(db.prepare(sql).all(), rows), `migration changed ${name}`);
      counts[String(name)] = rows.length;
    }
    for (const name of ['execution_events', 'request_attempts', 'intent_heads', 'memory_heads']) {
      assert.ok(counts[name]! > 0, `missing migration fixture: ${name}`);
    }
    return { point, version, ddlHash: metadata.ddl_hash, preservedRows: counts };
  } finally { snapshot.close(); }
}
