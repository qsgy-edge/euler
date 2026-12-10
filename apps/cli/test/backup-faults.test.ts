import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createSandbox, createSessionSandbox } from '../src/sandbox.ts';
import { openProbe } from '../src/probe.ts';

function child(path: string, args: string[]) {
  const result = spawnSync(process.execPath, [path, ...args], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.error, undefined);
  const events = result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { ...result, events };
}
function cli(root: string, command: string, ...args: string[]) {
  const result = child('apps/cli/src/main.ts', [command, '--sandbox', root, ...args]);
  assert.equal(result.status, 0, JSON.stringify(result.events) + result.stderr);
  return result.events;
}
for (const when of ['before', 'after']) test(`a ${when}-snapshot unknown job stays unknown or explicitly missing and never resends`, () => {
  const sandbox = createSandbox();
  try {
    let snapshot: { id: string };
    if (when === 'after') snapshot = cli(sandbox.root, 'backup').find(e => e.event === 'backup-result').snapshot;
    const work = child('apps/cli/test/support/backup-worker.ts', [sandbox.root, 'unknown']);
    assert.equal(work.status, 0, work.stderr);
    const ids = work.events[0]!;
    if (when === 'before') snapshot = cli(sandbox.root, 'backup').find(e => e.event === 'backup-result').snapshot;
    const restored = cli(sandbox.root, 'restore-snapshot', '--snapshot', snapshot!.id).find(e => e.event === 'snapshot-restored');
    const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT count(*) AS n FROM store_recovered_owners WHERE kind='job' AND owner_id=?").get(ids.jobId)!.n, 1);
      const attempt = db.prepare('SELECT outcome FROM request_attempts WHERE attempt_id=?').get(ids.attemptId);
      if (when === 'before') assert.equal(attempt!.outcome, 'unknown-sent'); else assert.equal(attempt, undefined);
      const receipt = JSON.parse(String(db.prepare('SELECT receipt FROM store_recovery_events').get()!.receipt));
      assert.equal(receipt.outcome, 'recovered_with_gap');
      const plan = JSON.parse(String(db.prepare('SELECT payload FROM store_restores').get()!.payload));
      const receiver = plan.originals.find((file: { role: string }) => file.role === 'receiver');
      assert.ok(readFileSync(join(restored.original.path, receiver.name), 'utf8').includes(ids.attemptId));
    } finally { db.close(); }
    cli(sandbox.root, 'recovery-new-session');
    if (when === 'before') {
      const observer = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
      try {
        const owner = { kind: 'job' as const, id: ids.jobId, authorizationId: ids.jobId };
        const status = observer.store.requestStatus(observer.activity, ids.runId, owner);
        assert.equal(status.recovery?.operationId, restored.receipt.operationId);
        assert.equal(status.attempts[0]?.outcome, 'unknown-sent');
        assert.throws(() => observer.store.register(owner), /recovered-stream-blocked/);
        assert.equal(observer.transport.count, 0);
      } finally { observer.close(); }
    }
  } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
});

