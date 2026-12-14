import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { API_VERSION, DEFAULT_BUDGET, ProbeSession, sha256 } from '@euler/core';
import { createSandbox, createSandboxSession, bindingOf, resourcesOf } from '../src/sandbox.ts';
import { openProbe } from '../src/probe.ts';
import { completeToolRun } from './support/memory-evolution.ts';
import { approvedSourceUnit } from './support/source-publication.ts';

test('a verifier can use only the section published to its project, retaining the original source across restart', () => {
  const sandbox = createSandbox(), origin = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  const targetBinding = { ...bindingOf(sandbox), sessionId: randomUUID(), projectId: randomUUID() };
  createSandboxSession(sandbox, targetBinding);
  let target = openProbe(sandbox, undefined, undefined, targetBinding, undefined, true);
  try {
    const section = 'APPROVED_SHARED_EVIDENCE';
    const prefix = 'PRIVATE_PREFIX\n';
    const source = origin.archive.append(randomUUID(), `${prefix}${section}\nPRIVATE_SUFFIX`, 'assistant');
    const unpublished = origin.archive.append(randomUUID(), 'PRIVATEUNPUBLISHEDONLY', 'assistant');
    const unit = origin.store.publishSourceUnit(origin.activity, approvedSourceUnit(origin, { ref: source, projectId: targetBinding.projectId,
      kind: 'report-section', offset: Array.from(prefix).length, length: Array.from(section).length }));
    origin.store.drainSourceProjection(origin.activity);
    const job = target.store.queueOwnerCapture(target.activity, target.archive.append(randomUUID(), '记住：需要独立核对共享证据'));
    let lease = target.store.claimCaptureJob(target.activity, job.jobId, DEFAULT_BUDGET, 30000)!;
    target.store.captureProposedMemory(lease, { type: 'insight', content: '获准的共享区段可作为验证证据' });
    lease = target.store.claimCaptureJob(target.activity, job.jobId, DEFAULT_BUDGET, 30000)!;
    const page = target.store.searchCaptureSources(lease, section);
    assert.equal(page.results.length, 1);
    assert.equal(page.results[0]!.unitId, unit.unitId);
    assert.equal(page.results[0]!.ref.binding.projectId, sandbox.fixture.projectId);
    assert.doesNotMatch(JSON.stringify(page), /PRIVATE_PREFIX|PRIVATE_SUFFIX/);
    assert.equal(target.store.searchCaptureSources(lease, 'PRIVATEUNPUBLISHEDONLY').results.length, 0);
    assert.throws(() => target.store.expandCaptureSource(lease, { ref: source, offset: 0, limit: 4096 }), /verification-source-not-discovered/);
    assert.throws(() => target.store.completeCaptureVerification(lease, { result: 'pass', evidence: [unpublished] }), /independent-evidence/);
    const db = new DatabaseSync(resourcesOf(sandbox).store.path);
    try {
      db.exec('DROP TRIGGER owned_capture_work_sources_update');
      db.prepare('UPDATE capture_work_sources SET start_offset=0 WHERE job_id=?').run(job.jobId);
      assert.throws(() => target.store.expandCaptureSource(lease, { ref: source, offset: 0, limit: 4096 }), /capture-evidence-gap/);
      db.prepare('UPDATE capture_work_sources SET start_offset=? WHERE job_id=?').run(unit.offset, job.jobId);
      db.prepare('UPDATE capture_work_sources SET expanded=1,expanded_offset=?,expanded_limit=4096,expanded_hash=? WHERE job_id=?')
        .run(unit.offset, '0'.repeat(64), job.jobId);
      assert.throws(() => target.store.completeCaptureVerification(lease, { result: 'pass', evidence: [source] }), /capture-evidence-gap/);
      db.prepare('UPDATE capture_work_sources SET expanded=0,expanded_offset=NULL,expanded_limit=NULL,expanded_hash=NULL WHERE job_id=?').run(job.jobId);
      db.prepare('UPDATE capture_work_sources SET unit_id=NULL WHERE job_id=?').run(job.jobId);
      assert.throws(() => target.store.expandCaptureSource(lease, { ref: source, offset: unit.offset, limit: 4096 }), /capture-evidence-gap/);
      db.prepare('UPDATE capture_work_sources SET unit_id=? WHERE job_id=?').run(unit.unitId, job.jobId);
    } finally { db.close(); }
    const expanded = target.store.expandCaptureSource(lease, { ref: source, offset: unit.offset, limit: 4096 });
    assert.equal(expanded.text, section);
    const verified = target.store.completeCaptureVerification(lease, { result: 'pass', evidence: [expanded.ref] });
    assert.equal(verified.record!.verification, 'verified');
    assert.equal(verified.record!.lifecycle, 'candidate');
    assert.equal(verified.record!.scope.id, targetBinding.projectId);
    target.close(); target = openProbe(sandbox, undefined, undefined, targetBinding, undefined, true);
    const inspection = target.store.inspectMemory(target.activity, verified.record!.recordId);
    assert.equal(inspection.record.verification, 'verified');
    assert.equal(target.store.readCaptureJob(target.activity, job.jobId).stage, 'complete');
    writeFileSync(resourcesOf(sandbox).source.path, 'corrupted original archive\n');
    assert.throws(() => target.store.inspectMemory(target.activity, verified.record!.recordId), /archive-integrity|source-evidence-gap/);
  } finally { target.close(); origin.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('an untyped owner capture keeps its durable identity and scope across restart', () => {
  const sandbox = createSandbox();
  let probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const source = probe.archive.append(randomUUID(), '记住：本项目的验证步骤需要保留原始日志');
    const queued = probe.store.queueOwnerCapture(probe.activity, source);
    const job = probe.store.readCaptureJob(probe.activity, queued.jobId);
    assert.equal(job.jobId, queued.jobId);
    assert.equal(job.stage, 'pending');
    assert.equal(job.reason, 'memory-type-required');
    assert.deepEqual(job.range, [source]);
    assert.deepEqual(job.scope, { kind: 'project', id: sandbox.fixture.projectId, resolved: true });
    assert.equal(job.ownerId, sandbox.fixture.ownerId);
    assert.equal(job.record, null);
    probe.close();
    probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
    assert.deepEqual(probe.store.readCaptureJob(probe.activity, queued.jobId), job);
    assert.equal(probe.store.queueOwnerCapture(probe.activity, source).jobId, queued.jobId);
    assert.deepEqual(probe.store.listCaptureJobs(probe.activity).map(item => item.jobId), [queued.jobId]);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('a capture lease belongs to its durable job and only its holder can commit the candidate', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const source = probe.archive.append(randomUUID(), '记住：本项目的验证步骤需要保留原始日志');
    const queued = probe.store.queueOwnerCapture(probe.activity, source);
    let lease = probe.store.claimCaptureJob(probe.activity, queued.jobId, DEFAULT_BUDGET, 30000)!;
    const stream = probe.store.readStream(lease.activity, lease.activity.streamId);
    assert.equal(stream.ownerKind, 'job');
    assert.equal(stream.ownerId, queued.jobId);
    assert.equal(probe.store.claimCaptureJob(probe.activity, queued.jobId, DEFAULT_BUDGET, 30000), null);
    assert.throws(() => probe.store.captureProposedMemory({ ...lease, token: randomUUID() },
      { type: 'decision', content: '本项目的验证步骤需要保留原始日志' }), /capture-lease-stale/);
    const captured = probe.store.captureProposedMemory(lease,
      { type: 'decision', content: '本项目的验证步骤需要保留原始日志' });
    assert.equal(captured.record!.lifecycle, 'candidate');
    assert.equal(captured.record!.verification, 'unverified');
    assert.deepEqual(captured.record!.source, source);
    assert.equal(captured.stage, 'verifying');
    assert.throws(() => probe.store.searchCaptureSources(lease, '原始日志'), /capture-lease-stale/);
    lease = probe.store.claimCaptureJob(probe.activity, queued.jobId, DEFAULT_BUDGET, 30000)!;
    assert.equal(probe.store.searchMemories(probe.activity, { query: '原始日志' }).results.length, 0);
    assert.throws(() => probe.store.completeCaptureVerification(lease, { result: 'pass', evidence: [source] }),
      /verification-independent-evidence-required/);
    const hits = probe.store.searchCaptureSources(lease, '验证步骤').results;
    assert.deepEqual(hits.map(hit => hit.ref.eventId), [source.eventId]);
    const evidence = probe.store.expandCaptureSource(lease, { ref: hits[0]!.ref, offset: 0, limit: 4096 });
    assert.equal(evidence.text, '记住：本项目的验证步骤需要保留原始日志');
    const verified = probe.store.completeCaptureVerification(lease, { result: 'pass', evidence: [evidence.ref] });
    assert.equal(verified.stage, 'complete');
    assert.equal(verified.record!.verification, 'verified');
    assert.equal(verified.record!.lifecycle, 'candidate');
    assert.deepEqual(probe.store.inspectMemory(probe.activity, verified.record!.recordId).history.map(event => event.kind),
      ['capture', 'verify']);
    assert.equal(probe.store.searchMemories(probe.activity, { query: '原始日志' }).results.length, 0);
    assert.deepEqual(probe.store.listHostInfo(probe.activity), []);
    const correction = probe.archive.append(randomUUID(), '更正：原始日志还需要保留测试环境');
    const corrected = probe.store.correctMemory(probe.activity, verified.record!.recordId, verified.record!, correction,
      '原始日志需要保留测试环境').record;
    const recheck = probe.store.queueMemoryVerification(probe.activity, corrected.recordId, corrected);
    assert.equal(recheck.record!.headEventId, corrected.headEventId);
    const recheckLease = probe.store.claimCaptureJob(probe.activity, recheck.jobId, DEFAULT_BUDGET, 30000)!;
    probe.store.searchCaptureSources(recheckLease, '原始日志');
    probe.store.expandCaptureSource(recheckLease, { ref: correction, offset: 0, limit: 4096 });
    const laterInput = probe.archive.append(randomUUID(), '再次更正：只保留测试环境');
    const later = probe.store.correctMemory(probe.activity, corrected.recordId, corrected, laterInput, '只保留测试环境').record;
    assert.throws(() => probe.store.completeCaptureVerification(recheckLease, { result: 'pass', evidence: [correction] }), /memory-stale/);
    assert.equal(probe.store.inspectMemory(probe.activity, later.recordId).record.headEventId, later.headEventId);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('tampered capture job lane, budget columns, or episode boundary facts are rejected', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const source = probe.archive.append(randomUUID(), '记住：验证步骤必须核对原始日志');
    const queued = probe.store.queueOwnerCapture(probe.activity, source);
    let lease = probe.store.claimCaptureJob(probe.activity, queued.jobId, DEFAULT_BUDGET, 30000)!;
    probe.store.captureProposedMemory(lease, { type: 'decision', content: '验证步骤必须核对原始日志' });
    lease = probe.store.claimCaptureJob(probe.activity, queued.jobId, DEFAULT_BUDGET, 30000)!;
    const db = new DatabaseSync(resourcesOf(sandbox).store.path);
    try {
      db.exec('DROP TRIGGER owned_capture_work_update; DROP TRIGGER immutable_capture_jobs_update');
      for (const column of ['context_limit','output_reserve','safety_margin','max_model_attempts',
        'max_tool_calls','max_total_tokens','wall_clock_ms','tool_timeout_ms']) {
        db.prepare(`UPDATE capture_work SET ${column}=${column}+1 WHERE job_id=?`).run(queued.jobId);
        assert.throws(() => probe.store.captureRuntime(lease), /capture-evidence-gap/);
        assert.throws(() => probe.store.searchCaptureSources(lease, '原始日志'), /capture-evidence-gap/);
        db.prepare(`UPDATE capture_work SET ${column}=${column}-1 WHERE job_id=?`).run(queued.jobId);
      }
      probe.store.searchCaptureSources(lease, '原始日志');
      probe.store.expandCaptureSource(lease, { ref: source, offset: 0, limit: 4096 });
      db.prepare("UPDATE capture_jobs SET lane='normal-capture' WHERE job_id=?").run(queued.jobId);
      assert.throws(() => probe.store.completeCaptureVerification(lease, { result: 'pass', evidence: [source] }), /capture-evidence-gap/);
      db.prepare("UPDATE capture_jobs SET lane='owner-untyped' WHERE job_id=?").run(queued.jobId);
    } finally { db.close(); }
    assert.equal(probe.store.completeCaptureVerification(lease, { result: 'pass', evidence: [source] }).stage, 'complete');
    const damaged = new DatabaseSync(resourcesOf(sandbox).store.path);
    try { damaged.prepare('UPDATE capture_work SET wall_clock_ms=wall_clock_ms+1 WHERE job_id=?').run(queued.jobId); }
    finally { damaged.close(); }
    assert.throws(() => probe.store.auditStore(probe.activity), /capture-evidence-gap/);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('a successful tool alone cannot use the no-model project rule completion exception', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const session = new ProbeSession(probe.store, probe.activity,
      { version: API_VERSION, binding: bindingOf(sandbox), source: probe.archive, transport: probe.transport }, DEFAULT_BUDGET);
    try {
      const prepared = session.prepare(randomUUID(), '设为项目规则：检查日志');
      const event = (value: Parameters<typeof probe.store.appendAgentEvent>[2]) => probe.store.appendAgentEvent(probe.activity, session.runId, value);
      event({ kind: 'opened', route: { provider: 'synthetic', model: 'none', route: 'owner-project-rule', authNamespace: 'synthetic' } });
      event({ kind: 'input', source: prepared.input, mode: 'steer' });
      event({ kind: 'admitted', eventIds: [prepared.input.eventId] });
      event({ kind: 'bound', assemblyId: prepared.assemblyId, eventIds: [prepared.input.eventId] });
      const callId = randomUUID(), argumentsHash = sha256('{}');
      event({ kind: 'project-rule', source: prepared.input, callId, argumentsHash });
      event({ kind: 'tool-started', callId });
      const source = probe.archive.append(randomUUID(), 'ok', 'tool');
      event({ kind: 'tool-result', result: { callId, argumentsHash, executionState: 'started', outcome: 'success', errorClass: null, source } });
      assert.throws(() => event({ kind: 'terminal', terminal: 'completed' }), /project-rule-not-settled/);
    } finally { session.close(); }
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('episode verification enforces typed run terminal and successful tool outcome facts', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const budget = { ...DEFAULT_BUDGET, maxModelAttempts: 2, maxToolCalls: 16, maxTotalTokens: 65536, contextLimit: 32768 };
    const session = new ProbeSession(probe.store, probe.activity,
      { version: API_VERSION, binding: bindingOf(sandbox), source: probe.archive, transport: probe.transport }, budget);
    let toolSource!: ReturnType<typeof probe.archive.append>;
    try {
      const prepared = session.prepare(randomUUID(), '执行构建并记录观察结果');
      const event = (value: Parameters<typeof probe.store.appendAgentEvent>[2]) => probe.store.appendAgentEvent(probe.activity, session.runId, value);
      event({ kind: 'opened', route: { provider: 'synthetic', model: 'none', route: 'local-counting', authNamespace: 'synthetic' } });
      event({ kind: 'input', source: prepared.input, mode: 'steer' });
      event({ kind: 'admitted', eventIds: [prepared.input.eventId] });
      event({ kind: 'bound', assemblyId: prepared.assemblyId, eventIds: [prepared.input.eventId] });
      const receipt = session.dispatch(prepared), callId = randomUUID(), argumentsHash = sha256(JSON.stringify({ query: 'logs' }));
      const response = probe.archive.append(receipt.attemptId, JSON.stringify({ text: '', calls: [{ callId, name: 'source.search', argumentsHash }], stop: 'tools' }), 'assistant');
      event({ kind: 'response', attemptId: receipt.attemptId, source: response, calls: [{ callId, name: 'source.search', argumentsHash }] });
      event({ kind: 'tool-started', callId });
      toolSource = probe.archive.append(randomUUID(), JSON.stringify({ callId, outcome: 'success', modelResult: 'build-ok' }), 'tool');
      event({ kind: 'tool-result', result: { callId, argumentsHash, executionState: 'started', outcome: 'success', errorClass: null, source: toolSource } });
      assert.throws(() => event({ kind: 'terminal', terminal: 'completed' }), /final-response-required/);
      completeToolRun(probe, session);
    } finally { session.close(); }
    const job = probe.store.queueCaptureBoundary(probe.activity, session.runId)!;
    let lease = probe.store.claimCaptureJob(probe.activity, job.jobId, budget, 30000)!;
    probe.store.captureProposedMemory(lease, { type: 'episode', content: '本轮构建观察通过' });
    lease = probe.store.claimCaptureJob(probe.activity, job.jobId, budget, 30000)!;
    probe.store.searchCaptureSources(lease, 'build-ok');
    probe.store.expandCaptureSource(lease, { ref: toolSource, offset: 0, limit: 4096 });
    const db = new DatabaseSync(resourcesOf(sandbox).store.path);
    try {
      db.exec('DROP TRIGGER immutable_capture_jobs_update; DROP TRIGGER immutable_request_events_update');
      db.prepare('UPDATE capture_jobs SET boundary_run_id=NULL WHERE job_id=?').run(job.jobId);
      assert.throws(() => probe.store.completeCaptureVerification(lease, { result: 'pass', evidence: [toolSource] }), /capture-evidence-gap/);
      db.prepare('UPDATE capture_jobs SET boundary_run_id=? WHERE job_id=?').run(session.runId, job.jobId);
      db.prepare("UPDATE request_events SET agent_terminal='cancelled' WHERE run_id=? AND agent_kind='terminal'").run(session.runId);
      assert.throws(() => probe.store.completeCaptureVerification(lease, { result: 'pass', evidence: [toolSource] }), /ledger-evidence-gap/);
      db.prepare("UPDATE request_events SET agent_terminal='completed' WHERE run_id=? AND agent_kind='terminal'").run(session.runId);
    } finally { db.close(); }
    const verified = probe.store.completeCaptureVerification(lease, { result: 'pass', evidence: [toolSource] });
    assert.equal(verified.stage, 'complete');
    assert.equal(verified.record!.verification, 'verified');
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

function corruptLastEvent(db: DatabaseSync, runId: string, where: string, change: string) {
  const row = db.prepare(`SELECT event_id FROM request_events WHERE run_id=? AND ${where} ORDER BY seq DESC LIMIT 1`).get(runId)!;
  const { payload } = db.prepare(`UPDATE request_events SET ${change} WHERE event_id=? RETURNING payload`).get(row.event_id!)!;
  db.prepare('UPDATE request_events SET hash=? WHERE event_id=?').run(sha256(String(payload)), row.event_id!);
}

function contradictReply(db: DatabaseSync, runId: string, fault: 'truncated reply' | 'contradictory finish reason') {
  if (fault === 'truncated reply')
    corruptLastEvent(db, runId, "agent_kind='response'", "response_stop='end',payload=json_set(payload,'$.event.stop','end')");
  else
    corruptLastEvent(db, runId, "kind='model/request-attempt-finished@v1'", "finish_reason='length',payload=json_set(payload,'$.usage',json_object('count',1,'finishReason','length'))");
}

for (const fault of ['truncated reply', 'contradictory finish reason'] as const)
  test(`completed terminal cannot commit with a ${fault}`, () => {
    const sandbox = createSandbox(), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
    try {
      const session = new ProbeSession(probe.store, probe.activity,
        { version: API_VERSION, binding: bindingOf(sandbox), source: probe.archive, transport: probe.transport }, DEFAULT_BUDGET);
      try {
        const event = (value: Parameters<typeof probe.store.appendAgentEvent>[2]) => probe.store.appendAgentEvent(probe.activity, session.runId, value);
        event({ kind: 'opened', route: { provider: 'synthetic', model: 'none', route: 'local-counting', authNamespace: 'synthetic' } });
        const { attemptId } = session.dispatch(session.prepare(randomUUID(), '总结本轮结果'));
        const stop = fault === 'truncated reply' ? 'length' : 'end';
        const source = probe.archive.append(attemptId, JSON.stringify({ text: '结果', calls: [], stop }), 'assistant');
        event({ kind: 'response', attemptId, source, calls: [] });
        const db = new DatabaseSync(resourcesOf(sandbox).store.path);
        try {
          db.exec('DROP TRIGGER immutable_request_events_update');
          contradictReply(db, session.runId, fault);
        } finally { db.close(); }
        assert.throws(() => event({ kind: 'terminal', terminal: 'completed' }), /ledger-evidence-gap/);
        assert.equal(probe.store.agentStatus(probe.activity, session.runId).terminal, null);
      } finally { session.close(); }
    } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
  });

test('an unfinished response cannot be reassigned to another session with the same event id', t => {
  const sandbox = createSandbox(), probe = openProbe(sandbox);
  const db = new DatabaseSync(resourcesOf(sandbox).store.path);
  t.after(() => { db.close(); probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); });
  const { session, store, activity, archive } = probe;
  const event = (value: Parameters<typeof store.appendAgentEvent>[2]) => store.appendAgentEvent(activity, session.runId, value);
  event({ kind: 'opened', route: { provider: 'synthetic', model: 'none', route: 'local-counting', authNamespace: 'synthetic' } });
  const { attemptId } = session.dispatch(session.prepare(randomUUID(), '总结本轮结果'));
  const source = archive.append(attemptId, JSON.stringify({ text: '结果', calls: [], stop: 'end' }), 'assistant');
  event({ kind: 'response', attemptId, source, calls: [] });
  db.exec('DROP TRIGGER immutable_request_events_update');
  const other = randomUUID();
  corruptLastEvent(db, session.runId, "agent_kind='response'",
    `source_owner='${other}',payload=json_set(payload,'$.event.source.binding.sessionId','${other}')`);
  assert.throws(() => store.requestStatus(activity, session.runId), /ledger-evidence-gap/);
});

test('response without text and duplicate contradictory attempt finished receipts are rejected', () => {
  const sandbox = createSandbox(), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const session = new ProbeSession(probe.store, probe.activity,
      { version: API_VERSION, binding: bindingOf(sandbox), source: probe.archive, transport: probe.transport },
      { ...DEFAULT_BUDGET, maxModelAttempts: 2, maxTotalTokens: 65536 });
    let attemptId!: string;
    try {
      const event = (value: Parameters<typeof probe.store.appendAgentEvent>[2]) => probe.store.appendAgentEvent(probe.activity, session.runId, value);
      event({ kind: 'opened', route: { provider: 'synthetic', model: 'none', route: 'local-counting', authNamespace: 'synthetic' } });
      attemptId = session.dispatch(session.prepare(randomUUID(), '总结本轮结果')).attemptId;
      const missingText = probe.archive.append(attemptId, JSON.stringify({ stop: 'end', calls: [] }), 'assistant');
      assert.throws(() => event({ kind: 'response', attemptId, source: missingText, calls: [] }), /invalid-model-response/);
      attemptId = session.dispatch(session.prepare(randomUUID(), '再总结本轮结果')).attemptId;
      const unrelated = probe.archive.append(randomUUID(), JSON.stringify({ text: '旧答复', stop: 'end', calls: [] }), 'assistant');
      assert.throws(() => event({ kind: 'response', attemptId, source: unrelated, calls: [] }), /invalid-model-response/);
      const source = probe.archive.append(attemptId, JSON.stringify({ text: '结果', calls: [], stop: 'end' }), 'assistant');
      event({ kind: 'response', attemptId, source, calls: [] });
      event({ kind: 'terminal', terminal: 'completed' });
    } finally { session.close(); }
    const db = new DatabaseSync(resourcesOf(sandbox).store.path);
    try {
      db.function('euler_store_writer', () => 1);
      const finished = db.prepare("SELECT * FROM request_events WHERE attempt_id=? AND kind='model/request-attempt-finished@v1'").get(attemptId)!;
      const maxSeq = Number(db.prepare('SELECT MAX(seq) AS s FROM request_events WHERE run_id=?').get(session.runId)!.s);
      const dupPayload = JSON.stringify({ ...JSON.parse(String(finished.payload)), usage: { count: 1, finishReason: 'length' } });
      const duplicate = () => db.prepare(`INSERT INTO request_events (event_id,run_id,seq,kind,attempt_id,activity_id,created_at,payload,hash,finish_reason)
        VALUES (?,?,?,?,?,?,?,?,?,'length')`).run(randomUUID(), session.runId, maxSeq + 1, 'model/request-attempt-finished@v1',
        attemptId, finished.activity_id!, finished.created_at!, dupPayload, sha256(dupPayload));
      assert.throws(duplicate, /UNIQUE/);
      db.exec('DROP INDEX request_attempt_event_once');
      duplicate();
    } finally { db.close(); }
    assert.throws(() => probe.store.agentStatus(probe.activity, session.runId), /ledger-evidence-gap/);
    assert.throws(() => probe.store.auditStore(probe.activity), /ledger-evidence-gap/);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

for (const fault of ['unknown tool outcome', 'missing final reply', 'truncated reply', 'contradictory finish reason'] as const)
  test(`episode verification rejects a corrupted transcript with completed terminal and ${fault}`, () => {
    const sandbox = createSandbox();
    const probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
    try {
      const budget = { ...DEFAULT_BUDGET, maxModelAttempts: 2, maxToolCalls: 16, maxTotalTokens: 65536, contextLimit: 32768 };
      const session = new ProbeSession(probe.store, probe.activity,
        { version: API_VERSION, binding: bindingOf(sandbox), source: probe.archive, transport: probe.transport }, budget);
      let toolSource!: ReturnType<typeof probe.archive.append>;
      let attemptId!: string;
      try {
        const prepared = session.prepare(randomUUID(), '执行构建并记录观察结果');
        const event = (value: Parameters<typeof probe.store.appendAgentEvent>[2]) => probe.store.appendAgentEvent(probe.activity, session.runId, value);
        event({ kind: 'opened', route: { provider: 'synthetic', model: 'none', route: 'local-counting', authNamespace: 'synthetic' } });
        event({ kind: 'input', source: prepared.input, mode: 'steer' });
        event({ kind: 'admitted', eventIds: [prepared.input.eventId] });
        event({ kind: 'bound', assemblyId: prepared.assemblyId, eventIds: [prepared.input.eventId] });
        const receipt = session.dispatch(prepared), okCall = randomUUID(), unknownCall = randomUUID(), argumentsHash = sha256(JSON.stringify({ query: 'logs' }));
        attemptId = receipt.attemptId;
        const response = probe.archive.append(attemptId, JSON.stringify({
          text: '', calls: [{ callId: okCall, name: 'source.search', argumentsHash }, { callId: unknownCall, name: 'source.search', argumentsHash }], stop: 'tools',
        }), 'assistant');
        event({ kind: 'response', attemptId: receipt.attemptId, source: response,
          calls: [{ callId: okCall, name: 'source.search', argumentsHash }, { callId: unknownCall, name: 'source.search', argumentsHash }] });
        event({ kind: 'tool-started', callId: okCall });
        toolSource = probe.archive.append(randomUUID(), JSON.stringify({ callId: okCall, outcome: 'success', modelResult: 'build-ok' }), 'tool');
        event({ kind: 'tool-result', result: { callId: okCall, argumentsHash, executionState: 'started', outcome: 'success', errorClass: null, source: toolSource } });
        event({ kind: 'tool-started', callId: unknownCall });
        const secondSource = probe.archive.append(randomUUID(), JSON.stringify({ callId: unknownCall, outcome: 'success', modelResult: 'step-2' }), 'tool');
        event({ kind: 'tool-result', result: { callId: unknownCall, argumentsHash, executionState: 'started', outcome: 'success', errorClass: null, source: secondSource } });
        if (fault === 'missing final reply') event({ kind: 'terminal', terminal: 'failed' });
        else if (fault === 'truncated reply') {
          const final = session.dispatch(session.prepare(randomUUID(), '总结本轮工具结果'));
          const source = probe.archive.append(final.attemptId, JSON.stringify({ text: '未完', calls: [], stop: 'length' }), 'assistant');
          event({ kind: 'response', attemptId: final.attemptId, source, calls: [] });
          event({ kind: 'terminal', terminal: 'needs-input' });
        } else completeToolRun(probe, session);
      } finally { session.close(); }
      const job = probe.store.queueCaptureBoundary(probe.activity, session.runId, attemptId)!;
      let lease = probe.store.claimCaptureJob(probe.activity, job.jobId, budget, 30000)!;
      probe.store.captureProposedMemory(lease, { type: 'episode', content: '本轮构建观察通过' });
      lease = probe.store.claimCaptureJob(probe.activity, job.jobId, budget, 30000)!;
      probe.store.searchCaptureSources(lease, 'build-ok');
      probe.store.expandCaptureSource(lease, { ref: toolSource, offset: 0, limit: 4096 });
      const db = new DatabaseSync(resourcesOf(sandbox).store.path);
      try {
        db.exec('DROP TRIGGER immutable_request_events_update');
        if (fault === 'unknown tool outcome')
          corruptLastEvent(db, session.runId, "agent_kind='tool-result'", "tool_outcome='unknown',payload=json_set(payload,'$.event.result.outcome','unknown')");
        else {
          if (fault !== 'missing final reply') contradictReply(db, session.runId, fault);
          if (fault !== 'contradictory finish reason')
            corruptLastEvent(db, session.runId, "agent_kind='terminal'", "agent_terminal='completed',payload=json_set(payload,'$.event.terminal','completed')");
        }
      } finally { db.close(); }
      const error = fault === 'missing final reply' ? /final-response-required/ : fault === 'unknown tool outcome' ? /unknown-tool/ : /ledger-evidence-gap/;
      assert.throws(() => probe.store.agentStatus(probe.activity, session.runId), error);
      assert.throws(() => probe.store.completeCaptureVerification(lease, { result: 'pass', evidence: [toolSource] }), error);
      assert.throws(() => probe.store.queueCaptureBoundary(probe.activity, session.runId), error);
      assert.throws(() => probe.store.auditStore(probe.activity), error);
    } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
  });
