import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AgentRun, DEFAULT_BUDGET } from '@euler/core';
import type { ModelReply, PurgeManifest, SourceAck } from '@euler/core';
import { openProbe } from '../src/probe.ts';
import { sendCommand, startCli } from '../src/process-driver.ts';
import { bindingOf, createSandboxSession, createSessionSandbox, openSandbox } from '../src/sandbox.ts';

const budget = { ...DEFAULT_BUDGET, contextLimit: 24000, maxTotalTokens: 96000 };
const route = { provider: 'fixture', model: 'policy-run-isolation', route: 'fixture', authNamespace: 'synthetic' };
const reply: ModelReply = { text: 'Synthetic check complete.', calls: [], stop: 'end' };
type Probe = ReturnType<typeof openProbe>;

function capture(probe: Probe, source: SourceAck, content: string) {
  return probe.store.captureMemory(probe.activity, source, content, { type: 'fact',
    scope: { kind: 'session', id: probe.binding.sessionId, resolved: false }, appliesTo: [] }).record;
}

function targetMemory(probe: Probe) {
  const source = probe.archive.append(randomUUID(), 'A synthetic observation for removal.');
  return capture(probe, source, `Synthetic target fact ${randomUUID()}.`);
}

function policyRun(probe: Probe, policyText: string, prompt: string) {
  const policy = probe.store.activatePolicy(probe.activity, probe.binding.ownerId, policyText);
  const run = new AgentRun(probe.store, probe.activity, { binding: probe.binding, source: probe.archive }, route, budget);
  run.receive(randomUUID(), prompt);
  const request = run.nextModel()!, attempt = run.startModel(request, request.payload);
  assert.equal(run.maySend(attempt.attemptId, request.payload), true);
  probe.transport.send(request.payload, attempt);
  run.finishModel(attempt.attemptId, reply);
  assert.equal(run.status().terminal, 'completed');
  const source = run.status().responses[0]!.source, original = probe.archive.read(source).text;
  assert.deepEqual(JSON.parse(original), reply);
  const ledger = probe.store.requestStatus(probe.activity, run.runId);
  assert.equal(ledger.assemblies[0]!.context?.policyContentHash, policy.contentHash);
  assert.equal(ledger.assemblies[0]!.context?.policyVersion, policy.version);
  assert.deepEqual(ledger.assemblies[0]!.usedMemories, []);
  return { policy, runId: run.runId, source, original, ledger };
}

function seedRuns(root: string) {
  const sandbox = openSandbox(root), bindingB = { ...bindingOf(sandbox), sessionId: randomUUID(), branchId: randomUUID() };
  createSandboxSession(sandbox, bindingB);
  const b = openProbe(sandbox, budget, undefined, bindingB, undefined, true);
  const policyTextB = 'Keep the independent synthetic B instruction.';
  const independent = (() => {
    try {
      const run = policyRun(b, policyTextB, 'Check the B inventory.');
      const candidate = capture(b, run.ledger.assemblies[0]!.sources[0]!, 'Independent B inventory decision.');
      const record = b.store.verifyMemory(b.activity, candidate.recordId, candidate, 'pass', [run.source]).record;
      return { ...run, record, archive: b.archive.events() };
    } finally { b.close(); }
  })();
  const a = openProbe(sandbox, budget, undefined, undefined, undefined, true);
  try {
    const target = targetMemory(a);
    const policyTextA = JSON.stringify({ recordId: target.recordId, content: target.content });
    a.archive.append(randomUUID(), policyTextA);
    a.archive.append(randomUUID(), policyTextA);
    const affected = policyRun(a, policyTextA, 'Check the A schedule.');
    assert.notEqual(affected.ledger.assemblies[0]!.payloadHash, independent.ledger.assemblies[0]!.payloadHash);
    assert.notEqual(affected.source.binding.sessionId, independent.source.binding.sessionId);
    assert.notEqual(affected.source.eventId, independent.source.eventId);
    assert.equal(affected.original, independent.original);
    assert.equal(affected.source.contentHash, independent.source.contentHash);
    const cleanText = 'Apply the clean replacement instruction.';
    const clean = a.store.activatePolicy(a.activity, a.binding.ownerId, cleanText);
    return { target, affected, independent, clean, cleanText, policyTextB };
  } finally { a.close(); }
}

function seedAck(root: string) {
  const sandbox = openSandbox(root), a = openProbe(sandbox, budget, undefined, undefined, undefined, true);
  const target = (() => { try { return targetMemory(a); } finally { a.close(); } })();
  const binding = { ...bindingOf(sandbox), sessionId: randomUUID(), branchId: randomUUID() };
  createSandboxSession(sandbox, binding);
  const b = openProbe(sandbox, budget, undefined, binding, undefined, true);
  try {
    const mirror = b.archive.append(target.source.eventId, 'A synthetic observation for removal.');
    assert.equal(mirror.hash, target.source.hash);
    assert.notEqual(mirror.locator, target.source.locator);
    const retained = capture(b, mirror, 'Independent fact supported by a separately archived observation.');
    const text = 'Independent observation with its own complete source identity.';
    const source = b.archive.append(target.recordId, text);
    const policyText = JSON.stringify({ evidence: Object.fromEntries(Object.entries(source).reverse()) });
    const policy = b.store.activatePolicy(b.activity, binding.ownerId, policyText);
    return { target, text, source, policyText, policy, retained };
  } finally { b.close(); }
}