function maintain(root: string, session: string | null, ...commands: string[]) {
  const result = spawnSync(process.execPath, ['apps/cli/src/main.ts', 'maintain', '--sandbox', root,
    ...(session ? ['--session', session] : [])], {
    encoding: 'utf8', timeout: 15000, input: [...commands, ''].join('\n'),
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return result.stdout.trim().split('\n').map(line => JSON.parse(line));
}

test('only an explicit maintenance seal closes the selected recovered worker request', t => {
  const sandbox = createSandbox();
  t.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const work = child('apps/cli/test/support/backup-worker.ts', [sandbox.root, 'unknown', 'with-sibling']);
  assert.equal(work.status, 0, work.stderr);
  const target = work.events[0]!;
  const command = 'seal-recovered ' + target.runId;
  assert.ok(maintain(sandbox.root, target.sessionId, command, 'release').some(e => e.event === 'maintenance-seal-denied' && e.reason === 'recovered-worker-required'));
  const snapshot = cli(sandbox.root, 'backup').find(e => e.event === 'backup-result').snapshot;
  const restored = cli(sandbox.root, 'restore-snapshot', '--snapshot', snapshot.id).find(e => e.event === 'snapshot-restored');
  const receiver = join(sandbox.root, 'counting-receiver.jsonl'), before = readFileSync(receiver);
  const scoped = child('apps/cli/src/main.ts', ['request-seal', '--sandbox', sandbox.root, '--request', target.runId]);
  assert.notEqual(scoped.status, 0);
  assert.ok(maintain(sandbox.root, null, command).some(e => e.event === 'maintenance-seal-denied' && e.reason === 'request-scope-mismatch'));
  assert.ok(maintain(sandbox.root, target.sessionId, command, 'release').some(e => e.event === 'maintenance-seal-denied' && e.reason === 'request-scope-mismatch'));
  const events = maintain(sandbox.root, target.sessionId, command, command, 'release');
  assert.deepEqual(events.filter(e => e.event === 'maintenance-request-sealed').map(e => e.runId), [target.runId, target.runId]);
  const observer = openProbe(sandbox, undefined, undefined, target.binding, undefined, true);
  try {
    const owner = { kind: 'job' as const, id: target.jobId, authorizationId: target.jobId };
    const status = observer.store.requestStatus(observer.activity, target.runId, owner);
    assert.equal(status.sealed, true);
    const seals = status.events.filter(e => e.kind === 'run-sealed');
    assert.equal(seals.length, 1);
    assert.equal(seals[0]!.activityId, events.find(e => e.event === 'maintenance-exclusive').fence.coordinator_activity);
    assert.equal(status.attempts.length, 1);
    assert.equal(status.attempts[0]?.attemptId, target.attemptId);
    assert.equal(status.attempts[0]?.outcome, 'unknown-sent');
    assert.equal(status.recovery?.operationId, restored.receipt.operationId);
    assert.equal(observer.store.requestStatus(observer.activity, target.siblingRunId, owner).sealed, false);
    assert.throws(() => observer.store.register(owner), /recovered-stream-blocked/);
    assert.deepEqual(readFileSync(receiver), before);
  } finally { observer.close(); }
});

test('a maintenance seal needs a bound project even for a recovered unbound worker', t => {
  const sandbox = createSessionSandbox(randomUUID(), randomUUID());
  t.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const work = child('apps/cli/test/support/backup-worker.ts', [sandbox.root, 'unknown']);
  assert.equal(work.status, 0, JSON.stringify(work.events) + work.stderr);
  const target = work.events[0]!;
  const snapshot = cli(sandbox.root, 'backup').find(e => e.event === 'backup-result').snapshot;
  cli(sandbox.root, 'restore-snapshot', '--snapshot', snapshot.id);
  const denied = maintain(sandbox.root, null, 'seal-recovered ' + target.runId, 'release');
  assert.ok(denied.some(e => e.event === 'maintenance-seal-denied' && e.reason === 'project-unbound'));
  const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT state FROM request_runs WHERE run_id=?').get(target.runId)?.state, 'authorized');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM request_events WHERE run_id=? AND kind='run-sealed'").get(target.runId)?.n, 0);
  } finally { db.close(); }
});

test('damaged canonical history blocks a recovered worker seal and marks the store unhealthy', t => {
  const sandbox = createSandbox();
  t.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const work = child('apps/cli/test/support/backup-worker.ts', [sandbox.root, 'unknown', 'with-sibling']);
  assert.equal(work.status, 0, work.stderr);
  const target = work.events[0]!;
  const snapshot = cli(sandbox.root, 'backup').find(e => e.event === 'backup-result').snapshot;
  cli(sandbox.root, 'restore-snapshot', '--snapshot', snapshot.id);
  const archive = join(sandbox.root, 'session-' + target.sessionId + '.jsonl');
  const original = readFileSync(archive, 'utf8');
  const changed = original.replace('A post-snapshot synthetic request', 'B post-snapshot synthetic request');
  assert.notEqual(changed, original);
  writeFileSync(archive, changed);
  const denied = maintain(sandbox.root, target.sessionId, 'seal-recovered ' + target.siblingRunId);
  assert.ok(denied.some(e => e.event === 'maintenance-seal-denied'));
  const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT health FROM owner_fences').get()?.health, 'failed', JSON.stringify(denied.map(e => [e.event, e.reason])));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM request_events WHERE run_id=? AND kind='run-sealed'").get(target.siblingRunId)?.n, 0);
  } finally { db.close(); }
});

