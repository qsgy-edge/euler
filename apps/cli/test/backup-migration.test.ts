import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ProbeStore } from '@euler/core';
import { verifyMigration } from './support/backup-migration.ts';
import { createSandbox, resourcesOf, bindingOf } from '../src/sandbox.ts';

for (const point of ['success', 'before-commit', 'after-commit']) test(`a disposable forward migration has a verified recovery point at ${point}`, () => {
  const sandbox = createSandbox(), copies = mkdtempSync(join(tmpdir(), 'euler-t20-migration-'));
  try {
    const setup = spawnSync(process.execPath, ['apps/cli/src/main.ts', 'run', '--sandbox', sandbox.root], { encoding: 'utf8' });
    assert.equal(setup.status, 0, setup.stderr);
    const seeded = spawnSync(process.execPath, ['apps/cli/test/support/backup-worker.ts', sandbox.root, 'seed-canonical-state'], { encoding: 'utf8' });
    assert.equal(seeded.status, 0, seeded.stderr);
    const backup = spawnSync(process.execPath, ['apps/cli/test/support/backup-worker.ts', sandbox.root, 'migration-checkpoint'], { encoding: 'utf8' });
    assert.equal(backup.status, 0, backup.stderr);
    const saved = JSON.parse(backup.stdout).snapshot;
    assert.equal(saved.kind, 'migration');
    const snapshotPath = join(saved.directory.path, 'store.sqlite');
    const source = readFileSync(snapshotPath);
    const candidate = join(copies, 'candidate.sqlite'); copyFileSync(snapshotPath, candidate);
    const migration = spawnSync(process.execPath, ['apps/cli/test/support/backup-migration-worker.ts', candidate, point], { encoding: 'utf8' });
    assert.equal(migration.error, undefined); assert.doesNotMatch(migration.stderr, /Error:|ERR_/);
    if (point === 'success') assert.equal(migration.status, 0);
    else {
      assert.ok(migration.signal === 'SIGKILL' || migration.status !== 0);
      assert.deepEqual(JSON.parse(migration.stdout), { event: 'migration-crash', point });
    }
    const db = new DatabaseSync(candidate);
    try {
      verifyMigration(db, snapshotPath, point);
      if (point === 'success') {
        db.function('euler_purge_writer', () => 1);
        db.function('euler_store_writer', () => 1);
        for (const [table, change] of [
          ['execution_events', `run_id='${randomUUID()}'`],
          ['memory_heads', "lifecycle='tombstoned'"],
        ]) {
          db.exec('BEGIN');
          assert.equal(db.prepare(`UPDATE ${table} SET ${change} WHERE rowid=(SELECT min(rowid) FROM ${table})`).run().changes, 1);
          assert.equal(db.prepare('PRAGMA quick_check').get()!.quick_check, 'ok');
          assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
          assert.throws(() => verifyMigration(db, snapshotPath, point), new RegExp(`migration changed ${table}`));
          db.exec('ROLLBACK');
        }
      }
    } finally { db.close(); }
    assert.deepEqual(readFileSync(snapshotPath), source);
    const store = new ProbeStore(resourcesOf(sandbox), sandbox.storeId, bindingOf(sandbox));
    try {
      const coordinator = randomUUID(); store.beginMaintenance(coordinator); assert.equal(store.acquireMaintenance(coordinator).acquired, true);
      store.discardSnapshot(coordinator, store.snapshotCleanupManifest(coordinator, saved.id)); store.releaseMaintenance(coordinator);
    } finally { store.close(); }
  } finally { rmSync(sandbox.root, { recursive: true, force: true }); rmSync(copies, { recursive: true, force: true }); }
});