function seed(root: string, kind: 'runs'): ReturnType<typeof seedRuns>;
function seed(root: string, kind: 'ack'): ReturnType<typeof seedAck>;
function seed(root: string, kind: 'runs' | 'ack') {
  const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'seed', root, kind],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

async function approvedPurge(root: string, recordId: string, inspect: (manifest: PurgeManifest) => void) {
  const purge = startCli(['purge', '--sandbox', root, '--record', recordId]);
  try {
    const preview = await purge.waitFor('purge-preview');
    inspect(preview.manifest as PurgeManifest);
    const logical = await sendCommand(purge, String(preview.phrase), 'purge-result');
    assert.equal(logical.status, 'logical-commit', JSON.stringify(logical));
    const complete = await sendCommand(purge, 'cleanup', 'purge-result');
    assert.equal(complete.status, 'controlled-complete', JSON.stringify(complete));
    assert.equal(complete.operationId, logical.operationId);
    assert.equal((await purge.exit).code, 0, purge.stderr());
  } finally {
    if (purge.child.exitCode === null && purge.child.signalCode === null) purge.child.kill();
    await purge.exit;
  }
}

if (process.argv[2] === 'seed') {
  const root = process.argv[3]!, kind = process.argv[4];
  assert.ok(kind === 'runs' || kind === 'ack');
  console.log(JSON.stringify(kind === 'runs' ? seedRuns(root) : seedAck(root)));
} else {
  test('purging historical policy A preserves an independent policy B run with an identical reply', async () => {
    const sandbox = createSessionSandbox(randomUUID(), randomUUID());
    try {
      const { target, affected, independent, clean, cleanText, policyTextB } = seed(sandbox.root, 'runs');
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        assert.deepEqual(manifest.records.map(r => r.recordId), [target.recordId]);
        assert.deepEqual(manifest.ownerPolicyVersions, [affected.policy]);
        const sources = manifest.carriers.filter(c => c.role === 'source').flatMap(c => c.entries.map(e => e.id));
        assert.ok(sources.includes(target.source.eventId));
        assert.ok(sources.includes(affected.source.eventId));
        assert.equal(sources.includes(independent.source.eventId), false);
      });
      const a = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        a.store.auditStore(a.activity);
        assert.throws(() => a.store.readMemory(a.activity, target.recordId));
        const events = a.archive.events().map(e => e.ack.eventId);
        assert.equal(events.includes(target.source.eventId), false);
        assert.equal(events.includes(affected.source.eventId), false);
        assert.deepEqual(a.store.activePolicy(a.activity), { ...clean, text: cleanText });
      } finally { a.close(); }
      const b = openProbe(sandbox, budget, undefined, independent.source.binding, undefined, true);
      try {
        assert.deepEqual(b.store.readMemory(b.activity, independent.record.recordId), independent.record);
        assert.equal(b.archive.read(independent.source).text, independent.original);
        assert.deepEqual(b.archive.events(), independent.archive);
        assert.deepEqual(b.store.requestStatus(b.activity, independent.runId), independent.ledger);
      } finally { b.close(); }
      const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
      try {
        assert.deepEqual(db.prepare('SELECT body FROM owner_policies ORDER BY version').all().map(r => r.body), [policyTextB, cleanText]);
        assert.deepEqual(db.prepare('SELECT run_id FROM request_runs WHERE redacted=1').all().map(r => r.run_id), [affected.runId]);
      } finally { db.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
  });

  test('a complete independent policy source ACK may use the target record UUID as its eventId', async () => {
    const sandbox = createSessionSandbox(randomUUID(), randomUUID());
    try {
      const { target, text, source, policy, policyText, retained } = seed(sandbox.root, 'ack');
      assert.equal(source.eventId, target.recordId);
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        assert.deepEqual(manifest.records.map(r => r.recordId), [target.recordId]);
        assert.deepEqual(manifest.ownerPolicyVersions ?? [], []);
        assert.ok(!manifest.carriers.some(c => c.role === 'source' && c.entries.some(e => e.id === source.eventId)));
      });
      const b = openProbe(sandbox, budget, undefined, source.binding, undefined, true);
      try {
        b.store.auditStore(b.activity);
        assert.equal(b.archive.read(source).text, text);
        assert.deepEqual(b.store.readMemory(b.activity, retained.recordId), retained);
        assert.deepEqual(b.store.activePolicy(b.activity), { ...policy, text: policyText });
      } finally { b.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
  });
}
