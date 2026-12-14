import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { API_VERSION } from '@euler/core';
import { createSandbox, createSandboxSession, bindingOf } from '../src/sandbox.ts';
import { openProbe } from '../src/probe.ts';
import { backupSandbox } from '../src/backup.ts';
import { runBackupCli } from './support/backup-cli.ts';
import { compareCandidate, evolutionBudget, observedTask, verifiedCandidate } from './support/memory-evolution.ts';
import { approvedSourceUnit, saveApprovedProposal } from './support/source-publication.ts';

const evidence = new Map<string, string>();
function fixture(name: string) {
  const sandbox = createSandbox(), root = process.env.EULER_BACKUP_RELATIONS_EVIDENCE;
  if (root) {
    const path = join(root, String(evidence.size + 1).padStart(2, '0'));
    mkdirSync(path, { recursive: true }); evidence.set(sandbox.root, path);
    writeFileSync(join(path, 'case.json'), JSON.stringify({ name, root: sandbox.root }, null, 2));
  }
  return sandbox;
}
function preserve(root: string, stage: string) {
  const path = evidence.get(root);
  if (path) cpSync(root, join(path, stage), { recursive: true, filter: source => !source.endsWith('-shm') });
}
function discardFixture(root: string) {
  preserve(root, 'final');
  rmSync(root, { recursive: true, force: true });
}

function damage(root: string, table: string, action: (db: DatabaseSync) => void) {
  preserve(root, 'before');
  const db = new DatabaseSync(join(root, 'probe.sqlite'));
  try {
    db.function('euler_store_writer', () => 1);
    for (const row of db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name=? AND sql LIKE '%UPDATE%'").all(table))
      db.exec(`DROP TRIGGER "${String(row.name).replaceAll('"', '""')}"`);
    action(db);
    assert.equal(db.prepare('PRAGMA quick_check').get()!.quick_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); }
  preserve(root, 'damaged');
}

for (const field of ['adapter', 'authorized-at', 'execution-owner']) test(`audit rejects a request whose frozen ${field} disagrees`, t => {
  const sandbox = fixture(t.name);
  const probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  const other = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const turn = probe.session.prepare(randomUUID(), 'A synthetic attempt with a frozen request identity');
    const runId = probe.session.runId;
    const attempt = probe.store.startRequestAttempt(probe.activity, { runId, assemblyId: turn.assemblyId,
      payloadHash: turn.payloadHash, byteLength: Buffer.byteLength(turn.payload), adapterVersion: API_VERSION });
    const table = field === 'adapter' ? 'request_attempts' : field === 'authorized-at' ? 'request_runs' : 'execution_events';
    damage(sandbox.root, table, db => {
      if (field === 'adapter') db.prepare("UPDATE request_attempts SET adapter_version='unsupported@1' WHERE attempt_id=?").run(attempt.attemptId);
      else if (field === 'authorized-at') db.prepare("UPDATE request_runs SET authorized_at='2099-01-01T00:00:00.000Z' WHERE run_id=?").run(runId);
      else db.prepare("UPDATE execution_events SET activity_id=? WHERE attempt_id=? AND kind='attempt-bound'").run(other.activity.id, attempt.attemptId);
    });
    assert.throws(() => probe.store.auditStore(probe.activity), /ledger-evidence-gap/);
  } finally { other.store.close(); probe.store.close(); discardFixture(sandbox.root); }
});

for (const verdict of ['pass', 'block']) for (const field of ['digest', 'source-row'])
test(`reading and auditing reject a comparison ${verdict} with corrupt ${field}`, t => {
  const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const first = verifiedCandidate(probe, '本项目在 Windows 使用 PowerShell', { appliesTo: ['platform:win32'] }).record!;
    probe.store.promoteMemory(probe.activity, first.recordId, first);
    const second = verifiedCandidate(probe, '本项目在 Linux 使用 Bash', { appliesTo: ['platform:linux'] });
    probe.store.promoteMemory(probe.activity, second.record!.recordId, second.record!);
    const settled = compareCandidate(probe, second.jobId, 'distinct')!;
    damage(sandbox.root, field === 'digest' ? 'verification_runs' : 'verification_evidence', db => {
      const row = db.prepare("SELECT verification_run_id AS run_id FROM memory_events WHERE kind='comparison' AND json_extract(payload,'$.result')=? LIMIT 1").get(verdict)!;
      if (field === 'digest') db.prepare('UPDATE verification_runs SET evidence_hash=? WHERE run_id=?').run('0'.repeat(64), row.run_id!);
      else db.prepare('UPDATE verification_evidence SET hash=? WHERE run_id=?').run('0'.repeat(64), row.run_id!);
    });
    assert.throws(() => probe.store.readMemory(probe.activity, settled.record!.recordId),
      field === 'digest' ? /comparison-evidence-gap/ : /evidence-reference-gap/);
    assert.throws(() => probe.store.auditStore(probe.activity), /comparison-evidence-gap|evidence-reference-gap|verification-evidence-gap/);
  } finally { probe.store.close(); discardFixture(sandbox.root); }
});

