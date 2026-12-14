import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { sha256 } from '@euler/core';
import type { PurgeContinuation } from '@euler/core';
import { openMaintenanceStore } from '../src/backup.ts';
import { readPurgeCarriers } from '../src/purge.ts';
import { sendCommand, startCli } from '../src/process-driver.ts';
import { createSandbox } from '../src/sandbox.ts';
import { runBackupCli } from './support/backup-cli.ts';
import { WindowsFileRoot } from '../src/windows-files.ts';

function worker(sandboxRoot: string, file: string, ...args: string[]) {
  const child = spawnSync(process.execPath, [file, sandboxRoot, ...args], { encoding: 'utf8', timeout: 30000 });
  assert.equal(child.status, 0, child.stdout + child.stderr);
  return JSON.parse(child.stdout.trim().split('\n').at(-1)!);
}

function seed(writers: number, decision: string, sourceCopy: 'text' | 'qualified', contents: string[] = [], sharedGrant = false, paths: string[] = []) {
  const sandbox = createSandbox(), root = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-purge-output-')));
  if (paths.some(p => p.includes('/'))) mkdirSync(join(root, 'Receipts'));
  for (let i = 0; i < writers; i++) worker(sandbox.root, 'apps/cli/test/support/backup-file-worker.ts', root, decision,
    contents[i] ?? 'EULER-T20 controlled project output', i && sharedGrant ? 'reuse-grant' : '', paths[i] ?? 'result.md');
  const fixture = worker(sandbox.root, 'apps/cli/test/support/purge-worker.ts', 'project-output', sourceCopy);
  const store = openMaintenanceStore(sandbox), coordinator = randomUUID();
  store.beginMaintenance(coordinator); assert.equal(store.acquireMaintenance(coordinator).acquired, true);
  const carriers = readPurgeCarriers(sandbox, store, coordinator);
  return { sandbox, root, store, coordinator, carriers, fixture,
    close: () => { store.close(); rmSync(sandbox.root, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); } };
}