test('explicit sealing preserves an unfinished recovered session attempt', t => {
  const sandbox = createSandbox();
  t.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const pending = child('apps/cli/test/support/backup-worker.ts', [sandbox.root, 'unknown-session']);
  assert.equal(pending.status, 0, pending.stderr);
  const { runId } = pending.events[0]!;
  const snapshot = cli(sandbox.root, 'backup').find(e => e.event === 'backup-result').snapshot;
  cli(sandbox.root, 'restore-snapshot', '--snapshot', snapshot.id);
  const before = cli(sandbox.root, 'request-status', '--request', runId).find(e => e.event === 'request-status');
  assert.equal(before.sealed, false);
  assert.equal(before.attempts[0].outcome, 'unknown-sent');
  for (let call = 0; call < 2; call++) {
    const after = cli(sandbox.root, 'request-seal', '--request', runId).find(e => e.event === 'request-status');
    assert.equal(after.sealed, true);
    assert.equal(after.events.filter((e: { kind: string }) => e.kind === 'run-sealed').length, 1);
    assert.deepEqual(after.attempts, before.attempts);
    assert.deepEqual(after.recovery, before.recovery);
  }
});

for (const point of ['carrier', 'database']) test(`a real process interrupted during ${point} restore resumes the same operation`, () => {
  const sandbox = createSandbox();
  try {
    cli(sandbox.root, 'run');
    const snapshot = cli(sandbox.root, 'backup').find(e => e.event === 'backup-result').snapshot;
    const interrupted = child('apps/cli/test/support/backup-worker.ts', [sandbox.root, 'restore-crash', point]);
    assert.ok(interrupted.signal === 'SIGKILL' || interrupted.status !== 0);
    assert.doesNotMatch(interrupted.stderr, /Error:|ERR_/);
    assert.equal(interrupted.events[0]!.point, point);
    const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
    let operationId: string;
    try {
      const pending = db.prepare("SELECT operation_id FROM store_restores WHERE state='prepared'").get(); assert.ok(pending);
      operationId = String(pending.operation_id);
      assert.notEqual(db.prepare('SELECT state FROM owner_fences').get()!.state, 'open');
    } finally { db.close(); }
    const resumed = cli(sandbox.root, 'restore-snapshot', '--snapshot', snapshot.id).find(e => e.event === 'snapshot-restored');
    assert.equal(resumed.receipt.operationId, operationId);
    cli(sandbox.root, 'recovery-new-session');
  } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('a malformed late archive is retained without read permission during restore', () => {
  const sandbox = createSandbox();
  try {
    const snapshot = cli(sandbox.root, 'backup').find(e => e.event === 'backup-result').snapshot;
    const seeded = child('apps/cli/test/support/purge-recovered-source-worker.ts', [sandbox.root, '{}']);
    assert.equal(seeded.status, 0, seeded.stderr);
    const { binding, source } = seeded.events[0];
    const bytes = Buffer.from([0xff, 0xfe]);
    writeFileSync(source.path, bytes);
    const restored = cli(sandbox.root, 'restore-snapshot', '--snapshot', snapshot.id).find(e => e.event === 'snapshot-restored');
    assert.deepEqual(readFileSync(source.path), bytes);
    const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
    try {
      const id = restored.receipt.operationId;
      assert.equal(db.prepare('SELECT prefix_key FROM store_recovery_sessions WHERE operation_id=? AND session_id=?').get(id, binding.sessionId)!.prefix_key, null);
      assert.equal(db.prepare('SELECT 1 FROM store_recovery_reads WHERE operation_id=? AND session_id=?').get(id, binding.sessionId), undefined);
    } finally { db.close(); }
    cli(sandbox.root, 'recovery-new-session');
  } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('resuming an approved original cleanup does not strand a later restore', () => {
  const sandbox = createSandbox();
  try {
    const snapshot = cli(sandbox.root, 'backup').find(e => e.event === 'backup-result').snapshot;
    const first = cli(sandbox.root, 'restore-snapshot', '--snapshot', snapshot.id).find(e => e.event === 'snapshot-restored');
    const interrupted = child('apps/cli/test/support/backup-worker.ts', [sandbox.root, 'discard-recovery', first.receipt.operationId, 'after']);
    assert.equal(interrupted.events[0]?.point, 'snapshot-cleanup-after');
    const second = cli(sandbox.root, 'restore-snapshot', '--snapshot', snapshot.id).find(e => e.event === 'snapshot-restored');
    assert.notEqual(second.receipt.operationId, first.receipt.operationId);
    assert.equal(existsSync(first.original.path), false);
    cli(sandbox.root, 'recovery-new-session');
  } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('prepared restore with a missing receiver original stops before replacing live evidence', () => {
  const sandbox = createSandbox();
  try {
    cli(sandbox.root, 'run');
    const snapshot = cli(sandbox.root, 'backup').find(e => e.event === 'backup-result').snapshot;
    const later = child('apps/cli/test/support/backup-worker.ts', [sandbox.root, 'unknown']);
    assert.equal(later.status, 0, later.stderr);
    const interrupted = child('apps/cli/test/support/backup-worker.ts', [sandbox.root, 'restore-crash', 'carrier']);
    assert.equal(interrupted.events[0]?.point, 'carrier');
    const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
    let plan;
    try { plan = JSON.parse(String(db.prepare("SELECT payload FROM store_restores WHERE state='prepared'").get()!.payload)); }
    finally { db.close(); }
    const receiver = plan.originals.find((file: { role: string }) => file.role === 'receiver');
    const before = readFileSync(receiver.source.path);
    assert.ok(before.toString().includes(later.events[0].attemptId));
    rmSync(join(plan.original.path, receiver.name));
    const resumed = child('apps/cli/src/main.ts', ['restore-snapshot', '--sandbox', sandbox.root, '--snapshot', snapshot.id]);
    assert.equal(resumed.events.some(e => e.event === 'snapshot-restored'), false);
    assert.match(resumed.stdout + resumed.stderr, /snapshot-content-mismatch/);
    assert.deepEqual(readFileSync(receiver.source.path), before);
  } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
});

for (const code of ['ENOSPC', 'EROFS']) test(`${code} stops optional backup without removing history and permits a later verified backup`, () => {
  const sandbox = createSandbox();
  try {
    cli(sandbox.root, 'run');
    const source = readFileSync(join(sandbox.root, 'session.jsonl'));
    const failed = child('apps/cli/test/support/backup-worker.ts', [sandbox.root, 'backup-failure', code]);
    assert.equal(failed.status, 0, failed.stderr); assert.equal(failed.events[0]!.reason, code);
    assert.deepEqual(readFileSync(join(sandbox.root, 'session.jsonl')), source);
    assert.deepEqual(cli(sandbox.root, 'backups').find(e => e.event === 'backups').snapshots, []);
    cli(sandbox.root, 'run');
    const saved = cli(sandbox.root, 'backup').find(e => e.event === 'backup-result').snapshot;
    cli(sandbox.root, 'restore-snapshot', '--snapshot', saved.id);
  } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
});