test('a comparison cannot be moved to a different head of the same claim', t => {
  const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const first = verifiedCandidate(probe, '本项目保留原始日志').record!;
    probe.store.promoteMemory(probe.activity, first.recordId, first);
    const second = verifiedCandidate(probe, '本项目保存原始日志');
    const candidate = second.record!;
    probe.store.promoteMemory(probe.activity, candidate.recordId, candidate);
    compareCandidate(probe, second.jobId, 'same-claim');
    damage(sandbox.root, 'memory_events', db => {
      assert.equal(db.prepare(`UPDATE memory_events SET comparison_origin_id=(
        SELECT event_id FROM memory_events WHERE record_id=? AND kind='capture')
        WHERE record_id=? AND kind='comparison' AND verification_run_id IS NOT NULL`)
        .run(candidate.recordId, candidate.recordId).changes, 1);
    });
    assert.throws(() => probe.store.readMemory(probe.activity, candidate.recordId), /comparison-evidence-gap|memory-evidence-gap/);
    assert.throws(() => probe.store.auditStore(probe.activity), /comparison-evidence-gap|memory-evidence-gap/);
  } finally { probe.store.close(); discardFixture(sandbox.root); }
});

test('file inventory remains available for recovery when a non-file run loses its received attempt', t => {
  const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const task = observedTask(probe, sandbox, [], 'completed');
    damage(sandbox.root, 'request_attempts', db => {
      assert.equal(db.prepare("UPDATE request_attempts SET outcome='unknown-sent' WHERE run_id=?").run(task.runId).changes, 1);
    });
    assert.deepEqual(probe.store.maintenanceStatus().controlledFiles, []);
    assert.throws(() => probe.store.auditStore(probe.activity), /ledger-evidence-gap/);
  } finally { probe.store.close(); discardFixture(sandbox.root); }
});

test('a fast-lane retry cannot activate after losing its typed job range', t => {
  const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const input = probe.archive.append(randomUUID(), '记住决定：运行时固定为 Node 24');
    assert.equal(probe.store.rememberMemory(probe.activity, { input, hostInfo: 'unavailable' }).reason, 'host-info-unavailable');
    damage(sandbox.root, 'capture_job_sources', db => {
      db.exec('DROP TRIGGER immutable_capture_job_sources_delete');
      assert.equal(db.prepare('DELETE FROM capture_job_sources WHERE source_event_id=?').run(input.eventId).changes, 1);
    });
    assert.throws(() => probe.store.rememberMemory(probe.activity, { input, hostInfo: 'durable' }), /capture-evidence-gap/);
  } finally { probe.store.close(); discardFixture(sandbox.root); }
});

for (const fault of ['rewound pointer', 'cleared pointer', 'missing work'])
test(`audit rejects a blocked comparison with ${fault}`, t => {
  const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    verifiedCandidate(probe, '本项目保留原始日志');
    verifiedCandidate(probe, '本项目记录结构化日志');
    const job = verifiedCandidate(probe, '本项目保存原始日志');
    probe.store.promoteMemory(probe.activity, job.record!.recordId, job.record!);
    const previous = compareCandidate(probe, job.jobId, 'distinct');
    assert.equal(previous.stage, 'comparing');
    const lease = probe.store.claimCaptureJob(probe.activity, job.jobId, evolutionBudget, 30000)!;
    assert.equal(probe.store.completeCaptureVerification(lease, { result: 'evidence-gap', evidence: [] }).stage, 'blocked');
    probe.store.auditStore(probe.activity);
    damage(sandbox.root, 'capture_work', db => {
      if (fault === 'missing work') assert.equal(db.prepare('DELETE FROM capture_work WHERE job_id=?').run(job.jobId).changes, 1);
      else assert.equal(db.prepare('UPDATE capture_work SET comparison_event_id=? WHERE job_id=?')
        .run(fault === 'cleared pointer' ? null : previous.record!.headEventId, job.jobId).changes, 1);
    });
    assert.throws(() => probe.store.auditStore(probe.activity), /comparison-evidence-gap/);
  } finally { probe.store.close(); discardFixture(sandbox.root); }
});

test('audit rejects a capture work comparison linked to an unrelated event', t => {
  const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const first = verifiedCandidate(probe, '本项目保留原始日志').record!;
    probe.store.promoteMemory(probe.activity, first.recordId, first);
    const second = verifiedCandidate(probe, '本项目保存原始日志');
    probe.store.promoteMemory(probe.activity, second.record!.recordId, second.record!);
    damage(sandbox.root, 'capture_work', db => {
      for (const column of ['comparison_event_id', 'expected_head_id', 'record_id'])
        assert.throws(() => db.prepare(`UPDATE capture_work SET ${column}=NULL WHERE job_id=?`).run(second.jobId), /CHECK/);
      const event = db.prepare("SELECT event_id FROM memory_events WHERE record_id=? AND kind='capture'").get(second.record!.recordId)!;
      assert.equal(db.prepare("UPDATE capture_work SET comparison_event_id=? WHERE job_id=? AND stage='comparing'").run(event.event_id!, second.jobId).changes, 1);
    });
    assert.throws(() => probe.store.auditStore(probe.activity), /comparison-evidence-gap/);
  } finally { probe.store.close(); discardFixture(sandbox.root); }
});

