import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { API_VERSION, assemblyIdentityHash } from '@euler/core';
import { createSandbox } from '../src/sandbox.ts';
import { openProbe } from '../src/probe.ts';

test('an invalid terminal value cannot settle a run even through an untyped caller', t => {
  const sandbox = createSandbox(), probe = openProbe(sandbox);
  t.after(() => { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); });
  const { store, activity, session } = probe;
  store.appendAgentEvent(activity, session.runId, {
    kind: 'opened', route: { provider: 'fake', model: 'controlled', route: 'fixture', authNamespace: 'synthetic' },
  });
  assert.throws(() => store.appendAgentEvent(activity, session.runId,
    { kind: 'terminal', terminal: null as never }), /invalid-run-terminal/);
  assert.equal(store.agentStatus(activity, session.runId).terminal, null);
});

test('a changed authorization mode cannot be used as a valid request receipt', t => {
  const sandbox = createSandbox(), probe = openProbe(sandbox);
  const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
  t.after(() => { db.close(); probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); });
  db.function('euler_store_writer', () => 1);
  db.exec('DROP TRIGGER immutable_request_events_update');
  const runId = probe.session.runId;
  assert.equal(db.prepare('UPDATE request_events SET guidance_only=1 WHERE run_id=? AND seq=1').run(runId).changes, 1);
  assert.throws(() => probe.store.requestStatus(probe.activity, runId), /ledger-evidence-gap/);
  assert.equal(probe.transport.count, 0);
});

for (const column of ['input_tokens', 'output_tokens', 'finish_reason']) test(`a changed typed ${column} cannot settle an attempt`, t => {
  const sandbox = createSandbox(), probe = openProbe(sandbox);
  const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
  t.after(() => { db.close(); probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); });
  const { attemptId } = probe.session.dispatch(probe.session.prepare(randomUUID(), 'count'));
  db.function('euler_store_writer', () => 1);
  db.exec('DROP TRIGGER immutable_request_events_update');
  assert.equal(db.prepare(`UPDATE request_events SET ${column}=? WHERE kind='model/request-attempt-finished@v1' AND attempt_id=?`)
    .run(column === 'finish_reason' ? 'end' : 42, attemptId).changes, 1);
  assert.throws(() => probe.store.requestStatus(probe.activity, probe.session.runId), /ledger-evidence-gap/);
});

for (const resign of [false, true]) test(`canonical assembly damage blocks status and admission (resign=${resign})`, () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const turn = probe.session.prepare(sandbox.fixture.eventId, sandbox.fixture.text);
    const assembly = probe.store.requestStatus(probe.activity, probe.session.runId).assemblies[0]!;
    const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
    // Forensic corruption fixture: impersonate the writer solely to damage a
    // disposable row; normal external connections cannot execute this update.
    db.function('euler_store_writer', () => 1);
    try {
      db.prepare('UPDATE request_assemblies SET model=?,identity_hash=? WHERE assembly_id=?')
        .run('tampered-model', resign ? assemblyIdentityHash({ ...assembly, model: 'tampered-model' }) : assembly.identityHash, assembly.assemblyId);
      assert.throws(() => probe.store.requestStatus(probe.activity, probe.session.runId), /ledger-evidence-gap/);
      assert.throws(() => probe.session.dispatch(turn), /ledger-evidence-gap/);
      assert.equal(probe.transport.count, 0);
    } finally {
      db.prepare('UPDATE request_assemblies SET model=?,identity_hash=? WHERE assembly_id=?')
        .run(assembly.model, assembly.identityHash, assembly.assemblyId);
      db.close();
    }
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

for (const kind of ['session', 'maintenance'] as const) for (const admitted of [false, true]) test(`maintenance fences ${kind} request activity before/after admission (admitted=${admitted})`, () => {
  const sandbox = createSandbox();
  const ownerId = randomUUID();
  const probe = openProbe(sandbox, undefined, kind === 'maintenance' ? { kind, id: ownerId, authorizationId: ownerId } : undefined);
  try {
    const turn = probe.session.prepare(sandbox.fixture.eventId, sandbox.fixture.text);
    const input = { runId: probe.session.runId, assemblyId: turn.assemblyId, payloadHash: turn.payloadHash,
      byteLength: Buffer.byteLength(turn.payload), adapterVersion: API_VERSION };
    const attempt = admitted ? probe.store.startRequestAttempt(probe.activity, input) : null;
    const coordinator = randomUUID();
    probe.store.beginMaintenance(coordinator);
    if (attempt) assert.throws(() => probe.store.finishRequestAttempt(probe.activity,
      { attemptId: attempt.attemptId, outcome: 'received' }), /admission-closed/);
    else assert.throws(() => probe.store.startRequestAttempt(probe.activity, input), /admission-closed/);
    assert.equal(probe.transport.count, 0);
    probe.store.cancelMaintenance(coordinator);
    assert.throws(() => probe.store.register(), /stale-runtime-incarnation/);
    const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
    try {
      const attempts = db.prepare('SELECT outcome FROM request_attempts WHERE run_id=?').all(input.runId);
      assert.equal(attempts.length, admitted ? 1 : 0);
      if (attempt) assert.equal(attempts[0]!.outcome, 'unknown-sent');
    } finally { db.close(); }
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});
