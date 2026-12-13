import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { PurgePresentation } from '@euler/core';
import { createSandbox } from '../src/sandbox.ts';
import { openMaintenanceStore } from '../src/backup.ts';
import { readPurgeCarriers } from '../src/purge.ts';
import { startCli } from '../src/process-driver.ts';

function setup(scenario: string) {
  const sandbox = createSandbox();
  if (scenario === 'historian') {
    const historian = spawnSync(process.execPath, ['apps/cli/src/main.ts', 'historian', '--sandbox', sandbox.root], { encoding: 'utf8' });
    assert.equal(historian.status, 0, historian.stderr);
  }
  if (scenario === 'integrity' || scenario === 'budget') {
    const run = spawnSync(process.execPath, ['apps/cli/src/main.ts', 'run', '--sandbox', sandbox.root], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
  }
  const seed = spawnSync(process.execPath, ['apps/cli/test/support/purge-worker.ts', sandbox.root, scenario], { encoding: 'utf8' });
  assert.equal(seed.status, 0, seed.stderr);
  const fixture = JSON.parse(seed.stdout.trim().split('\n').at(-1)!);
  const store = openMaintenanceStore(sandbox), coordinator = randomUUID();
  store.beginMaintenance(coordinator); assert.equal(store.acquireMaintenance(coordinator).acquired, true);
  return { sandbox, fixture, store, coordinator };
}

test('purge rejects a store whose canonical health has failed', () => {
  const { sandbox, fixture, store, coordinator } = setup('separate');
  try {
    const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
    try { db.function('euler_store_writer', () => 1); db.exec("UPDATE owner_fences SET health='failed'"); }
    finally { db.close(); }
    assert.throws(() => store.previewPurge(coordinator, fixture.recordId, readPurgeCarriers(sandbox, store, coordinator)),
      /store-integrity-failed/);
    assert.equal(store.purgeStatus(coordinator), null);
  } finally { store.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

for (const fault of ['stream', 'ledger']) for (const phase of ['preview', 'commit'])
test(`purge checks unrelated ${fault} integrity before ${phase}`, () => {
  const { sandbox, fixture, store, coordinator } = setup('integrity');
  try {
    const carriers = () => readPurgeCarriers(sandbox, store, coordinator);
    const before = carriers().map(carrier => ({ path: carrier.file.path, bytes: readFileSync(carrier.file.path) }));
    const preview = phase === 'commit' ? store.previewPurge(coordinator, fixture.recordId, carriers()) : undefined;
    if (preview) store.acknowledgePurgePresentation(coordinator, preview.token, preview.digest);
    const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
    try {
      db.exec(fault === 'stream' ? 'DROP TRIGGER immutable_execution_events_update; UPDATE execution_events SET seq=seq+1'
        : "DROP TRIGGER immutable_request_events_update; UPDATE request_events SET hash='broken' WHERE seq=1");
    } finally { db.close(); }
    assert.throws(() => preview
      ? store.commitPurge(coordinator, store.receivePurgeInput(coordinator, preview.phrase), preview.token, carriers())
      : store.previewPurge(coordinator, fixture.recordId, carriers()), new RegExp(`${fault}-evidence-gap`));
    assert.equal(store.purgeStatus(coordinator), null);
    assert.equal(store.fence().health, 'failed');
    for (const file of before) assert.deepEqual(readFileSync(file.path), file.bytes);
  } finally { store.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

for (const scenario of ['ambiguous-column', 'ambiguous-ack', 'ambiguous-kind', 'mixed-equal-sources']) test(`purge rejects incomplete ambiguous source identity (${scenario})`, () => {
  const { sandbox, fixture, store, coordinator } = setup(scenario);
  try {
    assert.throws(() => store.previewPurge(coordinator, fixture.recordId, readPurgeCarriers(sandbox, store, coordinator)),
      /purge-unqualified-source-reference/);
    assert.equal(store.purgeStatus(coordinator), null);
    assert.equal(store.cancelPurge(coordinator).status, 'cancelled');
  } finally { store.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

for (const scenario of ['separate', 'shared', 'operations', 'rollback', 'discovery', 'historian', 'identity', 'bracket-text', 'owned-equal-sources']) test(`purge closure follows keys, values and cyclic source references without deleting the independent memory (${scenario})`, () => {
  const { sandbox, fixture, store, coordinator } = setup(scenario);
  try {
    const preview = store.previewPurge(coordinator, fixture.recordId, readPurgeCarriers(sandbox, store, coordinator));
    assert.deepEqual(preview.manifest.records.map(record => record.recordId), [fixture.recordId]);
    const sourceIds = preview.manifest.carriers.filter(carrier => carrier.role === 'source').flatMap(carrier => carrier.entries.map(entry => entry.id));
    for (const source of fixture.related) assert.ok(sourceIds.includes(source.eventId));
    assert.equal(sourceIds.includes(fixture.unrelated.eventId), false);
    if (scenario === 'identity') assert.equal(preview.manifest.carriers.some(carrier =>
      carrier.file.path.endsWith(`session-${fixture.unrelatedBinding.sessionId}.jsonl`)), false);
    if (scenario === 'historian') assert.ok(preview.manifest.database.some(item => item.table === 'compartments' && item.count > 0));
    if (scenario === 'discovery') {
      for (const table of ['source_units', 'evolution_proposals', 'source_query_receipts'])
        assert.ok(preview.manifest.database.some(item => item.table === table && item.count > 0), table);
    }
    if (scenario === 'rollback') assert.ok(fixture.receipts.length > 0);
    if (scenario === 'shared') assert.ok(preview.manifest.database.find(item => item.table === 'memory_events')!.rows.some(row => row.action === 'detach-batch'));
    store.acknowledgePurgePresentation(coordinator, preview.token, preview.digest);
    const beforeSource = readFileSync(join(sandbox.root, 'session.jsonl'));
    const result = store.commitPurge(coordinator, store.receivePurgeInput(coordinator, preview.phrase), preview.token,
      readPurgeCarriers(sandbox, store, coordinator));
    assert.equal(result.status, 'logical-commit');
    assert.deepEqual(readFileSync(join(sandbox.root, 'session.jsonl')), beforeSource);
    assert.equal(store.purgeStatus(coordinator)?.cleanup, 'incomplete');
    assert.throws(() => store.releaseMaintenance(coordinator), /purge-cleanup-incomplete|maintenance-not-exclusive/);
  } finally { store.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('purge removes source-addressable attempt identities while retaining content-free execution outcomes', () => {
  const { sandbox, fixture, store, coordinator } = setup('historian');
  const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
  try {
    const carriers = readPurgeCarriers(sandbox, store, coordinator);
    const preview = store.previewPurge(coordinator, fixture.recordId, carriers);
    const sources = new Set(preview.manifest.carriers.filter(carrier => carrier.role === 'source').flatMap(carrier => carrier.entries.map(entry => entry.id)));
    const attempts = db.prepare('SELECT attempt_id,run_id,outcome FROM request_attempts').all().filter(row => sources.has(String(row.attempt_id)));
    assert.ok(attempts.length > 0);
    const event = db.prepare('SELECT kind,attempt_id,payload FROM request_events WHERE rowid=?');
    const events = preview.manifest.database.find(item => item.table === 'request_events')!.rows
      .map(row => ({ ...row, before: event.get(row.rowid)! }));
    for (const kind of ['agent/event@v1', 'capture/step@v1'])
      assert.ok(events.some(({ before }) => before.kind === kind && before.attempt_id !== null), kind);
    const attemptIds = new Set(attempts.map(row => String(row.attempt_id)));
    const expectedRotated = db.prepare('SELECT rowid, kind, attempt_id FROM request_events').all()
      .filter(row => row.attempt_id !== null && attemptIds.has(String(row.attempt_id))
        && row.kind !== 'agent/event@v1' && row.kind !== 'capture/step@v1')
      .map(row => Number(row.rowid)).sort((a, b) => a - b);
    const previewRotated = events.filter(row => row.action === 'redact-and-rotate-attempt')
      .map(row => row.rowid).sort((a, b) => a - b);
    assert.ok(expectedRotated.length > 0);
    assert.deepEqual(previewRotated, expectedRotated);
    store.acknowledgePurgePresentation(coordinator, preview.token, preview.digest);
    store.commitPurge(coordinator, store.receivePurgeInput(coordinator, preview.phrase), preview.token, carriers);
    for (const { rowid, action, before } of events) {
      const after = event.get(rowid)!;
      if (before.kind === 'agent/event@v1' || before.kind === 'capture/step@v1') {
        assert.equal(action, 'redact-ledger', String(before.kind));
        assert.equal(after.attempt_id, null);
      }
      if (action === 'redact-and-rotate-attempt') {
        assert.ok(before.attempt_id && after.attempt_id);
        assert.notEqual(after.attempt_id, before.attempt_id);
        assert.equal(after.payload, null);
      }
    }
    for (const attempt of attempts) {
      for (const table of ['request_attempts', 'request_events', 'execution_events'])
        assert.equal(db.prepare(`SELECT 1 FROM ${table} WHERE attempt_id=?`).get(attempt.attempt_id!), undefined, table);
      assert.ok(db.prepare('SELECT 1 FROM request_attempts WHERE run_id=? AND outcome=?').get(attempt.run_id!, attempt.outcome!));
    }
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); store.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('a conflict relation expands to both dependent records and presents both before approval', () => {
  const { sandbox, fixture, store, coordinator } = setup('conflict');
  try {
    const carriers = () => readPurgeCarriers(sandbox, store, coordinator);
    const preview = store.previewPurge(coordinator, fixture.recordId, carriers());
    assert.deepEqual(new Set(preview.manifest.records.map(record => record.recordId)), new Set([fixture.recordId, fixture.otherId]));
    for (const table of ['conflict_sets', 'conflict_members']) assert.ok(preview.manifest.database.some(item => item.table === table));
    store.acknowledgePurgePresentation(coordinator, preview.token, preview.digest);
    assert.equal(store.commitPurge(coordinator, store.receivePurgeInput(coordinator, preview.phrase), preview.token, carriers()).status, 'logical-commit');
  } finally { store.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('an active policy containing the other conflict member blocks the entire purge before approval', () => {
  const { sandbox, fixture, store, coordinator } = setup('policy-conflict');
  try {
    assert.throws(() => store.previewPurge(coordinator, fixture.recordId, readPurgeCarriers(sandbox, store, coordinator)),
      /purge-active-owner-policy-replacement-required:2/);
    assert.equal(store.purgeStatus(coordinator), null);
  } finally { store.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('the approved conflict closure can erase a historical policy owned by its second member', () => {
  const { sandbox, fixture, store, coordinator } = setup('policy-conflict-replaced');
  try {
    const carriers = () => readPurgeCarriers(sandbox, store, coordinator);
    const preview = store.previewPurge(coordinator, fixture.recordId, carriers());
    assert.deepEqual(new Set(preview.manifest.records.map(r => r.recordId)), new Set([fixture.recordId, fixture.otherId]));
    assert.deepEqual(preview.manifest.ownerPolicyVersions?.map(p => p.version), [1]);
    store.acknowledgePurgePresentation(coordinator, preview.token, preview.digest);
    assert.equal(store.commitPurge(coordinator, store.receivePurgeInput(coordinator, preview.phrase), preview.token, carriers()).status, 'logical-commit');
  } finally { store.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('an approval received before full presentation and a copied input cannot commit', () => {
  const { sandbox, fixture, store, coordinator } = setup('separate');
  try {
    const carriers = () => readPurgeCarriers(sandbox, store, coordinator);
    const preview = store.previewPurge(coordinator, fixture.recordId, carriers());
    const early = store.receivePurgeInput(coordinator, preview.phrase);
    store.acknowledgePurgePresentation(coordinator, preview.token, preview.digest);
    assert.throws(() => store.commitPurge(coordinator, early, preview.token, carriers()), /exact-live/);
    const live = store.receivePurgeInput(coordinator, preview.phrase);
    assert.throws(() => store.commitPurge(coordinator, { ...live }, preview.token, carriers()), /exact-live/);
    assert.equal(store.purgeStatus(coordinator), null);
    assert.equal(store.cancelPurge(coordinator).status, 'cancelled');
  } finally { store.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

for (const kind of ['backup', 'recovery']) test(`a committed purge can be reconciled after restart with its untouched ${kind} retained for cleanup`, { timeout: 20000 }, async () => {
  const sandbox = createSandbox(), children: ReturnType<typeof startCli>[] = [];
  try {
    const seed = spawnSync(process.execPath, ['apps/cli/test/support/purge-worker.ts', sandbox.root], { encoding: 'utf8' });
    assert.equal(seed.status, 0, seed.stderr);
    const fixture = JSON.parse(seed.stdout.trim().split('\n').at(-1)!);
    const backup = startCli(['backup', '--sandbox', sandbox.root]); children.push(backup);
    assert.equal((await backup.exit).code, 0);
    if (kind === 'recovery') {
      const snapshot = backup.observations.find(item => item.event === 'backup-result')!.snapshot as { id: string };
      const recovery = startCli(['restore-snapshot', '--sandbox', sandbox.root, '--snapshot', snapshot.id]); children.push(recovery);
      assert.equal((await recovery.exit).code, 0, JSON.stringify(recovery.observations));
    }
    const purge = startCli(['purge', '--sandbox', sandbox.root, '--record', fixture.recordId]); children.push(purge);
    const preview = await purge.waitFor('purge-preview') as unknown as PurgePresentation;
    assert.equal(preview.manifest.backups.length, kind === 'recovery' ? 2 : 1);
    const files = preview.manifest.backups.flatMap(item => item.files.map(file => ({ path: file.file.path, bytes: readFileSync(file.file.path) })));
    purge.command(preview.phrase);
    const result = await purge.waitFor('purge-result');
    purge.child.stdin.end(); await purge.exit;
    const resumed = startCli(['purge', '--sandbox', sandbox.root]); children.push(resumed);
    assert.deepEqual((await resumed.waitFor('purge-result')).receipt, result.receipt);
    for (const file of files) assert.deepEqual(readFileSync(file.path), file.bytes);
    resumed.child.stdin.end(); await resumed.exit;
  } finally {
    for (const child of children) {
      if (child.child.exitCode === null && child.child.signalCode === null) child.child.kill();
      await child.exit;
    }
    rmSync(sandbox.root, { recursive: true, force: true });
  }
});

test('a database deletion postcondition failure rolls back the whole logical commit without external deletion', () => {
  const { sandbox, fixture, store, coordinator } = setup('operations');
  const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
  try {
    db.exec("CREATE TRIGGER purge_test_ignore BEFORE DELETE ON memory_records BEGIN SELECT RAISE(IGNORE); END");
    const carriers = () => readPurgeCarriers(sandbox, store, coordinator);
    const preview = store.previewPurge(coordinator, fixture.recordId, carriers());
    store.acknowledgePurgePresentation(coordinator, preview.token, preview.digest);
    const before = carriers().map(carrier => ({ path: carrier.file.path, bytes: readFileSync(carrier.file.path) }));
    assert.throws(() => store.commitPurge(coordinator, store.receivePurgeInput(coordinator, preview.phrase), preview.token, carriers()),
      /purge-database-postcondition-failed/);
    assert.equal(store.purgeStatus(coordinator), null);
    for (const file of before) assert.deepEqual(readFileSync(file.path), file.bytes);
    assert.throws(() => store.commitPurge(coordinator, store.receivePurgeInput(coordinator, preview.phrase), preview.token, carriers()), /exact-live/);
    const again = store.previewPurge(coordinator, fixture.recordId, carriers());
    assert.equal(again.digest, preview.digest);
    assert.notEqual(again.token, preview.token);
    store.cancelPurge(coordinator);
  } finally { db.close(); store.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

for (const schema of ['table', 'column']) test(`an unregistered controlled ${schema} stops logical purge before mutation`, () => {
  const { sandbox, fixture, store, coordinator } = setup('separate');
  const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
  try {
    const carriers = () => readPurgeCarriers(sandbox, store, coordinator);
    const preview = store.previewPurge(coordinator, fixture.recordId, carriers());
    store.acknowledgePurgePresentation(coordinator, preview.token, preview.digest);
    db.exec(schema === 'table' ? 'CREATE TABLE extra_copy(ref TEXT)' : 'ALTER TABLE search_documents ADD COLUMN extra_ref TEXT');
    assert.throws(() => store.commitPurge(coordinator, store.receivePurgeInput(coordinator, preview.phrase), preview.token, carriers()), /purge-unregistered-database/);
    assert.equal(store.purgeStatus(coordinator), null);
    store.cancelPurge(coordinator);
  } finally { db.close(); store.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('a normal runtime explains the independent maintenance entry without opening a purge preview', { timeout: 10000 }, async () => {
  const sandbox = createSandbox(), cli = startCli(['remember', '--sandbox', sandbox.root]);
  try {
    await cli.waitFor('remember-ready');
    cli.command(`purge ${randomUUID()}`);
    const result = await cli.waitFor('purge-maintenance-required');
    assert.ok(Array.isArray(result.command));
    assert.equal(cli.observations.some(item => item.event === 'purge-preview'), false);
    cli.command('stop'); assert.equal((await cli.exit).code, 0);
  } finally {
    if (cli.child.exitCode === null && cli.child.signalCode === null) cli.child.kill();
    await cli.exit;
    rmSync(sandbox.root, { recursive: true, force: true });
  }
});

test('shared budget_hash does not pull an unrelated request_run into purge closure', () => {
  const { sandbox, fixture, store, coordinator } = setup('budget');
  const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
  try {
    const run = db.prepare('SELECT rowid, * FROM request_runs WHERE run_id=?');
    const target = fixture.targetRunId;
    const dispatched = db.prepare('SELECT DISTINCT run_id FROM request_attempts').all();
    assert.equal(dispatched.length, 1);
    const unrelated = dispatched[0]!.run_id!;
    const before = run.get(target)!, other = run.get(unrelated)!;
    assert.notEqual(target, unrelated);
    assert.equal(before.redacted, 0);
    assert.equal(other.redacted, 0);
    assert.ok(before.budget_hash && before.budget_hash === other.budget_hash);
    const carriers = readPurgeCarriers(sandbox, store, coordinator);
    const preview = store.previewPurge(coordinator, fixture.recordId, carriers);
    const selected = preview.manifest.database.find(item => item.table === 'request_runs')!.rows;
    assert.deepEqual(selected.map(row => [row.rowid, row.action]), [[before.rowid, 'redact-ledger']]);
    store.acknowledgePurgePresentation(coordinator, preview.token, preview.digest);
    assert.equal(store.commitPurge(coordinator, store.receivePurgeInput(coordinator, preview.phrase), preview.token, carriers).status, 'logical-commit');
    const redacted = run.get(target)!;
    assert.equal(redacted.redacted, 1);
    for (const field of ['context_limit', 'output_reserve', 'safety_margin', 'max_model_attempts', 'max_tool_calls',
      'max_total_tokens', 'wall_clock_ms', 'tool_timeout_ms', 'budget_hash']) {
      assert.notEqual(before[field], null, field);
      assert.equal(redacted[field], null, field);
    }
    assert.deepEqual(run.get(unrelated), other);
  } finally { db.close(); store.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});