for (const field of ['record_id','expanded_offset','expanded_limit','coordinator_pid'] as const)
  test(`SQLite rejects a missing capture or fence counterpart: ${field}`, t => {
    const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
    try {
      const job = verifiedCandidate(probe, '本项目保留原始日志');
      const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
      try {
        db.function('euler_store_writer', () => 1);
        if (field === 'coordinator_pid') {
          assert.throws(() => db.prepare(`UPDATE owner_fences SET state='closing',coordinator='c',coordinator_pid=NULL,
            coordinator_incarnation='i',coordinator_started_at='t',coordinator_stream=?,coordinator_activity=?`)
            .run(probe.activity.streamId, probe.activity.id), /CHECK/);
        } else if (field === 'record_id') {
          db.exec('DROP TRIGGER immutable_capture_jobs_update');
          assert.throws(() => db.prepare("UPDATE capture_jobs SET status='captured',record_id=?,target_record_id=NULL WHERE job_id=?")
            .run(job.record!.recordId, job.jobId), /CHECK/);
        } else {
          assert.throws(() => db.prepare(`UPDATE capture_work_sources SET ${field}=NULL WHERE job_id=? AND expanded=1`).run(job.jobId), /CHECK/);
        }
      } finally { db.close(); }
    } finally { probe.close(); discardFixture(sandbox.root); }
  });

test('audit and read reject a missing typed job range even before claiming work', t => {
  const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const job = probe.store.queueOwnerCapture(probe.activity, probe.archive.append(randomUUID(), '记住：保留日志'));
    damage(sandbox.root, 'capture_job_sources', db => {
      db.exec('DROP TRIGGER immutable_capture_job_sources_delete');
      assert.equal(db.prepare('DELETE FROM capture_job_sources WHERE job_id=?').run(job.jobId).changes, 1);
    });
    assert.throws(() => probe.store.readCaptureJob(probe.activity, job.jobId), /capture-evidence-gap/);
    assert.throws(() => probe.store.auditStore(probe.activity), /capture-evidence-gap/);
  } finally { probe.store.close(); discardFixture(sandbox.root); }
});

for (const fault of ['event', 'run', 'both', 'missing event'] as const)
  test(`ordinary verification rejects invalid pass evidence: ${fault}`, t => {
    const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
    try {
      const record = verifiedCandidate(probe, '本项目保留原始日志').record!;
      damage(sandbox.root, 'memory_events', db => {
        if (fault === 'missing event') {
          rewriteMemoryEventPayload(db, record.headEventId, payload => { payload.kind = 'capture'; }, ",kind='capture',verification_run_id=NULL");
          return;
        }
        if (fault !== 'run') rewriteMemoryEventPayload(db, record.headEventId, payload => { payload.evidence = []; });
        if (fault !== 'event') {
          db.exec('DROP TRIGGER immutable_verification_runs_update; DROP TRIGGER immutable_verification_evidence_delete');
          assert.equal(db.prepare("UPDATE verification_runs SET evidence_json='[]',evidence_hash=? WHERE run_id=?")
            .run(createHash('sha256').update('[]').digest('hex'), record.verificationRunId).changes, 1);
          assert.equal(db.prepare('DELETE FROM verification_evidence WHERE run_id=?').run(record.verificationRunId).changes, 1);
        }
      });
      assert.throws(() => probe.store.readMemory(probe.activity, record.recordId), /verification-evidence-gap/);
      assert.throws(() => probe.store.auditStore(probe.activity), /verification-evidence-gap/);
    } finally { probe.store.close(); discardFixture(sandbox.root); }
  });

test('audit rejects workspace membership whose owner disagrees with its project', t => {
  const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const workspaceId = randomUUID();
    probe.store.bindWorkspace(probe.activity, workspaceId, [sandbox.fixture.projectId]);
    damage(sandbox.root, 'workspaces', db => db.prepare('UPDATE workspaces SET owner_id=? WHERE workspace_id=?').run(randomUUID(), workspaceId));
    assert.throws(() => probe.store.auditStore(probe.activity), /guidance-scope-unresolved/);
  } finally { probe.store.close(); discardFixture(sandbox.root); }
});

for (const kind of ['sessioN','job','missing']) test(`a corrupt recovery owner kind ${kind} cannot reopen an old session`, t => {
  const sandbox = fixture(t.name);
  try {
    assert.equal(runBackupCli(sandbox.root, 'run').status, 0);
    const backed = runBackupCli(sandbox.root, 'backup'); assert.equal(backed.status, 0, backed.stderr);
    const id = backed.events.find(e => e.event === 'backup-result').snapshot.id;
    const restored = runBackupCli(sandbox.root, 'restore-snapshot', ['--snapshot', id]); assert.equal(restored.status, 0, restored.stdout + restored.stderr);
    assert.equal(runBackupCli(sandbox.root, 'run').status, 1);
    damage(sandbox.root, 'store_recovered_owners', db => {
      if (kind === 'missing') {
        db.exec('DROP TRIGGER immutable_store_recovered_owners_delete');
        assert.equal(db.prepare("DELETE FROM store_recovered_owners WHERE kind='session' AND owner_id=?").run(sandbox.fixture.sessionId).changes, 1);
      } else assert.equal(db.prepare("UPDATE store_recovered_owners SET kind=? WHERE kind='session' AND owner_id=?").run(kind, sandbox.fixture.sessionId).changes, 1);
    });
    const result = runBackupCli(sandbox.root, 'run');
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.events.find(e => e.event === 'error').reason, /snapshot-recovery-evidence-gap|recovered-stream-blocked/);
    assert.throws(() => {
      const probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
      try { probe.archive.events(); } finally { probe.close(); }
    }, /snapshot-recovery-evidence-gap/);
  } finally { discardFixture(sandbox.root); }
});

