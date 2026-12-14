import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { CaptureRun, DEFAULT_BUDGET, sha256, sourceEventId } from '@euler/core';
import type { ModelReply } from '@euler/core';
import { createSandbox, createSandboxSession, bindingOf, resourcesOf } from '../src/sandbox.ts';
import { drainCaptures } from '../src/capture.ts';
import { openProbe } from '../src/probe.ts';

const route = { provider: 'synthetic', model: 'capture-fixture', route: 'synthetic-capture', authNamespace: 'synthetic', capability: 'standard' as const };

test('archive children use stable SHA-256 UUIDv8 addresses for each operation domain', () => {
  const parent = '00112233-4455-4677-8899-aabbccddeeff';
  assert.equal(sourceEventId('capture-tool', parent, 'find'), '87264a3b-d0c4-804f-89c5-90edde42d7c3');
  assert.equal(sourceEventId('historian-body', parent), '6929b678-8843-85fa-8550-fae2ce38970b');
  assert.equal(sourceEventId('correction-summary', parent), 'abc5bc83-6036-8a7d-87a1-8da65c358154');
});

test('a started capture cannot lose or replace its authorized budget', () => {
  const sandbox = createSandbox(), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const job = probe.store.queueOwnerCapture(probe.activity, probe.archive.append(randomUUID(), '记住：须保留日志'));
    const lease = probe.store.claimCaptureJob(probe.activity, job.jobId, DEFAULT_BUDGET, 30000)!;
    probe.store.startCaptureRun(lease, sha256('capture-config'));
    const db = new DatabaseSync(resourcesOf(sandbox).store.path);
    try {
      db.exec('DROP TRIGGER owned_capture_work_update');
      assert.throws(() => db.prepare(`UPDATE capture_work SET budget=NULL,budget_hash=NULL,context_limit=NULL,output_reserve=NULL,
        safety_margin=NULL,max_model_attempts=NULL,max_tool_calls=NULL,max_total_tokens=NULL,wall_clock_ms=NULL,tool_timeout_ms=NULL
        WHERE job_id=?`).run(job.jobId), /CHECK/);
      const changed = JSON.stringify({ ...DEFAULT_BUDGET, wallClockMs: DEFAULT_BUDGET.wallClockMs + 1 });
      db.prepare('UPDATE capture_work SET budget=?,budget_hash=?,wall_clock_ms=wall_clock_ms+1 WHERE job_id=?')
        .run(changed, sha256(changed), job.jobId);
      assert.throws(() => probe.store.captureRuntime(lease), /capture-evidence-gap/);
      assert.throws(() => probe.store.auditStore(probe.activity), /capture-evidence-gap/);
    } finally { db.close(); }
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

function prepareCapture(t: TestContext) {
  const sandbox = createSandbox(), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  t.after(() => { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); });
  const job = probe.store.queueOwnerCapture(probe.activity, probe.archive.append(randomUUID(), '记住：须保留原始日志'));
  const lease = probe.store.claimCaptureJob(probe.activity, job.jobId,
    { ...DEFAULT_BUDGET, maxModelAttempts: 8, maxTotalTokens: 100000, contextLimit: 20000 }, 30000)!;
  const run = new CaptureRun(probe.store, lease, probe.archive, { proposer: [route], verifier: [route] });
  const request = run.nextModel()!;
  return { sandbox, probe, job, lease, run, request };
}

for (const gate of ['admission', 'send'] as const) for (const fault of ['budget', 'missing-work'] as const)
  test(`capture checks its authorized work budget at ${gate} (${fault})`, t => {
    const { sandbox, probe, job, lease, run, request } = prepareCapture(t);
    const attempt = gate === 'send' ? run.startModel(request, request.payload) : null;
    const db = new DatabaseSync(resourcesOf(sandbox).store.path);
    try {
      if (fault === 'budget') {
        db.exec('DROP TRIGGER owned_capture_work_update');
        db.prepare('UPDATE capture_work SET wall_clock_ms=wall_clock_ms+1 WHERE job_id=?').run(job.jobId);
      } else {
        db.function('euler_store_writer', () => 1);
        db.prepare('DELETE FROM capture_work WHERE job_id=?').run(job.jobId);
      }
    } finally { db.close(); }
    if (attempt) assert.throws(() => run.maySend(attempt.attemptId, request.payload), /capture-evidence-gap/);
    else assert.throws(() => probe.store.startRequestAttempt(lease.activity, { runId: run.runId, assemblyId: request.assemblyId,
      payloadHash: request.payloadHash, byteLength: Buffer.byteLength(request.payload), adapterVersion: 'capture-adapter@1' }), /capture-evidence-gap/);
  });

test('capture rejects an unrelated response and cannot count a replay twice', t => {
  const { probe, lease, run, request } = prepareCapture(t);
  const attempt = run.startModel(request, request.payload);
  assert(run.maySend(attempt.attemptId, request.payload));
  run.finishModel(attempt.attemptId, { text: 'invalid JSON', calls: [], stop: 'end' });
  const steps = () => probe.store.requestStatus(lease.activity, run.runId).events.filter(e => e.step);
  const step = JSON.parse(steps()[0]!.payload);
  const source = probe.archive.append(randomUUID(), 'unrelated', 'assistant');
  assert.throws(() => probe.store.recordCaptureStep(lease, { ...step, source }), /capture-output-identity/);
  probe.store.recordCaptureStep(lease, step);
  assert.equal(steps().length, 1);
  assert.throws(() => probe.store.recordCaptureStep(lease, { ...step, outcome: 'response' }), /capture-step-conflict/);
  assert.equal(steps().length, 1);
});

for (const fault of ['write ordinal', 'phase', 'fallback ordinal'] as const)
  test(`capture step must match the frozen route: ${fault}`, t => {
    const { sandbox, probe, lease, run, request } = prepareCapture(t);
    const attempt = run.startModel(request, request.payload);
    assert(run.maySend(attempt.attemptId, request.payload));
    run.finishModel(attempt.attemptId, { text: 'invalid JSON', calls: [], stop: 'end' });
    const event = probe.store.requestStatus(lease.activity, run.runId).events.find(e => e.kind === 'capture/step@v1')!;
    const step = JSON.parse(event.payload);
    if (fault === 'write ordinal') {
      assert.throws(() => probe.store.recordCaptureStep(lease, { ...step, fallbackOrdinal: 1 }), /capture-route-mismatch/);
      return;
    }
    const payload = JSON.stringify(fault === 'phase' ? { ...step, phase: 'historian' } : { ...step, fallbackOrdinal: 1 });
    const db = new DatabaseSync(resourcesOf(sandbox).store.path);
    try {
      db.exec('DROP TRIGGER immutable_request_events_update');
      const change = fault === 'phase' ? "step_phase='historian'" : 'step_fallback_ordinal=1';
      db.prepare(`UPDATE request_events SET ${change},payload=?,hash=? WHERE event_id=?`).run(payload, sha256(payload), event.eventId);
    } finally { db.close(); }
    assert.throws(() => probe.store.requestStatus(lease.activity, run.runId), /ledger-evidence-gap/);
    assert.throws(() => probe.store.auditStore(probe.activity), /ledger-evidence-gap/);
  });

for (const tamper of ['column', 'payload', 'session'])
test(`the background run records real job attempts and rejects a changed tool identity (${tamper})`, () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const source = probe.archive.append(randomUUID(), '记住：项目测试应保留完整原始日志');
    const job = probe.store.queueOwnerCapture(probe.activity, source);
    const lease = probe.store.claimCaptureJob(probe.activity, job.jobId,
      { ...DEFAULT_BUDGET, maxModelAttempts: 8, maxTotalTokens: 100000, contextLimit: 20000 }, 30000)!;
    let run = new CaptureRun(probe.store, lease, probe.archive, { proposer: [route], verifier: [route] });
    const deliver = (reply: ModelReply) => {
      let request = run.nextModel();
      if (!request && run.status().stage === 'verifying') {
        const next = probe.store.claimCaptureJob(probe.activity, job.jobId,
          { ...DEFAULT_BUDGET, maxModelAttempts: 8, maxTotalTokens: 100000, contextLimit: 20000 }, 30000)!;
        run = new CaptureRun(probe.store, next, probe.archive, { proposer: [route], verifier: [route] });
        request = run.nextModel();
      }
      assert(request);
      const attempt = run.startModel(request, request.payload);
      assert.equal(run.maySend(attempt.attemptId, request.payload), true);
      probe.transport.send(request.payload, attempt);
      run.finishModel(attempt.attemptId, reply);
      return JSON.parse(request.payload);
    };
    const proposer = deliver({ text: JSON.stringify({ type: 'decision', content: '项目测试应保留完整原始日志' }), calls: [], stop: 'end' });
    assert.match(JSON.stringify(proposer), /记住/);
    const verifier = deliver({ text: '', calls: [{ id: 'find', name: 'source.search', arguments: { query: '原始日志' } }], stop: 'tools' });
    assert.equal(verifier.p2.length, 0);
    assert(verifier.p0.tools.every((tool: { available: boolean }) => tool.available));
    assert.deepEqual(verifier.p0.tools.find((tool: { name: string }) => tool.name === 'source.expand').parameters.required, ['eventId','offset','limit']);
    assert.doesNotMatch(JSON.stringify(verifier.p3), /记住：/);
    deliver({ text: '', calls: [{ id: 'read', name: 'source.expand', arguments: { eventId: source.eventId, offset: 0, limit: 4096 } }], stop: 'tools' });
    deliver({ text: JSON.stringify({ result: 'pass', evidence: [source] }), calls: [], stop: 'end' });
    assert.equal(run.nextModel(), null);
    const result = probe.store.readCaptureJob(probe.activity, job.jobId);
    assert.equal(result.record!.verification, 'verified');
    assert.equal(result.record!.lifecycle, 'active');
    const ledger = probe.store.requestStatus(lease.activity, run.runId);
    assert.equal(ledger.run.ownerKind, 'job');
    assert.equal(ledger.run.ownerId, job.jobId);
    assert.equal(ledger.attempts.length, 4);
    assert(ledger.attempts.every(attempt => attempt.outcome === 'received'));
    assert.equal(probe.transport.count, 4);
    assert.doesNotMatch(JSON.stringify(ledger.events), /项目测试应保留完整原始日志/);
    assert.equal(probe.store.registerHostInfo(probe.activity).pending.length, 1);
    const db = new DatabaseSync(resourcesOf(sandbox).store.path);
    try {
      db.exec('DROP TRIGGER immutable_request_events_update');
      const tool = db.prepare("SELECT * FROM request_events WHERE run_id=? AND step_kind='tool' ORDER BY seq LIMIT 1").get(run.runId)!;
      assert.equal(tool.attempt_id, ledger.attempts[1]!.attemptId);
      assert.equal(tool.step_call_id, 'find');
      const attemptId = ledger.attempts[1]!.attemptId;
      assert.equal(attemptId[14], '4');
      const eventId = sourceEventId('capture-tool', attemptId, 'find');
      assert.equal(tool.source_event_id, eventId);
      assert.notEqual(eventId, sourceEventId('tool-result', attemptId, 'find'));
      assert.throws(() => db.prepare('UPDATE request_events SET source_event_id=? WHERE event_id=?')
        .run(attemptId, tool.event_id!), /CHECK/);
      for (const field of ['attempt_id','step_phase','step_kind','step_outcome','step_claim_head_id','step_call_id'])
        assert.throws(() => db.prepare(`UPDATE request_events SET ${field}=NULL WHERE event_id=?`).run(tool.event_id!), /CHECK/);
      if (tamper === 'session') {
        db.function('euler_store_writer', () => 1);
        const other = { ...bindingOf(sandbox), sessionId: randomUUID() };
        createSandboxSession(sandbox, other);
        assert.throws(() => db.prepare(`INSERT INTO request_events
          (event_id,run_id,seq,kind,attempt_id,activity_id,created_at,payload,hash,step_phase,step_kind,step_outcome,
           step_claim_head_id,step_call_id,step_fallback_ordinal,source_owner,source_event_id)
          SELECT ?,run_id,(SELECT max(seq)+1 FROM request_events WHERE run_id=?),kind,attempt_id,activity_id,created_at,
            payload,hash,step_phase,step_kind,step_outcome,step_claim_head_id,'peer',step_fallback_ordinal,?,?
          FROM request_events WHERE event_id=?`)
          .run(randomUUID(), run.runId, other.sessionId, sourceEventId('capture-tool', attemptId, 'peer'), tool.event_id!), /capture-output-identity/);
        const ack = probe.archive.lookup(eventId)!;
        const peer = openProbe(sandbox, undefined, undefined, other, undefined, true);
        const changed = JSON.parse(String(tool.payload));
        try { changed.source = peer.archive.append(eventId, probe.archive.read(ack).text, 'tool'); }
        finally { peer.close(); }
        const encoded = JSON.stringify(changed);
        db.prepare('UPDATE request_events SET source_owner=?,payload=?,hash=? WHERE event_id=?')
          .run(other.sessionId, encoded, sha256(encoded), tool.event_id!);
        assert.throws(() => probe.store.expandSource(probe.activity, { ref: ack, offset: 0, limit: 4096 }), /source-derived/);
      } else {
        db.prepare("UPDATE request_events SET step_call_id='other' WHERE event_id=?").run(tool.event_id!);
        if (tamper === 'payload') {
          const payload = JSON.stringify({ ...JSON.parse(String(tool.payload)), callId: 'other' });
          db.prepare('UPDATE request_events SET payload=?,hash=? WHERE event_id=?').run(payload, sha256(payload), tool.event_id!);
        }
      }
      assert.throws(() => probe.store.requestStatus(lease.activity, run.runId), /ledger-evidence-gap/);
      assert.throws(() => probe.store.auditStore(probe.activity), /ledger-evidence-gap/);
    } finally { db.close(); }
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('a project job consumed in another session keeps its response and tool output ownership across restart', async () => {
  const sandbox = createSandbox();
  const original = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  const source = original.archive.append(randomUUID(), '记住：跨会话合成证据');
  const job = original.store.queueOwnerCapture(original.activity, source);
  original.close();
  const consumer = { ...bindingOf(sandbox), sessionId: randomUUID() };
  const peer = { ...consumer, sessionId: randomUUID() };
  const outsider = { ...consumer, sessionId: randomUUID(), projectId: randomUUID() };
  for (const binding of [consumer, peer, outsider]) createSandboxSession(sandbox, binding);
  let probe = openProbe(sandbox, undefined, undefined, consumer, undefined, true);
  const budget = { ...DEFAULT_BUDGET, contextLimit: 20000, maxTotalTokens: 100000, maxModelAttempts: 8 };
  try {
    const visible = probe.archive.append(randomUUID(), '建议记住决定：前台合成提议', 'assistant');
    assert.equal(probe.store.isCaptureOutput(probe.activity, visible), false);
    let calls = 0;
    const results = await drainCaptures(probe, { batch: 1, deadlineMs: 30000, budget,
      config: { proposer: [route], verifier: [route] }, adapterVersion: 'capture-counting@1', host: {
        async *stream(request, _signal, send) {
          const attempt = send(request.payload); probe.transport.send(request.payload, attempt);
          const reply: ModelReply = calls === 0
            ? { text: JSON.stringify({ type: 'decision', content: '跨会话合成证据' }), calls: [], stop: 'end' }
            : calls === 1 ? { text: '', calls: [{ id: 'search', name: 'source.search', arguments: { query: '合成证据' } }], stop: 'tools' }
            : calls === 2 ? { text: '', calls: [{ id: 'expand', name: 'source.expand', arguments: { eventId: source.eventId, offset: 0, limit: 4096 } }], stop: 'tools' }
            : { text: JSON.stringify({ result: 'pass', evidence: [source] }), calls: [], stop: 'end' };
          // The response append can precede its step receipt; its durable attempt still owns it.
          const raw = probe.archive.append(attempt.attemptId, JSON.stringify(reply), 'assistant');
          assert.equal(probe.store.isCaptureOutput(probe.activity, raw), true);
          calls++;
          yield { kind: 'complete', reply };
        },
      } });
    assert.equal(calls, 4);
    assert.equal(results[0]!.jobId, job.jobId);
    assert.equal(results[0]!.record!.verification, 'verified');
    assert.equal(results[0]!.source.binding.sessionId, source.binding.sessionId);
    const outputs = probe.archive.events().filter(event => event.ack.eventId !== visible.eventId);
    assert.equal(outputs.length, 6);
    assert.equal(outputs.filter(event => event.role === 'tool').length, 2);
    probe.close(); probe = openProbe(sandbox, undefined, undefined, consumer, undefined, true);
    for (const event of outputs) {
      assert.equal(event.ack.binding.sessionId, consumer.sessionId);
      assert.equal(probe.store.isCaptureOutput(probe.activity, event.ack), true);
    }
    assert.equal(probe.archive.events().findLast(event => !probe.store.isCaptureOutput(probe.activity, event.ack))!.ack.eventId, visible.eventId);
    for (const binding of [peer, outsider]) {
      const other = openProbe(sandbox, undefined, undefined, binding, undefined, true);
      try {
        for (const event of outputs) {
          const copied = other.archive.append(event.ack.eventId, event.text, event.role);
          assert.equal(other.store.isCaptureOutput(other.activity, copied), false, 'a copied event ID cannot replace the recorded output binding');
          assert.throws(() => other.store.isCaptureOutput(other.activity, event.ack), /source-scope-mismatch/);
        }
      } finally { other.close(); }
    }
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});
