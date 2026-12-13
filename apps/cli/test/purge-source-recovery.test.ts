import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { sha256 } from '@euler/core';
import { readFileSync, rmSync } from 'node:fs';
import test from 'node:test';
import type { PurgePresentation } from '@euler/core';
import { openProbe } from '../src/probe.ts';
import { openMaintenanceStore } from '../src/backup.ts';
import { readPurgeCarriers } from '../src/purge.ts';
import { runBackupCli } from './support/backup-cli.ts';
import { createSandbox, createSessionSandbox, createSandboxSession } from '../src/sandbox.ts';
import type { Binding } from '@euler/core';
import { startCli, sendCommand } from '../src/process-driver.ts';

test('a completed restore registers late archives for scoped reads without rolling forward their task or project authority', () => {
  const sandbox = createSessionSandbox(randomUUID(), randomUUID());
  try {
    const backup = runBackupCli(sandbox.root, 'backup');
    assert.equal(backup.status, 0, backup.stderr);
    const snapshot = backup.events.find(event => event.event === 'backup-result').snapshot;
    const seed = spawnSync(process.execPath, ['apps/cli/test/support/purge-recovered-source-worker.ts', sandbox.root, '{}', 'bind'], { encoding: 'utf8' });
    assert.equal(seed.status, 0, seed.stderr);
    const { binding, related, unrelated, bound, report } = JSON.parse(seed.stdout);
    assert.notEqual(bound.binding.projectId, null);
    for (let pass = 0; pass < 2; pass++) {
      const restore = runBackupCli(sandbox.root, 'restore-snapshot', ['--snapshot', snapshot.id]);
      assert.equal(restore.status, 0, restore.stderr + restore.stdout);
    }
    const reader = openProbe(sandbox, undefined, undefined, binding, undefined, true);
    try {
      assert.equal(reader.store.sessionProject(reader.activity), null);
      assert.ok(reader.store.snapshotSources(reader.activity).some(row => row.binding.sessionId === binding.sessionId));
      assert.deepEqual(reader.archive.lookup(report.eventId), report);
      assert.throws(() => reader.store.authorizeMemoryDiscovery(reader.activity, related, [bound.binding.projectId], 8), /discovery-not-authorized/);
      for (const ack of [related, unrelated, bound]) {
        assert.deepEqual(reader.archive.lookup(ack.eventId), ack);
        assert.ok(reader.archive.events().some(entry => entry.ack.hash === ack.hash));
        assert.equal(reader.store.expandSource(reader.activity, { ref: ack, offset: 0, limit: 4096 }).text, reader.archive.read(ack).text);
      }
      assert.throws(() => reader.archive.append(randomUUID(), 'No old stream append.'), /recovered-stream-blocked/);
    } finally { reader.close(); }
  } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('restoring a later verified prefix admits a proven new local entry after an earlier restore', () => {
  const sandbox = createSandbox();
  try {
    const worker = (action: string, ...args: string[]) => {
      const result = spawnSync(process.execPath, ['apps/cli/test/support/backup-worker.ts', sandbox.root, action, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr + result.stdout);
      return JSON.parse(result.stdout);
    };
    const early = worker('append-canonical').source;
    const morning = runBackupCli(sandbox.root, 'backup');
    assert.equal(morning.status, 0, morning.stderr);
    const late = worker('append-canonical').source, evening = worker('migration-checkpoint').snapshot;
    const interruptedRestore = (id: string, point: 'database' | 'carrier') => {
      const interrupted = spawnSync(process.execPath, ['apps/cli/test/support/backup-worker.ts', sandbox.root, 'restore-crash', point, id], { encoding: 'utf8' });
      assert.equal(JSON.parse(interrupted.stdout).point, point);
      const pending = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
      let operationId;
      try { operationId = pending.prepare("SELECT operation_id FROM store_restores WHERE state='prepared' AND snapshot_id=?").get(id)!.operation_id; }
      finally { pending.close(); }
      const resumed = runBackupCli(sandbox.root, 'restore-snapshot', ['--snapshot', id]);
      assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
      assert.equal(resumed.events.find(e => e.event === 'snapshot-restored').receipt.operationId, operationId);
      return String(operationId);
    };
    const firstId = morning.events.find(e => e.event === 'backup-result').snapshot.id;
    const first = runBackupCli(sandbox.root, 'restore-snapshot', ['--snapshot', firstId]);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const operations = [first.events.find(e => e.event === 'snapshot-restored').receipt.operationId, interruptedRestore(evening.id, 'database')];
    const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
    try {
      for (const table of ['store_recovery_sessions', 'store_recovery_reads']) {
        assert.deepEqual(db.prepare(`SELECT DISTINCT operation_id FROM ${table}`).all().map(r => r.operation_id), [operations[1]]);
      }
      assert.equal(db.prepare('SELECT count(*) AS n FROM store_recovery_events').get()!.n, 2);
      for (const row of db.prepare('SELECT payload FROM store_restores').all()) assert.equal('sourceReads' in JSON.parse(String(row.payload)), false);
      assert.equal(db.prepare("SELECT operation_id FROM store_recovered_owners WHERE kind='session' AND owner_id=?").get(early.binding.sessionId)!.operation_id, operations[0]);
    } finally { db.close(); }
    for (const ack of [early, late]) {
      const read = worker('read-canonical-entry', JSON.stringify(ack));
      assert.deepEqual(read.ack, ack);
      assert.equal(read.expanded, read.archived);
    }
    const latest = interruptedRestore(firstId, 'carrier');
    const oldDetail = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
    try {
      for (const table of ['store_recovery_sessions', 'store_recovery_reads'])
        assert.equal(oldDetail.prepare(`SELECT 1 FROM ${table} WHERE operation_id=?`).get(operations[1]!), undefined);
      assert.ok(oldDetail.prepare('SELECT 1 FROM store_recovery_events WHERE operation_id=?').get(operations[1]!));
      const permission = oldDetail.prepare('SELECT access FROM store_recovery_reads WHERE operation_id=? AND session_id=? AND read_key=?');
      const key = (hash: string) => sha256(JSON.stringify([latest, early.binding.sessionId, hash]));
      assert.equal(permission.get(latest, early.binding.sessionId, key(early.hash))?.access, 'local');
      assert.equal(permission.get(latest, early.binding.sessionId, key(late.hash)), undefined);
    } finally { oldDetail.close(); }
    const reopened = openProbe(sandbox, undefined, undefined, early.binding, undefined, true);
    try {
      assert.deepEqual(reopened.archive.lookup(early.eventId), early);
      assert.equal(reopened.archive.lookup(late.eventId), null);
      assert.throws(() => reopened.archive.append(randomUUID(), 'old owner'), /recovered-stream-blocked/);
      reopened.store.auditStore(reopened.activity);
    } finally { reopened.close(); }
  } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('after restore a grant-scoped report is available only through its approved publication', () => {
  const sandbox = createSandbox();
  try {
    const seeded = spawnSync(process.execPath, ['apps/cli/test/support/backup-handoff-worker.ts', sandbox.root, 'seed-granted'], { encoding: 'utf8' });
    assert.equal(seeded.status, 0, seeded.stderr);
    const { versions, target } = JSON.parse(seeded.stdout);
    const saved = runBackupCli(sandbox.root, 'backup');
    assert.equal(saved.status, 0, saved.stderr);
    const snapshot = saved.events.find(event => event.event === 'backup-result').snapshot;
    const restored = runBackupCli(sandbox.root, 'restore-snapshot', ['--snapshot', snapshot.id]);
    assert.equal(restored.status, 0, restored.stderr + restored.stdout);
    const next: Binding = { ...target, sessionId: randomUUID(), branchId: randomUUID() };
    createSandboxSession(sandbox, next);
    const reader = openProbe(sandbox, undefined, undefined, next, undefined, true), author = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
    try {
      for (const { report, unit, text } of versions) {
        assert.equal(author.archive.lookup(report.ref.eventId), null);
        assert.ok(!author.archive.events().some(event => event.ack.eventId === report.ref.eventId));
        assert.throws(() => author.archive.read(report.ref), /discovery-not-authorized/);
        assert.throws(() => author.store.expandSource(author.activity, { ref: report.ref, offset: 0, limit: 1 }), /discovery-not-authorized/);
        assert.equal(reader.store.expandSource(reader.activity, { unitId: unit.unitId, offset: 0, limit: 4096 }).text, text);
        const oldRequest = report.evidence[0].request;
        assert.throws(() => author.store.expandSource(author.activity, oldRequest), /discovery-not-authorized/);
      }
    } finally { reader.close(); author.close(); }
  } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('an unrelated purge preserves the restored archive read boundary after cleanup and reopen', async t => {
  const sandbox = createSandbox();
  t.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const seed = (worker: string, ...args: string[]) => {
    const result = spawnSync(process.execPath, ['apps/cli/test/support/' + worker + '.ts', sandbox.root, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout.trim().split('\n').at(-1)!);
  };
  const target = seed('purge-worker');
  const legacy = seed('purge-recovered-source-worker', JSON.stringify(target.unrelated), 'uncertain');
  const saved = runBackupCli(sandbox.root, 'backup');
  assert.equal(saved.status, 0, saved.stderr);
  const snapshot = saved.events.find(e => e.event === 'backup-result').snapshot;
  const later = seed('purge-recovered-source-worker', JSON.stringify(target.unrelated), 'restricted');
  const restored = runBackupCli(sandbox.root, 'restore-snapshot', ['--snapshot', snapshot.id]);
  assert.equal(restored.status, 0, restored.stderr + restored.stdout);
  const receipt = restored.events.find(e => e.event === 'snapshot-restored')!.receipt;
  assert.equal(receipt.outcome, 'recovered_with_gap');
  const readEvidence = () => {
    const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
    try {
      const event = db.prepare('SELECT receipt,digest FROM store_recovery_events WHERE operation_id=?').get(receipt.operationId)!;
      assert.equal(event.receipt, JSON.stringify(receipt));
      assert.equal(event.digest, sha256(String(event.receipt)));
      return db.prepare('SELECT rowid AS id,session_id,read_key,access FROM store_recovery_reads WHERE operation_id=? ORDER BY rowid').all(receipt.operationId);
    } finally { db.close(); }
  };
  const previous = readEvidence();
  let approved: number[];
  const purge = startCli(['purge', '--sandbox', sandbox.root, '--record', target.recordId]);
  try {
    const preview = await purge.waitFor('purge-preview') as unknown as PurgePresentation;
    assert.ok([legacy, later].every(item => preview.manifest.inventory.carriers.some(c => c.file.path === item.source.path)));
    approved = preview.manifest.database.find(t => t.table === 'store_recovery_reads')!.rows.map(r => r.rowid);
    assert.ok(approved.length && approved.length < previous.length);
    assert.ok(approved.every(id => previous.some(row => row.id === id)));
    await sendCommand(purge, preview.phrase, 'purge-result');
    assert.equal((await sendCommand(purge, 'cleanup', 'purge-result')).status, 'controlled-complete');
    assert.equal((await purge.exit).code, 0);
  } finally {
    if (purge.child.exitCode === null && purge.child.signalCode === null) purge.child.kill();
    await purge.exit;
  }
  assert.deepEqual(readEvidence(), previous.filter(row => !approved.includes(Number(row.id))));
  for (const [item, denied] of [[legacy, legacy.unrelated], [later, later.restricted]]) {
    const probe = openProbe(sandbox, undefined, undefined, item.binding, undefined, true);
    try {
      probe.store.auditStore(probe.activity);
      assert.ok(readFileSync(item.source.path, 'utf8').includes(denied.eventId), 'still controlled by maintenance');
      assert.equal(probe.archive.lookup(denied.eventId), null);
      assert.throws(() => probe.archive.read(denied), /discovery-not-authorized/);
      assert.throws(() => probe.store.expandSource(probe.activity, { ref: denied, offset: 0, limit: 4096 }), /discovery-not-authorized/);
      const visible = probe.archive.events();
      if (item === legacy) assert.deepEqual(visible, []);
      else {
        assert.ok(!visible.some(event => event.ack.eventId === denied.eventId));
        assert.equal(probe.store.expandSource(probe.activity, { ref: later.unrelated, offset: 0, limit: 4096 }).text, 'T22a independent later-session note.');
        assert.throws(() => probe.store.assertMemoryDiscovery(probe.activity, later.grantId));
      }
    } finally { probe.close(); }
  }

  const auditor = openProbe(sandbox, undefined, undefined, later.binding, undefined, true);
  try {
    const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
    try {
      assert.equal(db.prepare('SELECT 1 FROM store_restores WHERE operation_id=?').get(receipt.operationId), undefined);
      db.function('euler_purge_writer', () => 1);
      assert.ok(db.prepare("UPDATE store_recovery_reads SET digest='broken' WHERE operation_id=?").run(receipt.operationId).changes);
    } finally { db.close(); }
    assert.throws(() => auditor.store.auditStore(auditor.activity), /snapshot-recovery-evidence-gap/);
  } finally { auditor.close(); }
});

for (const [table, mutation] of [['store_recovery_reads', 'DELETE'], ['store_recovery_sessions', 'UPDATE']])
  test(`logical purge rolls back a skipped ${table} mutation before external cleanup`, t => {
    const sandbox = createSandbox();
    t.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
    const seed = spawnSync(process.execPath, ['apps/cli/test/support/purge-worker.ts', sandbox.root], { encoding: 'utf8' });
    assert.equal(seed.status, 0, seed.stderr);
    const { recordId } = JSON.parse(seed.stdout.trim().split('\n').at(-1)!);
    const saved = runBackupCli(sandbox.root, 'backup');
    assert.equal(saved.status, 0, saved.stderr);
    const snapshot = saved.events.find(item => item.event === 'backup-result').snapshot;
    const restored = runBackupCli(sandbox.root, 'restore-snapshot', ['--snapshot', snapshot.id]);
    assert.equal(restored.status, 0, restored.stderr);
    const store = openMaintenanceStore(sandbox), coordinator = randomUUID(), db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
    try {
      store.beginMaintenance(coordinator); assert.ok(store.acquireMaintenance(coordinator).acquired);
      db.exec(`CREATE TRIGGER test_skip BEFORE ${mutation} ON ${table} BEGIN SELECT RAISE(IGNORE); END`);
      const carriers = () => readPurgeCarriers(sandbox, store, coordinator);
      const preview = store.previewPurge(coordinator, recordId, carriers());
      assert.ok(preview.manifest.database.some(item => item.table === table && item.count > 0));
      store.acknowledgePurgePresentation(coordinator, preview.token, preview.digest);
      assert.throws(() => store.commitPurge(coordinator, store.receivePurgeInput(coordinator, preview.phrase), preview.token, carriers()),
        /purge-database-postcondition-failed/);
      assert.equal(store.purgeStatus(coordinator), null);
      assert.equal(store.previewPurge(coordinator, recordId, carriers()).digest, preview.digest);
    } finally { db.close(); store.close(); }
  });

for (const { crash, related, discard, restoreCrash } of [
  { crash: false, related: true, discard: false, restoreCrash: false }, { crash: true, related: true, discard: false, restoreCrash: false },
  { crash: false, related: true, discard: true, restoreCrash: false }, { crash: false, related: false, discard: false, restoreCrash: false },
  { crash: false, related: true, discard: false, restoreCrash: true },
])
test(`source cleanup retains post-snapshot archive ownership after restore, crash=${crash}, related=${related}, discard=${discard}, restoreCrash=${restoreCrash}`, async () => {
  const sandbox = createSandbox(), children: ReturnType<typeof startCli>[] = [];
  const run = (args: string[]) => {
    const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result.stdout.trim().split('\n').map(line => JSON.parse(line));
  };
  try {
    const fixture = run(['apps/cli/test/support/purge-worker.ts', sandbox.root]).at(-1)!;
    const snapshot = run(['apps/cli/src/main.ts', 'backup', '--sandbox', sandbox.root]).find(item => item.event === 'backup-result').snapshot;
    const later = run(['apps/cli/test/support/purge-recovered-source-worker.ts', sandbox.root, JSON.stringify(related ? fixture.target.source : fixture.unrelated)]).at(-1)!;
    const original = readFileSync(later.source.path);
    if (restoreCrash) {
      const killed = spawnSync(process.execPath, ['apps/cli/test/support/backup-worker.ts', sandbox.root, 'restore-crash', 'database'], { encoding: 'utf8' });
      assert.equal(killed.error, undefined);
      assert.ok(killed.signal === 'SIGKILL' || killed.status !== 0, killed.stderr);
      assert.equal(JSON.parse(killed.stdout.trim()).point, 'database');
    }
    const restored = run(['apps/cli/src/main.ts', 'restore-snapshot', '--sandbox', sandbox.root, '--snapshot', snapshot.id])
      .find(item => item.event === 'snapshot-restored');
    if (discard) run(['apps/cli/test/support/backup-worker.ts', sandbox.root, 'discard-recovery', restored.receipt.operationId]);
    assert.deepEqual(readFileSync(later.source.path), original);
    let purge = startCli(['purge', '--sandbox', sandbox.root, '--record', fixture.recordId,
      '--scenario', crash ? 'source-after-delete' : 'success']); children.push(purge);
    const preview = await purge.waitFor('purge-preview') as unknown as PurgePresentation;
    assert.ok(preview.manifest.inventory.carriers.some(carrier => carrier.file.path === later.source.path), 'later original archive must be in approved inventory');
    assert.equal(preview.manifest.carriers.some(carrier => carrier.file.path === later.source.path
      && carrier.entries.some(entry => entry.id === later.related.eventId)), related, 'only related later copies are selected before logical commit');
    const committed = await sendCommand(purge, preview.phrase, 'purge-result');
    if (crash) {
      purge.command('cleanup-source'); await purge.waitFor('purge-source-checkpoint');
      purge.child.kill('SIGKILL'); await purge.exit;
      purge = startCli(['purge', '--sandbox', sandbox.root]); children.push(purge);
      assert.deepEqual((await purge.waitFor('purge-result')).receipt, committed.receipt);
    }
    const cleaned = await sendCommand(purge, 'cleanup-source', 'purge-source-result');
    assert.equal(cleaned.error, undefined);
    assert.equal((cleaned.source as { status: string }).status, 'complete');
    assert.equal(cleaned.cleanup, 'incomplete');
    const actual = readFileSync(later.source.path, 'utf8');
    assert.equal(actual.includes(later.related.eventId), !related);
    assert.equal(actual.includes(later.unrelated.eventId), true);
    assert.deepEqual(actual.split('\n').filter(line => line.includes(later.unrelated.eventId)),
      original.toString('utf8').split('\n').filter(line => line.includes(later.unrelated.eventId)));
    purge.child.stdin.end(); assert.equal((await purge.exit).code, 0);
    const reopened = startCli(['purge', '--sandbox', sandbox.root]); children.push(reopened);
    assert.equal(((await reopened.waitFor('purge-result')).source as { status: string }).status, 'complete');
    const complete = await sendCommand(reopened, 'cleanup', 'purge-result');
    assert.equal(complete.status, 'controlled-complete', JSON.stringify(complete));
    assert.equal((await reopened.exit).code, 0, reopened.stderr());
    const verified = run(['apps/cli/test/support/purge-complete-worker.ts', sandbox.root, JSON.stringify({
      target: fixture.target, otherId: fixture.otherId, tokens: [], jobs: [], sources: [fixture.target.source], survivor: later.unrelated,
    })]).at(-1)!;
    assert.equal(verified.event, 'purge-non-resurrection');
  } finally {
    for (const child of children) {
      if (child.child.exitCode === null && child.child.signalCode === null) child.child.kill();
      await child.exit;
    }
    rmSync(sandbox.root, { recursive: true, force: true });
  }
});