test('migration checkpoint rejects a corrupt existing snapshot catalog digest', async t => {
  const sandbox = fixture(t.name);
  try {
    assert.equal(runBackupCli(sandbox.root, 'run').status, 0);
    const saved = await backupSandbox(sandbox);
    damage(sandbox.root, 'store_snapshots', db => db.prepare('UPDATE store_snapshots SET digest=? WHERE snapshot_id=?').run('0'.repeat(64), saved.snapshot!.id));
    await assert.rejects(() => backupSandbox(sandbox, 'migration'), /snapshot-manifest-mismatch/);
  } finally { discardFixture(sandbox.root); }
});

function discovery(probe: ReturnType<typeof openProbe>, projectId: string) {
  const text = 'Atlas source for an authorized query';
  const ref = probe.archive.append(randomUUID(), text);
  probe.store.publishSourceUnit(probe.activity, approvedSourceUnit(probe, { ref, projectId, kind: 'source', offset: 0, length: text.length }));
  probe.store.drainSourceProjection(probe.activity);
  const intent = probe.store.readIntent(probe.activity)!;
  const targets = { [projectId]: { component: 'engine' } };
  const approval = probe.archive.append(randomUUID(), JSON.stringify({ schema: 'memory-discovery-approval@1',
    intentId: intent.intentId, goalEventId: intent.goalInput.eventId, projectIds: [projectId], targets, maxResults: 8, maxBytes: 131072 }));
  return probe.store.authorizeMemoryDiscovery(probe.activity, approval, [projectId], 8, targets);
}

for (const state of ['active','revoked']) for (const field of ['digest','target'])
  test(`audit rejects corrupt ${field} in a ${state} discovery grant`, t => {
    const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
    try {
      const { grantId } = discovery(probe, sandbox.fixture.projectId);
      if (state === 'revoked') probe.store.revokeMemoryDiscovery(probe.activity, grantId);
      damage(sandbox.root, field === 'digest' ? 'memory_discovery_grants' : 'memory_discovery_targets', db => {
        if (field === 'digest') db.prepare('UPDATE memory_discovery_grants SET consent_hash=? WHERE grant_id=?').run('0'.repeat(64), grantId);
        else db.prepare("UPDATE memory_discovery_targets SET component='other' WHERE grant_id=?").run(grantId);
      });
      assert.throws(() => probe.store.auditStore(probe.activity), /discovery-not-authorized/);
    } finally { probe.store.close(); discardFixture(sandbox.root); }
  });

test('audit reads historical discovery approval in its own project and session', t => {
  const sandbox = fixture(t.name);
  const binding = { ...bindingOf(sandbox), projectId: randomUUID(), sessionId: randomUUID(), branchId: randomUUID() };
  createSandboxSession(sandbox, binding);
  const origin = openProbe(sandbox, undefined, undefined, binding, undefined, true);
  const reader = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const { grantId } = discovery(origin, binding.projectId);
    const intent = origin.store.readIntent(origin.activity)!;
    const done = origin.archive.append(randomUUID(), 'Complete the approved task');
    origin.store.transitionIntent(origin.activity, intent.eventId, done, { status: 'completed', step: 'done' });
    assert.throws(() => reader.store.assertMemoryDiscovery(reader.activity, grantId), /discovery-not-authorized/);
    reader.store.auditStore(reader.activity);
  } finally { reader.store.close(); origin.store.close(); discardFixture(sandbox.root); }
});

for (const field of ['request_hash','page_hash']) test(`audit rejects a source query receipt with corrupt ${field}`, t => {
  const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const { grantId } = discovery(probe, sandbox.fixture.projectId);
    const request = { query: 'Atlas', grantId, queryId: randomUUID() };
    const page = probe.store.searchSources(probe.activity, request);
    assert.equal(page.results.length, 1);
    damage(sandbox.root, 'source_query_receipts', db => {
      assert.equal(db.prepare(`UPDATE source_query_receipts SET ${field}=? WHERE grant_id=? AND query_id=?`)
        .run('0'.repeat(64), grantId, request.queryId).changes, 1);
    });
    assert.throws(() => probe.store.assertSourceSearchResult(probe.activity, request, page), /source-query-result-stale|source-query-evidence-gap/);
    assert.throws(() => probe.store.auditStore(probe.activity), /source-query-evidence-gap/);
  } finally { probe.store.close(); discardFixture(sandbox.root); }
});

for (const field of ['intent','source','proposal','feedback']) test(`audit rejects a corrupted ${field} idempotency key`, t => {
  const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const tables = { intent: ['intent_events','transition_hash'], source: ['source_units','request_hash'],
      proposal: ['evolution_proposals','request_hash'], feedback: ['feedback_events','identity_hash'] } as const;
    if (field === 'intent') {
      const goal = probe.archive.append(randomUUID(), 'Preserve the original transition identity');
      probe.store.transitionIntent(probe.activity, null, goal, { status: 'active', step: 'first' }, 'Preserve the original transition identity');
    } else if (field === 'source') discovery(probe, sandbox.fixture.projectId);
    else if (field === 'proposal') {
      const ref = probe.archive.append(randomUUID(), 'Evidence for a synthetic proposal');
      saveApprovedProposal(probe, { target: 'AGENTS.md', expectedChange: 'Keep local logs', owner: sandbox.fixture.ownerId,
        scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true }, evidenceRefs: [ref],
        evaluation: { schema: 'evaluation-contract@1', level: 'L0', assertions: ['Keep the log'] } });
    } else {
      const input = probe.archive.append(randomUUID(), '记住偏好：在本机保留日志');
      const result = probe.store.rememberMemory(probe.activity, { input, hostInfo: 'durable' });
      assert.equal(result.status, 'activated');
      const record = result.record!;
      const feedback = probe.archive.append(randomUUID(), JSON.stringify({ schema: 'memory-feedback@1', kind: 'user_helpful',
        recordId: record.recordId, revisionId: record.revisionId, headEventId: record.headEventId }));
      probe.store.recordMemoryFeedback(probe.activity, record.recordId, record, feedback);
    }
    const [table, column] = tables[field as keyof typeof tables];
    damage(sandbox.root, table, db => assert.equal(db.prepare(`UPDATE ${table} SET ${column}=?`).run('0'.repeat(64)).changes, 1));
    assert.throws(() => probe.store.auditStore(probe.activity), /intent-evidence-gap|source-evidence-gap|proposal-evidence-gap|feedback-evidence-gap/);
  } finally { probe.store.close(); discardFixture(sandbox.root); }
});

