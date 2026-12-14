import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { API_VERSION, ProbeSession, sha256 } from '@euler/core';
import { bindingOf, createSandbox } from '../src/sandbox.ts';
import { openProbe } from '../src/probe.ts';

// Load the shape of a sealed pre-fix ledger, including its original negative receipt.
for (const local of [true, false]) test(`legacy absence is usable only for a proven counting assembly (local=${local})`, () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const runId = probe.session.runId;
    const turn = probe.session.prepare(sandbox.fixture.eventId, sandbox.fixture.text);
    const localAssembly = probe.store.requestStatus(probe.activity, runId).assemblies[0]!;
    // Both runs have a local assembly: recovery must inspect the attempted one.
    const assembly = local ? localAssembly : probe.store.appendRequestAssembly(probe.activity, {
      ...localAssembly, route: 'http://127.0.0.1/v1', payload: turn.payload,
    });
    if (!local) assert.throws(() => probe.store.startRequestAttempt(probe.activity, { runId, assemblyId: assembly.assemblyId,
      payloadHash: assembly.payloadHash, byteLength: assembly.byteLength, adapterVersion: 'local-counting@1' }), /invalid-attempt/);
    const attempt = probe.store.startRequestAttempt(probe.activity, { runId, assemblyId: assembly.assemblyId,
      payloadHash: assembly.payloadHash, byteLength: assembly.byteLength, adapterVersion: API_VERSION });
    probe.store.sealRequestRun(probe.activity, runId);
    assert.throws(() => probe.store.reconcileRequestAttempt(probe.activity, attempt.attemptId),
      local ? /attempt-owner-still-live/ : /reconciliation-reader-unavailable/);
    const ledger = probe.store.requestStatus(probe.activity, runId);
    const kind = 'model/request-attempt-reconciled@v1';
    const reconciledAt = new Date().toISOString();
    const payload = JSON.stringify({ schema: kind, runId, attemptId: attempt.attemptId, reconciledAt, evidence: {
      runId, attemptId: attempt.attemptId, payloadHash: attempt.payloadHash, byteLength: attempt.byteLength,
      outcome: 'not-received', receiptHash: sha256(readFileSync(join(sandbox.root, 'counting-receiver.jsonl'))),
    } });
    const fixture = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
    try {
      fixture.function('euler_store_writer', () => 1);
      fixture.prepare(`INSERT INTO request_events
        (event_id,run_id,seq,kind,attempt_id,activity_id,created_at,payload,hash,reconciliation)
        VALUES (?,?,?,?,?,?,?,?,?,'not-received')`).run(randomUUID(), runId, ledger.events.length + 1,
        kind, attempt.attemptId, probe.activity.id, reconciledAt, payload, sha256(payload));
    } finally { fixture.close(); }
    const before = probe.store.requestStatus(probe.activity, runId);
    const resume = (acceptDuplicateRisk: boolean) => new ProbeSession(probe.store, probe.activity,
      { version: API_VERSION, binding: bindingOf(sandbox), source: probe.archive, transport: probe.transport },
      undefined, { relatedRunId: runId, acceptDuplicateRisk });
    if (!local) assert.throws(() => resume(false), /duplicate-risk-approval-required/);
    const successor = resume(!local);
    assert.equal(probe.store.requestStatus(probe.activity, successor.runId).run.relatedRunId, runId);
    assert.deepEqual(probe.store.requestStatus(probe.activity, runId), before);
    assert.equal(probe.transport.count, 0);
    successor.close();
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

// A known completed predecessor must not silently repeat the same source.
test('received predecessor requires explicit duplicate-risk approval', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const old = probe.session;
    old.dispatch(old.prepare(sandbox.fixture.eventId, sandbox.fixture.text));
    old.close();
    const host = { version: API_VERSION, binding: bindingOf(sandbox), source: probe.archive, transport: probe.transport } as const;
    assert.throws(() => new ProbeSession(probe.store, probe.activity, host, undefined,
      { relatedRunId: old.runId, acceptDuplicateRisk: false }), /duplicate-risk-approval-required/);
    assert.equal(probe.transport.count, 1);
    const resumed = new ProbeSession(probe.store, probe.activity, host, undefined,
      { relatedRunId: old.runId, acceptDuplicateRisk: true });
    assert.equal(resumed.dispatch(resumed.prepare(sandbox.fixture.eventId, sandbox.fixture.text)).count, 2);
    resumed.close();
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

for (const corrupt of [false, true]) test(`reconciliation reads bound receiver evidence, not caller claims (corrupt=${corrupt})`, () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  const host = { version: API_VERSION, binding: bindingOf(sandbox), source: probe.archive, transport: probe.transport } as const;
  const session = new ProbeSession(probe.store, probe.activity, { ...host, transport: {
    kind: 'local-counting@1', send(payload, attempt) {
      probe.transport.send(payload, attempt);
      throw new Error('response-lost');
    },
  } });
  const receiver = join(sandbox.root, 'counting-receiver.jsonl');
  let saved: string | undefined;
  try {
    assert.throws(() => session.dispatch(session.prepare(sandbox.fixture.eventId, sandbox.fixture.text)), /response-lost/);
    const before = probe.store.requestStatus(probe.activity, session.runId);
    const attempt = before.attempts[0]!;
    if (corrupt) {
      saved = readFileSync(receiver, 'utf8');
      const lines = saved.trimEnd().split('\n');
      const { record } = JSON.parse(lines[1]!);
      record.payloadHash = sha256('wrong payload');
      lines[1] = JSON.stringify({ record, hash: sha256(JSON.stringify(record)) });
      writeFileSync(receiver, lines.join('\n') + '\n');
      assert.throws(() => probe.store.reconcileRequestAttempt(probe.activity, attempt.attemptId), /receiver-evidence-gap/);
      assert.equal(probe.store.requestStatus(probe.activity, session.runId).events.length, before.events.length);
    } else {
      // Extra JavaScript arguments must not become authoritative observations.
      const result = Reflect.apply(probe.store.reconcileRequestAttempt, probe.store,
        [probe.activity, attempt.attemptId, { outcome: 'not-received', receiptHash: sha256('fabricated') }]);
      assert.equal(JSON.parse(result.events.at(-1)!.payload).evidence.outcome, 'received');
      assert.equal(result.attempts[0]!.outcome, 'unknown-sent');
      probe.store.sealRequestRun(probe.activity, session.runId);
      assert.throws(() => new ProbeSession(probe.store, probe.activity, host, undefined,
        { relatedRunId: session.runId, acceptDuplicateRisk: false }), /duplicate-risk-approval-required/);
    }
  } finally {
    if (saved) writeFileSync(receiver, saved);
    probe.close(); rmSync(sandbox.root, { recursive: true, force: true });
  }
});
