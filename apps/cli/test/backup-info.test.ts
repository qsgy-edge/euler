import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { sha256 } from '@euler/core';
import { createSandbox } from '../src/sandbox.ts';
import { runBackupCli } from './support/backup-cli.ts';

function rejectionRecord(stderr: string) {
  const record = stderr.split('\n').find(line => line.startsWith('{"event":"restore-gate-rejected"'));
  return record ? JSON.parse(record) : undefined;
}

function failureSummary(result: ReturnType<typeof runBackupCli>) {
  const reason = result.events.find(event => event.event === 'error')?.reason;
  return JSON.stringify({ pid: result.pid, status: result.status, signal: result.signal, error: result.error?.name,
    reason: typeof reason === 'string' && /^[a-z0-9-]+$/.test(reason) ? reason : undefined,
    gate: rejectionRecord(result.stderr) });
}

function recoveryState(root: string) {
  const db = new DatabaseSync(join(root, 'probe.sqlite'), { readOnly: true });
  try {
    return { fence: db.prepare('SELECT state,epoch FROM owner_fences').get(),
      restores: db.prepare(`SELECT operation_id,state,EXISTS(SELECT 1 FROM store_recovery_events e
        WHERE e.operation_id=r.operation_id) AS installed FROM store_restores r`).all(),
      infoHash: sha256(readFileSync(join(root, 'owner-info.jsonl'))) };
  } finally { db.close(); }
}

test('recovery restores delivered Info and read state while preserving post-snapshot Info only in the original copy', () => {
  const sandbox = createSandbox();
  const exited: { command: string; pid: number }[] = [];
  function cli(command: string, args: string[] = [], input?: string) {
    const result = runBackupCli(sandbox.root, command, args, input);
    assert.equal(result.status, 0, failureSummary(result));
    exited.push({ command, pid: result.pid });
    return result.events;
  }
  try {
    const seeded = cli('remember', [], '记住偏好：包管理器使用 pnpm\n记住决定：本项目使用 SQLite WAL\nstop\n');
    const batches = seeded.filter(event => event.event === 'remember-result' && event.status === 'activated');
    assert.equal(batches.length, 2);
    assert.equal(cli('info', ['--batch', batches[0].batchId]).find(event => event.event === 'info-read').read, 'read');
    const snapshot = cli('backup').find(event => event.event === 'backup-result').snapshot;
    const info = snapshot.files.find((file: { role: string }) => file.role === 'owner-info');
    const before = readFileSync(info.source.path, 'utf8');
    assert.equal(before.trim().split('\n').length, 3);
    cli('info', ['--batch', batches[1].batchId]);
    const later = cli('remember', [], '记住偏好：测试使用独立目录\nstop\n')
      .find(event => event.event === 'remember-result' && event.status === 'activated');
    assert.ok(later.batchId);
    const after = readFileSync(info.source.path, 'utf8');
    const restore = runBackupCli(sandbox.root, 'restore-snapshot', ['--snapshot', snapshot.id]);
    if (restore.status !== 0) {
      let state;
      try { state = recoveryState(sandbox.root); }
      catch (error) { state = { unavailable: (error as NodeJS.ErrnoException).code ?? 'unknown' }; }
      console.error(JSON.stringify({ event: 'info-restore-failed', pid: restore.pid, exited, state,
        snapshotInfoHash: sha256(before), preRestoreInfoHash: sha256(after) }));
    }
    assert.equal(restore.status, 0, failureSummary(restore));
    const restored = restore.events.find(event => event.event === 'snapshot-restored');
    assert.equal(readFileSync(info.source.path, 'utf8'), before);
    const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
    try {
      const plan = JSON.parse(String(db.prepare('SELECT payload FROM store_restores WHERE operation_id=?').get(restored.receipt.operationId)!.payload));
      const original = plan.originals.find((file: { role: string }) => file.role === 'owner-info');
      assert.equal(readFileSync(join(plan.original.path, original.name), 'utf8'), after);
      assert.equal(db.prepare('SELECT count(*) AS n FROM activation_batches').get()!.n, 2);
      assert.equal(db.prepare('SELECT 1 FROM activation_batches WHERE batch_id=?').get(later.batchId), undefined);
    } finally { db.close(); }
    const listed = cli('info').find(event => event.event === 'info-list');
    assert.deepEqual([listed.pending, listed.unread], [0, 1]);
    const rejected = runBackupCli(sandbox.root, 'run');
    assert.equal(rejected.status, 1);
    assert.equal(rejected.events.find(event => event.event === 'error').reason, 'recovered-stream-blocked');
    assert.equal(cli('recovery-new-session').find(event => event.event === 'recovery-new-session').receipt.outcome, 'received');
    assert.equal(readFileSync(info.source.path, 'utf8'), before);
  } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('a rejected restore reports the entry blocker without exposing or removing the residual', t => {
  const { root } = createSandbox();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const backup = runBackupCli(root, 'backup');
  assert.equal(backup.status, 0, failureSummary(backup));
  const snapshot = backup.events.find(event => event.event === 'backup-result').snapshot;
  const name = 'unregistered-synthetic-copy';
  writeFileSync(join(root, name), 'unregistered body');
  const rejected = runBackupCli(root, 'restore-snapshot', ['--snapshot', snapshot.id]);
  assert.equal(rejected.status, 1);
  assert.equal(rejected.events.find(event => event.event === 'error').reason, 'maintenance-residuals-or-participants');
  const record = failureSummary(rejected);
  const { gate } = JSON.parse(record);
  assert.ok(gate, record);
  assert.equal(gate.phase, 'entry');
  assert.equal(gate.pid, rejected.pid);
  assert.ok(gate.residuals.some((item: { pathHash: string; state: string }) =>
    item.pathHash === sha256(name) && item.state === 'unexpected'));
  assert.doesNotMatch(record, /unregistered-synthetic-copy|unregistered body|euler-t01-/);
  assert.equal(readFileSync(join(root, name), 'utf8'), 'unregistered body');
});

test('a release rejection reports the installed snapshot before the sandbox is removed', t => {
  const { root } = createSandbox();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const backup = runBackupCli(root, 'backup');
  assert.equal(backup.status, 0, failureSummary(backup));
  const snapshot = backup.events.find(event => event.event === 'backup-result').snapshot;
  const rejected = spawnSync(process.execPath, ['apps/cli/test/support/backup-worker.ts', root,
    'restore-release-residual', snapshot.id], { encoding: 'utf8' });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /maintenance-residuals-or-participants/);
  const gate = rejectionRecord(rejected.stderr);
  assert.equal(gate?.phase, 'release');
  assert.ok(gate.residuals.some((item: { pathHash: string }) => item.pathHash === sha256('release-residual')));
  const state = recoveryState(root);
  assert.equal(state.fence?.state, 'exclusive');
  assert.equal(state.restores[0]?.state, 'prepared');
  assert.equal(state.restores[0]?.installed, 1);
});