test('audit rejects capture work referencing another execution owner', t => {
  const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const job = verifiedCandidate(probe, '本项目保存合成日志');
    const runId = probe.session.runId;
    damage(sandbox.root, 'capture_work', db => assert.equal(db.prepare('UPDATE capture_work SET run_id=? WHERE job_id=?').run(runId, job.jobId).changes, 1));
    assert.throws(() => probe.store.auditStore(probe.activity), /request-scope-mismatch/);
  } finally { probe.store.close(); discardFixture(sandbox.root); }
});

function rewriteMemoryEventPayload(db: DatabaseSync, eventId: string, mutate: (payload: Record<string, unknown>) => void, extraSql = '', extraParams: (string | number | null)[] = []) {
  for (const row of db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name='projection_jobs' AND sql LIKE '%UPDATE%'").all())
    db.exec(`DROP TRIGGER "${String(row.name).replaceAll('"', '""')}"`);
  const row = db.prepare('SELECT payload FROM memory_events WHERE event_id=?').get(eventId)!;
  const parsed = JSON.parse(String(row.payload)) as Record<string, unknown>;
  mutate(parsed);
  const payload = JSON.stringify(parsed);
  const hash = createHash('sha256').update(payload).digest('hex');
  assert.equal(db.prepare(`UPDATE memory_events SET payload=?,payload_hash=?${extraSql} WHERE event_id=?`)
    .run(payload, hash, ...extraParams, eventId).changes, 1);
  for (const job of db.prepare('SELECT job_id,payload FROM projection_jobs WHERE event_id=?').all(eventId)) {
    const manifest = JSON.parse(String(job.payload)) as { events: Record<string, unknown>[] };
    manifest.events = manifest.events.map(event => event.eventId === eventId ? parsed : event);
    const next = JSON.stringify(manifest);
    db.prepare('UPDATE projection_jobs SET payload=?,payload_hash=? WHERE job_id=?')
      .run(next, createHash('sha256').update(next).digest('hex'), job.job_id!);
  }
}

test('audit and comparison replay reject nulled same_claim_candidate_id even when payload is rehashed', t => {
  const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const peers = [
      verifiedCandidate(probe, '本项目保留原始日志'),
      verifiedCandidate(probe, '本项目记录结构化日志'),
    ].sort((a, b) => a.record!.recordId.localeCompare(b.record!.recordId));
    const candidate = verifiedCandidate(probe, '本项目保存原始日志');
    probe.store.promoteMemory(probe.activity, candidate.record!.recordId, candidate.record!);
    const lease1 = probe.store.claimCaptureJob(probe.activity, candidate.jobId, evolutionBudget, 30000)!;
    const firstComparison = probe.store.captureComparison(lease1)!;
    assert.equal(firstComparison.peer.recordId, peers[0]!.record!.recordId);
    assert.equal(firstComparison.relation, 'same-claim');
    probe.store.searchCaptureSources(lease1, '本项目');
    for (const ref of [candidate.source, firstComparison.peer.source]) probe.store.expandCaptureSource(lease1, { ref, offset: 0, limit: 4096 });
    const mid = probe.store.completeCaptureVerification(lease1, { result: 'pass', evidence: [candidate.source, firstComparison.peer.source] });
    assert.equal(mid.stage, 'comparing');
    damage(sandbox.root, 'memory_events', db => {
      const row = db.prepare(`SELECT event_id FROM memory_events
        WHERE record_id=? AND kind='comparison' AND same_claim_candidate_id=?`)
        .get(candidate.record!.recordId, peers[0]!.record!.recordId)!;
      rewriteMemoryEventPayload(db, String(row.event_id), payload => {
        (payload.input as { peer: { lifecycle: string } }).peer.lifecycle = 'active';
      }, ',same_claim_candidate_id=NULL,same_claim_candidate_head_id=NULL');
    });
    assert.throws(() => probe.store.auditStore(probe.activity), /comparison-evidence-gap|memory-evidence-gap/);
  } finally { probe.store.close(); discardFixture(sandbox.root); }
});