for (const mode of ['file.read', 'BOM', 'external rewrite', 'external append', 'later-catalog', 'later-activation', 'later-catalog-edited', 'later-activation-edited']) test(`restoring a snapshot cannot silently omit a later file copy: ${mode}`, { skip: process.platform !== 'win32' }, async t => {
  const sandbox = createSandbox(), root = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-restored-output-')));
  t.after(() => { rmSync(sandbox.root, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const fileWorker = 'apps/cli/test/support/backup-file-worker.ts';
  const skill = mode.startsWith('later-'), name = skill ? join('.agents', 'skills', 'cobalt', 'SKILL.md') : 'result.md';
  if (skill) mkdirSync(join(root, '.agents', 'skills', 'cobalt'), { recursive: true });
  const content = skill ? '---\nname: cobalt\ndescription: Cobalt inventory.\n---\nReview the inventory.\n'
    : (mode === 'BOM' ? '\uFEFF' : '') + 'Independently rendered synthetic report.';
  worker(sandbox.root, fileWorker, root, 'approved', content, '', name);
  const { recordId } = worker(sandbox.root, 'apps/cli/test/support/purge-worker.ts', 'project-output', 'qualified');
  const saved = runBackupCli(sandbox.root, 'backup');
  assert.equal(saved.status, 0, saved.stderr);
  const snapshot = saved.events.find(e => e.event === 'backup-result')!.snapshot;
  let observed = content;
  if (mode === 'external rewrite') observed = 'Different external report.';
  if (mode === 'external append' || mode.endsWith('-edited')) observed += ' More.';
  if (observed !== content) writeFileSync(join(root, name), observed);
  const { readback } = worker(sandbox.root, fileWorker, root, 'approved', observed, skill ? mode.replace('-edited', '') : 'later-read', name);
  const restored = runBackupCli(sandbox.root, 'restore-snapshot', ['--snapshot', snapshot.id]);
  assert.equal(restored.status, 0, restored.stderr + restored.stdout);
  worker(sandbox.root, 'apps/cli/test/support/backup-worker.ts', 'discard-recovery', restored.events.find(e => e.event === 'snapshot-restored')!.receipt.operationId);
  const current = observed === content ? content : 'Independent final write.';
  if (observed !== content) worker(sandbox.root, fileWorker, root, 'approved', current, 'later-write', name);
  const purge = runBackupCli(sandbox.root, 'purge', ['--record', recordId]);
  const preview = purge.events.find(e => e.event === 'purge-preview');
  assert.ok(!preview, 'an unresolved recovered read must block before approval');
  assert.equal(purge.events.find(e => e.event === 'purge-rejected')?.reason, 'purge-file-read-ownership-unresolved');
  assert.equal(readFileSync(join(root, name), 'utf8'), current);
  const archive = join(sandbox.root, 'session-' + readback.binding.sessionId + '.jsonl');
  assert.ok(readFileSync(archive, 'utf8').includes(readback.eventId));
});

for (const restored of [false, true]) for (const order of ['read before overwrite', 'overwrite before read']) test(`different bytes do not order a file copy: ${order}, restore=${restored}`, { skip: process.platform !== 'win32' }, t => {
  const sandbox = createSandbox(), root = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-read-order-')));
  t.after(() => { rmSync(sandbox.root, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const operate = (content: string, mode: string) => worker(sandbox.root, 'apps/cli/test/support/backup-file-worker.ts', root, 'approved', content, mode);
  const { target } = operate('AAA', 'remember-grant');
  if (order === 'overwrite before read') operate('Independent version.', '');
  writeFileSync(join(root, 'result.md'), 'BBB');
  const { readback } = operate('BBB', 'later-read');
  operate('CCC', '');
  if (restored) {
    const backup = runBackupCli(sandbox.root, 'backup'); assert.equal(backup.status, 0, backup.stdout + backup.stderr);
    const saved = backup.events.find(e => e.event === 'backup-result')!.snapshot;
    const restore = runBackupCli(sandbox.root, 'restore-snapshot', ['--snapshot', saved.id]);
    assert.equal(restore.status, 0, restore.stdout + restore.stderr);
    worker(sandbox.root, 'apps/cli/test/support/backup-worker.ts', 'discard-recovery', restore.events.find(e => e.event === 'snapshot-restored')!.receipt.operationId);
  }
  const purge = runBackupCli(sandbox.root, 'purge', ['--record', target]);
  const preview = purge.events.find(e => e.event === 'purge-preview');
  if (order === 'read before overwrite') {
    assert.ok(!preview);
    assert.equal(purge.events.find(e => e.event === 'purge-rejected')?.reason, 'purge-file-read-ownership-unresolved');
  } else {
    assert.ok(preview, JSON.stringify(purge.events.map(e => e.reason)));
    assert.ok(!preview.manifest.carriers.some((c: { entries: { id: string }[] }) => c.entries.some(entry => entry.id === readback.eventId)));
  }
  assert.equal(readFileSync(join(root, 'result.md'), 'utf8'), 'CCC');
});

for (const renamed of [false, true]) test(`an interrupted guidance snapshot still blocks retiring the originating file version: renamed=${renamed}`, { skip: process.platform !== 'win32' }, t => {
  const sandbox = createSandbox(), root = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-interrupted-skill-')));
  t.after(() => { rmSync(sandbox.root, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const name = join('.agents', 'skills', 'cobalt', 'SKILL.md');
  mkdirSync(join(root, '.agents', 'skills', 'cobalt'), { recursive: true });
  const registered = renamed ? 'inventory.md' : name;
  const operate = (content: string, mode: string, path = registered) => worker(sandbox.root, 'apps/cli/test/support/backup-file-worker.ts', root, 'approved', content, mode, path);
  const first = '---\nname: cobalt\ndescription: Inventory.\n---\nCheck stock.\n', second = first.replace('Check stock.', 'Count orders.');
  const { target } = operate(first, 'remember-grant');
  if (renamed) renameSync(join(root, registered), join(root, name));
  const { readback } = operate(first, 'interrupted-activation', name);
  if (renamed) renameSync(join(root, name), join(root, registered));
  operate(second, 'remember-grant');
  const purge = runBackupCli(sandbox.root, 'purge', ['--record', target]);
  assert.ok(!purge.events.some(e => e.event === 'purge-preview'));
  assert.equal(purge.events.find(e => e.event === 'purge-rejected')?.reason, 'purge-file-read-ownership-unresolved');
  assert.ok(readFileSync(join(sandbox.root, 'session-' + readback.binding.sessionId + '.jsonl'), 'utf8').includes(readback.eventId));
  assert.equal(readFileSync(join(root, registered), 'utf8'), second);
});

test('a read survives erasure of its presentation without losing its file dependency', { skip: process.platform !== 'win32' }, async t => {
  const sandbox = createSandbox(), root = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-read-dependency-')));
  t.after(() => { rmSync(sandbox.root, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const operate = (content: string, mode: string) => worker(sandbox.root, 'apps/cli/test/support/backup-file-worker.ts', root, 'approved', content, mode);
  const writer = operate('Cobalt', 'remember-grant'), reader = operate('Cobalt', 'remember-read-presentation');
  operate('Quartz', 'remember-grant');
  const first = startCli(['purge', '--sandbox', sandbox.root, '--record', reader.target]);
  try {
    const preview = await first.waitFor('purge-preview');
    assert.equal((await sendCommand(first, String(preview.phrase), 'purge-result')).status, 'logical-commit');
    assert.equal((await sendCommand(first, 'cleanup', 'purge-result')).status, 'controlled-complete');
  } finally { first.child.stdin.end(); await first.exit; }
  const archive = readFileSync(join(sandbox.root, 'session-' + reader.readback.binding.sessionId + '.jsonl'), 'utf8');
  assert.ok(archive.includes(reader.readback.eventId));
  const purge = runBackupCli(sandbox.root, 'purge', ['--record', writer.target]);
  assert.ok(!purge.events.some(e => e.event === 'purge-preview'));
  assert.equal(purge.events.find(e => e.event === 'purge-rejected')?.reason, 'purge-file-read-ownership-unresolved');
  assert.equal(readFileSync(join(root, 'result.md'), 'utf8'), 'Quartz');
});

test('a durable read before the writer presentation cannot belong to that future write', { skip: process.platform !== 'win32' }, t => {
  const sandbox = createSandbox(), root = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-prior-read-')));
  t.after(() => { rmSync(sandbox.root, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const operate = (text: string, mode: string) => worker(sandbox.root, 'apps/cli/test/support/backup-file-worker.ts', root, 'approved', text, mode);
  writeFileSync(join(root, 'result.md'), 'Cobalt');
  const { readback } = operate('Cobalt', 'prior-interrupted-read'), writer = operate('Cobalt', 'remember-grant');
  operate('Quartz', 'remember-grant');
  const purge = runBackupCli(sandbox.root, 'purge', ['--record', writer.target]);
  const preview = purge.events.find(e => e.event === 'purge-preview');
  assert.ok(preview, JSON.stringify(purge.events.map(e => e.reason)));
  assert.ok(!preview.manifest.carriers.some((c: { entries: { id: string }[] }) => c.entries.some(entry => entry.id === readback.eventId)));
  assert.equal(readFileSync(join(root, 'result.md'), 'utf8'), 'Quartz');
});

test('unrelated restored tool output does not need a file byte count', { skip: process.platform !== 'win32' }, t => {
  const sandbox = createSandbox(), root = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-restored-inventory-')));
  t.after(() => { rmSync(sandbox.root, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const operate = (text: string) => worker(sandbox.root, 'apps/cli/test/support/backup-file-worker.ts', root, 'approved', text, 'remember-grant');
  const writer = operate('Cobalt'); operate('Quartz');
  const backup = runBackupCli(sandbox.root, 'backup'); assert.equal(backup.status, 0, backup.stderr);
  const snapshot = backup.events.find(e => e.event === 'backup-result')!.snapshot;
  const { unrelated } = worker(sandbox.root, 'apps/cli/test/support/purge-recovered-source-worker.ts', 'null', 'inventory-tool');
  const restored = runBackupCli(sandbox.root, 'restore-snapshot', ['--snapshot', snapshot.id]);
  assert.equal(restored.status, 0, restored.stderr);
  worker(sandbox.root, 'apps/cli/test/support/backup-worker.ts', 'discard-recovery', restored.events.find(e => e.event === 'snapshot-restored')!.receipt.operationId);
  const purge = runBackupCli(sandbox.root, 'purge', ['--record', writer.target]);
  const preview = purge.events.find(e => e.event === 'purge-preview');
  assert.ok(preview, JSON.stringify(purge.events.map(e => e.reason)));
  assert.ok(!preview.manifest.carriers.some((c: { entries: { id: string }[] }) => c.entries.some(entry => entry.id === unrelated.eventId)));
});

// Frozen schema used by older releases: the row indexes a real delivery but has no cross-handle witness.
function legacyRead(db: DatabaseSync, writer: string, reader: { runId: string; readback: { eventId: string; binding: { sessionId: string }; contentHash: string } }) {
  db.function('euler_store_writer', () => 1);
  const ack = reader.readback;
  db.prepare('INSERT INTO file_version_reads VALUES (?,?,?,?,?,?,?)')
    .run(ack.binding.sessionId, ack.eventId, reader.runId, 'read-result', ack.contentHash, writer, 'project-output');
}

test('unreadable retained delivery evidence leaves snapshot preparation discardable', { skip: process.platform !== 'win32' }, t => {
  const sandbox = createSandbox(), root = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-retained-delivery-')));
  t.after(() => { rmSync(sandbox.root, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const operate = (mode: string) => worker(sandbox.root, 'apps/cli/test/support/backup-file-worker.ts', root, 'approved', 'Local version.', mode);
  const writer = operate('remember-grant');
  const snapshot = runBackupCli(sandbox.root, 'backup').events.find(e => e.event === 'backup-result')!.snapshot;
  const reader = operate('later-read');
  const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
  try { legacyRead(db, writer.runId, reader); } finally { db.close(); }
  const archive = join(sandbox.root, 'session-' + reader.readback.binding.sessionId + '.jsonl');
  writeFileSync(archive, Buffer.from([0xff]));
  const result = runBackupCli(sandbox.root, 'restore-snapshot', ['--snapshot', snapshot.id]);
  assert.equal(result.status, 1, result.stdout);
  const after = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
  let operationId;
  try {
    const pending = after.prepare('SELECT operation_id,state FROM store_restores').get()!;
    assert.equal(pending.state, 'preparing');
    operationId = String(pending.operation_id);
    assert.equal(after.prepare('SELECT 1 FROM store_recovery_events LIMIT 1').get(), undefined);
  } finally { after.close(); }
  worker(sandbox.root, 'apps/cli/test/support/backup-worker.ts', 'discard-recovery', operationId);
  assert.deepEqual(readFileSync(archive), Buffer.from([0xff]));
});

for (const fault of ['intact', 'retired version', 'delivered read']) test(`legacy read registration is audited without granting deletion authority: ${fault}`, { skip: process.platform !== 'win32' }, t => {
  const sandbox = createSandbox(), root = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-legacy-version-')));
  t.after(() => { rmSync(sandbox.root, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const operate = (text: string, mode: string) => worker(sandbox.root, 'apps/cli/test/support/backup-file-worker.ts', root, 'approved', text, mode);
  const a = operate('First version.', 'remember-grant'), reader = operate('First version.', 'later-read');
  operate('Second version.', 'remember-grant');
  const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
  try {
    legacyRead(db, a.runId, reader);
    db.function('euler_purge_writer', () => 1);
    db.prepare('DELETE FROM controlled_file_writes WHERE run_id=?').run(a.runId);
    if (fault !== 'intact') {
      const [table, column, key] = fault === 'retired version'
        ? ['file_versions', 'digest', 'run_id'] : ['file_version_reads', 'result_hash', 'writer_run'];
      db.exec(`DROP TRIGGER immutable_${table}_update`);
      assert.equal(db.prepare(`UPDATE ${table} SET ${column}=? WHERE ${key}=?`).run('0'.repeat(64), a.runId).changes, 1);
    }
  } finally { db.close(); }
  const backup = runBackupCli(sandbox.root, 'backup');
  if (fault === 'intact') {
    assert.equal(backup.status, 0, backup.stderr);
    const purge = runBackupCli(sandbox.root, 'purge', ['--record', a.target]);
    assert.ok(!purge.events.some(e => e.event === 'purge-preview'));
    assert.equal(purge.events.find(e => e.event === 'purge-rejected')?.reason, 'purge-file-read-ownership-unresolved');
    assert.ok(readFileSync(join(sandbox.root, 'session-' + reader.readback.binding.sessionId + '.jsonl'), 'utf8').includes(reader.readback.eventId));
    assert.equal(readFileSync(join(root, 'result.md'), 'utf8'), 'Second version.');
  } else {
    assert.equal(backup.status, 1);
    assert.equal(backup.events.find(e => e.event === 'error')?.reason, fault === 'retired version' ? 'file-cleanup-evidence-gap' : 'file-read-evidence-gap');
    assert.ok(!backup.events.some(e => e.event === 'backup-result' && e.snapshot));
  }
});

function setup(writers = 1, decision = 'approved', paths: string[] = []) {
  const f = seed(writers, decision, 'qualified', [], true, paths);
  try {
    const preview = f.store.previewPurge(f.coordinator, f.fixture.recordId, f.carriers);
    f.store.acknowledgePurgePresentation(f.coordinator, preview.token, preview.digest);
    const commit = () => f.store.commitPurge(f.coordinator, f.store.receivePurgeInput(f.coordinator, preview.phrase), preview.token, f.carriers);
    return { ...f, preview, commit };
  } catch (error) { f.close(); throw error; }
}

test('all registered writers sharing the target grant still cannot authorize deleting the physical file', { skip: process.platform !== 'win32' }, () => {
  const f = seed(2, 'approved', 'qualified', [], true, ['receipts/result.md', 'Receipts/RESULT.md']);
  try {
    const carrier = f.carriers.find(c => c.role === 'project-output')!;
    assert.equal(carrier.entries.length, 2);
    assert.throws(() => f.store.previewPurge(f.coordinator, f.fixture.recordId, f.carriers), /purge-file-write-ownership-unresolved/);
    assert.equal(f.store.purgeStatus(f.coordinator), null);
    assert.equal(readFileSync(carrier.file.path, 'utf8'), 'EULER-T20 controlled project output');
  } finally { f.close(); }
});

test('two writers with identical authorization text and an unqualified archive copy stop before deletion', {
  skip: process.platform !== 'win32',
}, () => {
  const f = seed(2, 'approved', 'text');
  try {
    const before = f.carriers.map(c => ({ path: c.file.path, bytes: readFileSync(c.file.path) }));
    assert.throws(() => f.store.previewPurge(f.coordinator, f.fixture.recordId, f.carriers), /purge-unqualified-source-reference/);
    assert.equal(f.store.purgeStatus(f.coordinator), null);
    for (const file of before) assert.deepEqual(readFileSync(file.path), file.bytes);
    assert.equal(f.store.cancelPurge(f.coordinator).status, 'cancelled');
    assert.equal(f.store.fence().state, 'open');
  } finally { f.close(); }
});

for (const sequence of [['Cobalt', 'Quartz'], ['Cobalt', 'Quartz', 'Cobalt']]) test(
  `independent overwrite preserves current bytes and registrations: ${sequence.join(' -> ')}`, { skip: process.platform !== 'win32' }, () => {
    const f = seed(sequence.length, 'approved', 'qualified', sequence);
    try {
      const path = join(f.root, 'result.md');
      const independent = f.store.maintenanceStatus().controlledFiles.filter(w => w.path === path && w.writeProof?.grantLocator !== f.fixture.target.source.locator);
      assert.equal(independent.length, sequence.length - 1);
      const preview = f.store.previewPurge(f.coordinator, f.fixture.recordId, f.carriers);
      assert.ok(!preview.manifest.carriers.some(c => c.file.path === path));
      assert.equal(preview.manifest.database.find(t => t.table === 'controlled_file_writes')?.count, 1);
      f.store.acknowledgePurgePresentation(f.coordinator, preview.token, preview.digest);
      f.store.commitPurge(f.coordinator, f.store.receivePurgeInput(f.coordinator, preview.phrase), preview.token, f.carriers);
      assert.equal(readFileSync(path, 'utf8'), sequence.at(-1));
      assert.deepEqual(f.store.maintenanceStatus().controlledFiles.filter(w => w.path === path), independent);
    } finally { f.close(); }
  });

test('case spellings of the same physical output share one current writer', { skip: process.platform !== 'win32' }, () => {
  const f = seed(3, 'approved', 'qualified', ['Cobalt', 'Quartz', 'Cobalt'], false, ['result.md', 'RESULT.md', 'RESULT.md']);
  try {
    const outputs = f.carriers.filter(c => c.role === 'project-output');
    assert.equal(outputs.length, 1);
    assert.equal(outputs[0]!.entries.length, 3);
    const preview = f.store.previewPurge(f.coordinator, f.fixture.recordId, f.carriers);
    assert.ok(!preview.manifest.carriers.some(c => c.role === 'project-output'));
    assert.equal(preview.manifest.database.find(t => t.table === 'controlled_file_writes')?.count, 1);
  } finally { f.close(); }
});

for (const mode of ['no read', 'later-read', 'interrupted-read']) test(`intact writer ledger cannot attribute an external same-byte overwrite: ${mode}`, { skip: process.platform !== 'win32' }, t => {
  const sandbox = createSandbox(), root = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-cross-handle-')));
  t.after(() => { rmSync(sandbox.root, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const operate = (mode: string) => worker(sandbox.root, 'apps/cli/test/support/backup-file-worker.ts', root, 'approved', 'Cobalt', mode);
  const writer = operate('remember-grant'), path = join(root, 'result.md');
  writeFileSync(path, 'Cobalt', { flag: 'r+' });
  const reader = mode === 'no read' ? undefined : operate(mode);
  const store = openMaintenanceStore(sandbox), coordinator = randomUUID();
  try {
    store.beginMaintenance(coordinator); assert.ok(store.acquireMaintenance(coordinator).acquired);
    const carriers = readPurgeCarriers(sandbox, store, coordinator);
    const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT redacted FROM request_runs WHERE run_id=?').get(writer.runId)!.redacted, 0);
      if (reader) {
        assert.ok(carriers.some(c => c.entries.some(e => e.source?.locator === reader.readback.locator && e.hash === reader.readback.hash)));
        assert.equal(db.prepare('SELECT count(*) AS n FROM file_version_reads').get()!.n, 0);
      }
    } finally { db.close(); }
    assert.throws(() => store.previewPurge(coordinator, writer.target, carriers),
      reader ? /purge-file-read-ownership-unresolved/ : /purge-file-write-ownership-unresolved/);
    assert.equal(store.purgeStatus(coordinator), null);
    assert.equal(readFileSync(path, 'utf8'), 'Cobalt');
  } finally { store.close(); }
});

for (const scenario of ['independent overwrite', 'unwitnessed readback', 'interrupted readback', 'same-byte mapped overwrite', 'unsettled writer']) test(`after writer ledger redaction: ${scenario}`, { skip: process.platform !== 'win32' }, async t => {
  const sandbox = createSandbox(), root = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-retained-file-')));
  t.after(() => { rmSync(sandbox.root, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const operate = (mode: string) => worker(sandbox.root, 'apps/cli/test/support/backup-file-worker.ts', root, 'approved', 'Current result', mode);
  if (scenario === 'independent overwrite') operate('');
  const writer = operate('queued');
  const target = worker(sandbox.root, 'apps/cli/test/support/purge-worker.ts', 'project-output', 'qualified');
  const first = startCli(['purge', '--sandbox', sandbox.root, '--record', writer.queuedRecord]);
  try {
    const preview = await first.waitFor('purge-preview'); await sendCommand(first, String(preview.phrase), 'purge-result');
    assert.equal((await sendCommand(first, 'cleanup', 'purge-result')).status, 'controlled-complete');
  } finally { first.child.stdin.end(); await first.exit; }
  if (scenario === 'unsettled writer') {
    operate('unsettled-write');
    assert.throws(() => operate('later-read'), /request-recovery-required/);
    const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM file_version_reads').get()!.n, 0);
    } finally { db.close(); }
    return;
  }
  if (scenario === 'same-byte mapped overwrite') {
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const mapped = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      $map = [IO.MemoryMappedFiles.MemoryMappedFile]::CreateFromFile($env:EULER_TEST_OUTPUT, [IO.FileMode]::Open)
      try {
        $view = $map.CreateViewAccessor()
        try { $view.Write([long]0, $view.ReadByte(0)) } finally { $view.Dispose() }
      } finally { $map.Dispose() }`], { encoding: 'utf8', env: { ...process.env, EULER_TEST_OUTPUT: join(root, 'result.md') } });
    assert.equal(mapped.status, 0, mapped.stderr);
  }
  const readback = scenario !== 'independent overwrite' && operate(scenario === 'interrupted readback' ? 'interrupted-read' : 'read').readback;
  const store = openMaintenanceStore(sandbox), coordinator = randomUUID();
  try {
    store.beginMaintenance(coordinator); assert.ok(store.acquireMaintenance(coordinator).acquired);
    const carriers = readPurgeCarriers(sandbox, store, coordinator);
    if (scenario === 'independent overwrite') {
      assert.throws(() => store.previewPurge(coordinator, target.recordId, carriers), /purge-file-write-ownership-unresolved/);
    } else {
      assert.ok(readback);
      const delivery = carriers.flatMap(c => c.entries).find(e => e.source?.locator === readback.locator && e.hash === readback.hash);
      assert.ok(delivery);
      const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
      try {
        assert.equal(db.prepare('SELECT 1 FROM file_version_reads WHERE event_id=? AND session_id=?').get(readback.eventId, readback.binding.sessionId), undefined);
      } finally { db.close(); }
      assert.throws(() => store.previewPurge(coordinator, target.recordId, carriers), /purge-file-read-ownership-unresolved/);
    }
    assert.equal(store.purgeStatus(coordinator), null);
    assert.equal(readFileSync(join(root, 'result.md'), 'utf8'), 'Current result');
  } finally { store.close(); }
});

test('restore keeps a later successful registration without completing the snapshot-time pending call', { skip: process.platform !== 'win32' }, () => {
  const sandbox = createSandbox(), root = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-pending-file-')));
  try {
    const path = join(root, 'result.md'), content = 'Pending full write';
    const writer = worker(sandbox.root, 'apps/cli/test/support/backup-file-worker.ts', root, 'approved', content, 'snapshot-pending');
    const restore = spawnSync(process.execPath, ['apps/cli/src/main.ts', 'restore-snapshot', '--sandbox', sandbox.root, '--snapshot', writer.snapshotId], { encoding: 'utf8' });
    assert.equal(restore.status, 0, restore.stdout + restore.stderr);
    const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
    try {
      const events = db.prepare("SELECT json_extract(payload,'$.event.kind') AS kind FROM request_events WHERE run_id=?").all(writer.runId).map(r => r.kind);
      assert.ok(events.includes('file-prepared')); assert.ok(!events.includes('tool-started')); assert.ok(!events.includes('tool-result'));
    } finally { db.close(); }
    const store = openMaintenanceStore(sandbox);
    try { assert.deepEqual(store.maintenanceStatus().controlledFiles.filter(f => f.path === path), writer.controlledFiles); }
    finally { store.close(); }
    assert.equal(readFileSync(path, 'utf8'), content);
  } finally { rmSync(sandbox.root, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); }
});

test('a restored pending prefix cannot order two full writes for deletion', { skip: process.platform !== 'win32' }, () => {
  const sandbox = createSandbox(), root = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-unknown-write-')));
  try {
    const path = join(root, 'result.md');
    worker(sandbox.root, 'apps/cli/test/support/backup-file-worker.ts', root, 'approved', 'First');
    const target = worker(sandbox.root, 'apps/cli/test/support/purge-worker.ts', 'project-output', 'qualified');
    const later = worker(sandbox.root, 'apps/cli/test/support/backup-file-worker.ts', root, 'approved', 'Second', 'snapshot-pending');
    const restore = spawnSync(process.execPath, ['apps/cli/src/main.ts', 'restore-snapshot', '--sandbox', sandbox.root, '--snapshot', later.snapshotId], { encoding: 'utf8' });
    assert.equal(restore.status, 0, restore.stdout + restore.stderr);
    const store = openMaintenanceStore(sandbox), coordinator = randomUUID();
    try {
      store.beginMaintenance(coordinator); assert.ok(store.acquireMaintenance(coordinator).acquired);
      const carriers = readPurgeCarriers(sandbox, store, coordinator);
      assert.throws(() => store.previewPurge(coordinator, target.recordId, carriers), /purge-file-write-ownership-unresolved/);
      assert.equal(store.purgeStatus(coordinator), null); assert.equal(readFileSync(path, 'utf8'), 'First');
      assert.equal(store.maintenanceStatus().controlledFiles.filter(f => f.path === path).length, 2);
    } finally { store.close(); }
  } finally { rmSync(sandbox.root, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); }
});

test('legacy committed whole-file cleanup reconciles absence but never unlinks a present file', { skip: process.platform !== 'win32' }, t => {
  const sandbox = createSandbox(), root = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-legacy-cleanup-')));
  t.after(() => { rmSync(sandbox.root, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const writer = worker(sandbox.root, 'apps/cli/test/support/backup-file-worker.ts', root, 'approved', 'Cobalt', 'queued');
  const store = openMaintenanceStore(sandbox), coordinator = randomUUID();
  let selected;
  try {
    store.beginMaintenance(coordinator); assert.ok(store.acquireMaintenance(coordinator).acquired);
    const carriers = readPurgeCarriers(sandbox, store, coordinator);
    const preview = store.previewPurge(coordinator, writer.queuedRecord, carriers);
    store.acknowledgePurgePresentation(coordinator, preview.token, preview.digest);
    store.commitPurge(coordinator, store.receivePurgeInput(coordinator, preview.phrase), preview.token, carriers);
    const carrier = carriers.find(c => c.role === 'project-output')!;
    selected = { ...carrier, entries: carrier.entries.map(({ id, hash }) => ({ id, hash })) };
  } finally { store.close(); }
  // Restore the old post-commit shape: registrations were retired, selection is still pending.
  const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
  try {
    db.function('euler_purge_writer', () => 1);
    db.function('euler_store_writer', () => 1);
    db.exec('DELETE FROM controlled_file_writes; DELETE FROM file_versions');
    const row = db.prepare("SELECT continuation FROM pending_operations WHERE state='cleaning'").get()!;
    const continuation: PurgeContinuation = JSON.parse(String(row.continuation));
    continuation.carriers.push(selected);
    const bytes = JSON.stringify(continuation);
    const guard = db.prepare("SELECT sql FROM sqlite_schema WHERE name='guarded_cleanup_set'").get()!;
    db.exec('DROP TRIGGER guarded_cleanup_set');
    db.prepare("UPDATE pending_operations SET continuation=?,continuation_hash=?,cleanup_set_hash=? WHERE state='cleaning'")
      .run(bytes, sha256(bytes), sha256(bytes));
    db.exec(String(guard.sql));
  } finally { db.close(); }
  const resumed = openMaintenanceStore(sandbox), path = selected.file.path;
  try {
    writeFileSync(path, 'Cobalt', { flag: 'r+' });
    resumed.beginMaintenance(coordinator); assert.ok(resumed.acquireMaintenance(coordinator).acquired);
    const unexpected = (): never => assert.fail('ordinary cleanup must never call the resource owner');
    for (let retry = 0; retry < 2; retry++)
      assert.throws(() => resumed.cleanupPurgeOutputs(coordinator, unexpected), /purge-file-write-ownership-unresolved/);
    assert.equal(resumed.purgeStatus(coordinator)?.output.completed, 0);
    assert.ok(resumed.purgeStatus(coordinator)?.failures.some(f => f.stage === 'output'));
    const owner = new WindowsFileRoot(selected.output!.root);
    try { assert.throws(() => owner.purge(selected), /purge-file-write-ownership-unresolved/); } finally { owner.close(); }
    assert.equal(readFileSync(path, 'utf8'), 'Cobalt');
    rmSync(path); // External absence satisfies the postcondition without a second effect.
    assert.equal(resumed.cleanupPurgeOutputs(coordinator, unexpected).output.status, 'complete');
    writeFileSync(path, 'Replacement');
    assert.throws(() => resumed.cleanupPurgeOutputs(coordinator, unexpected), /purge-output-postcondition-failed|maintenance-residuals-or-participants/);
    assert.equal(readFileSync(path, 'utf8'), 'Replacement');
  } finally { resumed.close(); }
});

test('a rejected file write still contributes its archived presentation to the approved source closure', {
  skip: process.platform !== 'win32',
}, () => {
  const f = setup(1, 'rejected');
  try {
    assert.equal(existsSync(join(f.root, 'result.md')), false);
    const presentations = f.carriers.filter(carrier => carrier.role === 'source').flatMap(carrier => carrier.entries)
      .filter(entry => entry.content?.startsWith('{"kind":"file-presentation"'));
    assert.equal(presentations.length, 1);
    const selected = f.preview.manifest.carriers.filter(carrier => carrier.role === 'source').flatMap(carrier => carrier.entries);
    for (const presentation of presentations) assert.ok(selected.some(entry => entry.id === presentation.id));
  } finally { f.close(); }
});