for (const field of ['relation', 'replacements'] as const)
  test(`forging comparison checkpoint ${field} JSON cannot bypass typed comparison replay`, t => {
    const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
    try {
      const peers = [
        verifiedCandidate(probe, '本项目保留原始日志'),
        verifiedCandidate(probe, '本项目记录结构化日志'),
      ].sort((a, b) => a.record!.recordId.localeCompare(b.record!.recordId));
      const candidate = verifiedCandidate(probe, '本项目保存原始日志');
      probe.store.promoteMemory(probe.activity, candidate.record!.recordId, candidate.record!);
      const lease1 = probe.store.claimCaptureJob(probe.activity, candidate.jobId, evolutionBudget, 30000)!;
      const firstComparison = probe.store.captureComparison(lease1)!;
      probe.store.searchCaptureSources(lease1, '本项目');
      for (const ref of [candidate.source, firstComparison.peer.source]) probe.store.expandCaptureSource(lease1, { ref, offset: 0, limit: 4096 });
      const mid = probe.store.completeCaptureVerification(lease1, { result: 'pass', evidence: [candidate.source, firstComparison.peer.source] });
      assert.equal(mid.stage, 'comparing');
      damage(sandbox.root, 'memory_events', db => {
        const work = db.prepare('SELECT comparison_event_id FROM capture_work WHERE job_id=?').get(candidate.jobId)!;
        rewriteMemoryEventPayload(db, String(work.comparison_event_id), payload => {
          const state = payload.comparison as { relation: string; replacements: string[] };
          if (field === 'relation') state.relation = 'supersedes';
          else state.replacements = [peers[1]!.record!.recordId];
        });
      });
      if (field === 'relation') {
        assert.equal(probe.store.claimCaptureJob(probe.activity, candidate.jobId, evolutionBudget, 30000), null);
      } else {
        assert.throws(() => {
          const lease2 = probe.store.claimCaptureJob(probe.activity, candidate.jobId, evolutionBudget, 30000);
          if (lease2) probe.store.captureComparison(lease2);
        }, /comparison-evidence-gap|memory-evidence-gap/);
      }
      assert.throws(() => probe.store.auditStore(probe.activity), /comparison-evidence-gap|memory-evidence-gap/);
    } finally { probe.store.close(); discardFixture(sandbox.root); }
  });

test('emptying activate payload.previous JSON does not hide a superseded memory from feedback rollback', t => {
  const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const first = verifiedCandidate(probe, '本项目保存原始日志').record!;
    const previous = probe.store.promoteMemory(probe.activity, first.recordId, first).record;
    const second = verifiedCandidate(probe, '本项目现决定保存详细原始日志');
    probe.store.promoteMemory(probe.activity, second.record!.recordId, second.record!);
    for (const relation of ['same-claim', 'distinct', 'supersedes']) {
      const lease = probe.store.claimCaptureJob(probe.activity, second.jobId, evolutionBudget, 30000)!;
      probe.store.searchCaptureSources(lease, '本项目');
      for (const ref of [first.source, second.source]) probe.store.expandCaptureSource(lease, { ref, offset: 0, limit: 4096 });
      probe.store.completeCaptureVerification(lease, { result: relation === 'supersedes' ? 'pass' : 'block', evidence: [first.source, second.source] });
    }
    const current = probe.store.readCaptureJob(probe.activity, second.jobId).record!;
    damage(sandbox.root, 'memory_events', db => {
      rewriteMemoryEventPayload(db, current.headEventId, payload => { payload.previous = []; });
    });
    const feedback = probe.archive.append(randomUUID(), JSON.stringify({ schema: 'memory-feedback@1', kind: 'user_wrong',
      recordId: current.recordId, revisionId: current.revisionId, headEventId: current.headEventId }), 'user');
    probe.store.recordMemoryFeedback(probe.activity, current.recordId, current, feedback);
    assert.deepEqual(probe.store.listEligibleMemories(probe.activity).map(record => record.recordId), [previous.recordId]);
  } finally { probe.store.close(); discardFixture(sandbox.root); }
});

test('tampering comparison_peers.peer_head_id to an earlier head of the same peer fails closed', t => {
  const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const first = verifiedCandidate(probe, '本项目保留原始日志').record!;
    const active = probe.store.promoteMemory(probe.activity, first.recordId, first).record;
    const second = verifiedCandidate(probe, '本项目保存原始日志');
    probe.store.promoteMemory(probe.activity, second.record!.recordId, second.record!);
    damage(sandbox.root, 'comparison_peers', db => {
      const earlier = db.prepare("SELECT event_id FROM memory_events WHERE record_id=? AND kind='capture'").get(active.recordId)!;
      assert.equal(db.prepare('UPDATE comparison_peers SET peer_head_id=? WHERE peer_record_id=?')
        .run(earlier.event_id!, active.recordId).changes, 1);
    });
    assert.throws(() => probe.store.claimCaptureJob(probe.activity, second.jobId, evolutionBudget, 30000), /comparison-evidence-gap/);
    assert.throws(() => probe.store.auditStore(probe.activity), /comparison-evidence-gap/);
  } finally { probe.store.close(); discardFixture(sandbox.root); }
});

for (const tamper of ['superseded-by', 'comparison-link'] as const)
  test(`tampering supersede ${tamper} fails closed on feedback rollback and audit`, t => {
    const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
    try {
      const first = verifiedCandidate(probe, '本项目保存原始日志').record!;
      probe.store.promoteMemory(probe.activity, first.recordId, first);
      const second = verifiedCandidate(probe, '本项目现决定保存详细原始日志');
      probe.store.promoteMemory(probe.activity, second.record!.recordId, second.record!);
      for (const relation of ['same-claim', 'distinct', 'supersedes']) {
        const lease = probe.store.claimCaptureJob(probe.activity, second.jobId, evolutionBudget, 30000)!;
        probe.store.searchCaptureSources(lease, '本项目');
        for (const ref of [first.source, second.source]) probe.store.expandCaptureSource(lease, { ref, offset: 0, limit: 4096 });
        probe.store.completeCaptureVerification(lease, { result: relation === 'supersedes' ? 'pass' : 'block', evidence: [first.source, second.source] });
      }
      const current = probe.store.readCaptureJob(probe.activity, second.jobId).record!;
      damage(sandbox.root, 'memory_events', db => {
        if (tamper === 'superseded-by') {
          assert.equal(db.prepare("UPDATE memory_events SET superseded_by=? WHERE record_id=? AND kind='supersede'")
            .run(first.recordId, first.recordId).changes, 1);
        } else {
          assert.equal(db.prepare("UPDATE memory_events SET comparison_event_id=NULL WHERE record_id=? AND kind='supersede'")
            .run(first.recordId).changes, 1);
        }
      });
      const feedback = probe.archive.append(randomUUID(), JSON.stringify({ schema: 'memory-feedback@1', kind: 'user_wrong',
        recordId: current.recordId, revisionId: current.revisionId, headEventId: current.headEventId }), 'user');
      assert.throws(() => probe.store.recordMemoryFeedback(probe.activity, current.recordId, current, feedback), /comparison-evidence-gap|memory-evidence-gap/);
      assert.throws(() => probe.store.auditStore(probe.activity), /comparison-evidence-gap|memory-evidence-gap/);
    } finally { probe.store.close(); discardFixture(sandbox.root); }
  });

for (const field of ['automatic', 'lane'] as const)
  test(`tampering typed memory_events.${field} fails closed`, t => {
    const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
    try {
      const input = probe.archive.append(randomUUID(), '记住偏好：在本机保留日志');
      const remembered = probe.store.rememberMemory(probe.activity, { input, hostInfo: 'durable' });
      assert.equal(remembered.status, 'activated');
      const record = remembered.record!;
      damage(sandbox.root, 'memory_events', db => {
        if (field === 'automatic') {
          assert.equal(db.prepare('UPDATE memory_events SET automatic=0 WHERE event_id=?').run(record.headEventId).changes, 1);
        } else {
          assert.equal(db.prepare('UPDATE memory_events SET lane=NULL WHERE event_id=?').run(record.headEventId).changes, 1);
        }
      });
      if (field === 'automatic') {
        assert.throws(() => probe.store.rollbackMemory(probe.activity, record.recordId, record, record.headEventId), /memory-evidence-gap|rollback-not-actionable/);
        assert.throws(() => probe.store.readActivationBatch(probe.activity, remembered.batchId!), /memory-evidence-gap|batch-evidence-gap/);
      } else {
        assert.throws(() => probe.store.readMemory(probe.activity, record.recordId), /memory-evidence-gap/);
      }
      assert.throws(() => probe.store.auditStore(probe.activity), /memory-evidence-gap/);
    } finally { probe.store.close(); discardFixture(sandbox.root); }
  });

test('flipping a request_events row kind to run-sealed with nulled facts fails closed', t => {
  const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const runId = randomUUID();
    probe.store.authorizeRequestRun(probe.activity, runId, { budget: evolutionBudget, intent: null, relatedRunId: null });
    probe.store.markRequestRecoveryGap(probe.activity, runId);
    probe.store.sealRequestRun(probe.activity, runId);
    damage(sandbox.root, 'request_events', db => {
      assert.equal(db.prepare("UPDATE request_events SET kind='run-sealed' WHERE run_id=? AND kind='run-recovery-gap'")
        .run(runId).changes, 1);
    });
    assert.throws(() => probe.store.authorizeRequestRun(probe.activity, randomUUID(),
      { budget: evolutionBudget, intent: null, relatedRunId: runId }), /ledger-evidence-gap/);
    assert.throws(() => probe.store.auditStore(probe.activity), /ledger-evidence-gap/);
  } finally { probe.store.close(); discardFixture(sandbox.root); }
});

for (const origin of ['foreign','non-current peer'] as const)
  test(`audit rejects a ${origin} raw source in capture_work_sources on a comparing job`, t => {
    const sandbox = fixture(t.name), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
    try {
      const peers = [verifiedCandidate(probe, '本项目保留原始日志'), verifiedCandidate(probe, '本项目记录结构化日志')];
      const second = verifiedCandidate(probe, '本项目保存原始日志');
      probe.store.promoteMemory(probe.activity, second.record!.recordId, second.record!);
      const lease = probe.store.claimCaptureJob(probe.activity, second.jobId, evolutionBudget, 30000)!;
      const current = probe.store.captureComparison(lease)!.peer;
      const foreign = origin === 'foreign' ? probe.archive.append(randomUUID(), '无关记录')
        : peers.find(peer => peer.record!.recordId !== current.recordId)!.source;
      const refJson = JSON.stringify(foreign);
      const len = Array.from(probe.archive.read(foreign).text).length;
      const digest = createHash('sha256').update(JSON.stringify([second.jobId, 0, foreign.binding.sessionId, foreign.eventId, null, 0, len, refJson])).digest('hex');
      damage(sandbox.root, 'capture_work_sources', db => {
        db.prepare('INSERT INTO capture_work_sources VALUES (?,?,?,?,?,?,?,0,NULL,NULL,?,?,NULL)')
          .run(second.jobId, 0, foreign.binding.sessionId, foreign.eventId, null, 0, len, refJson, digest);
      });
      assert.throws(() => probe.store.auditStore(probe.activity), /capture-evidence-gap/);
    } finally { probe.store.close(); discardFixture(sandbox.root); }
  });

test('dropping a corroboration source from forget suppression payload JSON cannot bypass typed suppression', t => {
  const sandbox = fixture(t.name);
  const initial = bindingOf(sandbox);
  const secondBinding = { ...initial, sessionId: randomUUID() };
  createSandboxSession(sandbox, secondBinding);
  let probe = openProbe(sandbox, undefined, undefined, initial, undefined, true);
  try {
    const firstInput = probe.archive.append(randomUUID(), '记住偏好：在本机保留日志');
    const remembered = probe.store.rememberMemory(probe.activity, { input: firstInput, hostInfo: 'durable' });
    assert.equal(remembered.status, 'activated');
    probe.close();
    probe = openProbe(sandbox, undefined, undefined, secondBinding, undefined, true);
    const corroboratedInput = probe.archive.append(randomUUID(), '记住偏好：在本机保留日志');
    probe.store.rememberMemory(probe.activity, { input: corroboratedInput, hostInfo: 'durable' });
    const head = probe.store.readMemory(probe.activity, remembered.record!.recordId);
    const forgotten = probe.store.forgetMemory(probe.activity, head.recordId, head).record;
    damage(sandbox.root, 'memory_events', db => {
      rewriteMemoryEventPayload(db, forgotten.headEventId, payload => {
        const sup = payload.suppression as { sources: unknown[] };
        sup.sources = [sup.sources[0]!];
      });
    });
    const repeated = probe.archive.append(randomUUID(), '记住偏好：在本机保留日志');
    assert.throws(() => probe.store.rememberMemory(probe.activity, { input: repeated, hostInfo: 'durable' }), /memory-evidence-gap|memory-suppressed/);
  } finally { probe.close(); discardFixture(sandbox.root); }
});

for (const target of ['request-budget', 'assembly-sources', 'assembly-memories', 'verification-source-units'] as const)
  test(`tampering typed ${target} fails closed`, t => {
    const sandbox = fixture(t.name);
    const initial = bindingOf(sandbox);
    const auxBinding = { ...initial, sessionId: randomUUID() };
    createSandboxSession(sandbox, auxBinding);
    let probe = openProbe(sandbox, undefined, undefined, auxBinding, undefined, true);
    try {
      const auxText = '已发布来源单元佐证：本项目保存原始日志';
      const aux = probe.archive.append(randomUUID(), auxText);
      const unit = probe.store.publishSourceUnit(probe.activity, approvedSourceUnit(probe, { ref: aux, projectId: initial.projectId,
        kind: 'report-section', offset: 0, length: Array.from(auxText).length }));
      probe.store.drainSourceProjection(probe.activity);
      probe.close();
      probe = openProbe(sandbox, undefined, undefined, initial, undefined, true);
      const verified = verifiedCandidate(probe, '本项目保存原始日志', { evidence: [aux] });
      const active = probe.store.promoteMemory(probe.activity, verified.record!.recordId, verified.record!).record;
      const prepared = probe.session.prepare(randomUUID(), '本项目日志规则？', [active]);
      probe.session.dispatch(prepared);
      const runId = probe.session.runId;
      assert.equal(probe.store.readMemoryFeedback(probe.activity, active.recordId).injected.length, 1);
      if (target === 'request-budget') {
        damage(sandbox.root, 'request_runs', db => {
          assert.equal(db.prepare('UPDATE request_runs SET max_tool_calls=max_tool_calls+1 WHERE run_id=?').run(runId).changes, 1);
        });
        assert.throws(() => probe.store.requestStatus(probe.activity, runId), /ledger-evidence-gap/);
        assert.throws(() => probe.store.auditStore(probe.activity), /ledger-evidence-gap/);
      } else if (target === 'assembly-sources') {
        damage(sandbox.root, 'request_assembly_sources', db => {
          assert.equal(db.prepare("UPDATE request_assembly_sources SET locator='different'").run().changes, 1);
        });
        assert.throws(() => probe.store.requestStatus(probe.activity, runId), /ledger-evidence-gap/);
        assert.throws(() => probe.store.auditStore(probe.activity), /ledger-evidence-gap/);
      } else if (target === 'assembly-memories') {
        damage(sandbox.root, 'request_assembly_memories', db => {
          db.exec('DROP TRIGGER immutable_request_assembly_memories_delete');
          assert.equal(db.prepare('DELETE FROM request_assembly_memories WHERE record_id=?').run(active.recordId).changes, 1);
        });
        assert.throws(() => probe.store.readMemoryFeedback(probe.activity, active.recordId), /ledger-evidence-gap/);
        assert.throws(() => probe.store.auditStore(probe.activity), /ledger-evidence-gap/);
      } else {
        damage(sandbox.root, 'verification_source_units', db => {
          db.exec('DROP TRIGGER immutable_verification_source_units_delete');
          assert.equal(db.prepare('DELETE FROM verification_source_units WHERE unit_id=?').run(unit.unitId).changes, 1);
        });
        assert.throws(() => probe.store.readMemory(probe.activity, active.recordId), /verification-evidence-gap/);
        assert.throws(() => probe.store.auditStore(probe.activity), /verification-evidence-gap/);
      }
    } finally { probe.store.close(); discardFixture(sandbox.root); }
  });
