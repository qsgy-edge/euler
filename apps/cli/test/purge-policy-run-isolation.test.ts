import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AgentRun, CaptureRun, DEFAULT_BUDGET, GuidanceSession } from '@euler/core';
import type { ModelReply, PurgeManifest, SourceAck } from '@euler/core';
import { openProbe } from '../src/probe.ts';
import { cliEntry, sendCommand, startCli } from '../src/process-driver.ts';
import { bindingOf, createSandbox, createSandboxSession, createSessionSandbox, openSandbox } from '../src/sandbox.ts';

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

function archivedPolicyCopy(probe: Probe, target: ReturnType<typeof targetMemory>) {
  const text = JSON.stringify({ recordId: target.recordId, content: target.content });
  // Two ordinary archive entries share these bytes. A digest alone is not a policy identity.
  probe.archive.append(randomUUID(), text);
  probe.archive.append(randomUUID(), text);
  return text;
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
  const packet = probe.archive.append(randomUUID(), request.payload);
  assert.equal(packet.contentHash, request.payloadHash);
  return { policy, runId: run.runId, source, original, ledger, packet };
}

function seedRuns(root: string) {
  const sandbox = openSandbox(root), bindingB = { ...bindingOf(sandbox), sessionId: randomUUID(), branchId: randomUUID() };
  createSandboxSession(sandbox, bindingB);
  const b = openProbe(sandbox, budget, undefined, bindingB, undefined, true);
  const policyTextB = 'Keep the independent synthetic B instruction.';
  const independent = (() => {
    try {
      const run = policyRun(b, policyTextB, 'Check the B inventory.');
      const payloadReference = b.archive.append(randomUUID(), JSON.stringify({ payloadHash: run.ledger.assemblies[0]!.payloadHash }));
      const candidate = capture(b, run.ledger.assemblies[0]!.sources[0]!, 'Independent B inventory decision.');
      const record = b.store.verifyMemory(b.activity, candidate.recordId, candidate, 'pass', [run.source]).record;
      return { ...run, payloadReference, record, archive: b.archive.events() };
    } finally { b.close(); }
  })();
  const a = openProbe(sandbox, budget, undefined, undefined, undefined, true);
  try {
    const target = targetMemory(a);
    const policyTextA = archivedPolicyCopy(a, target);
    const affected = policyRun(a, policyTextA, 'Check the A schedule.');
    assert.notEqual(affected.ledger.assemblies[0]!.payloadHash, independent.ledger.assemblies[0]!.payloadHash);
    assert.notEqual(affected.source.binding.sessionId, independent.source.binding.sessionId);
    assert.notEqual(affected.source.eventId, independent.source.eventId);
    assert.equal(affected.original, independent.original);
    assert.equal(affected.source.contentHash, independent.source.contentHash);
    const payloadReference = a.archive.append(randomUUID(), JSON.stringify({ payloadHash: affected.ledger.assemblies[0]!.payloadHash }));
    const cleanText = 'Apply the clean replacement instruction.';
    const clean = a.store.activatePolicy(a.activity, a.binding.ownerId, cleanText);
    return { target, affected, independent, clean, cleanText, policyTextB, payloadReference };
  } finally { a.close(); }
}

function seedCandidateReference(root: string, kind: 'payload' | 'assembly' | 'packet' | 'record' = 'payload') {
  const { target, affected } = seedRuns(root);
  const a = openProbe(openSandbox(root), budget, undefined, undefined, undefined, true);
  try {
    const note = 'File the synthetic request receipt.';
    const source = kind === 'packet' ? affected.packet : a.archive.append(randomUUID(), note);
    const { assemblyId, payloadHash } = affected.ledger.assemblies[0]!;
    let citation: { recordId: string } | { assemblyId: string } | { payloadHash: string } = { payloadHash };
    if (kind === 'assembly') citation = { assemblyId };
    if (kind === 'record') citation = { recordId: target.recordId };
    const candidate = capture(a, source, JSON.stringify({ note, citation }));
    assert.ok(!a.archive.events().some(entry => entry.text === candidate.content));
    return { target, candidate, note, archive: a.archive.events(), runId: affected.runId, ledger: affected.ledger, policy: affected.policy };
  } finally { a.close(); }
}

function seedNestedSourceObject(root: string) {
  const probe = openProbe(openSandbox(root), budget, undefined, undefined, undefined, true);
  try {
    const note = JSON.stringify(`Synthetic stock count ${randomUUID()}`);
    const observation = `{"note":${note},"serial":12345678901234567891}`;
    const source = probe.archive.append(randomUUID(), observation);
    const target = capture(probe, source, 'File the synthetic stock count.');
    const copy = probe.archive.append(randomUUID(), `{"observation": { "serial":12345678901234567891,"note":${note} }}`);
    const independentText = `{"observation":{"serial":12345678901234567892,"note":${note}}}`;
    const independent = probe.archive.append(randomUUID(), independentText);
    return { target, copy, independent, independentText };
  } finally { probe.close(); }
}

function seedToolResult(root: string) {
  const sandbox = openSandbox(root), bindingB = { ...bindingOf(sandbox), sessionId: randomUUID(), branchId: randomUUID() };
  createSandboxSession(sandbox, bindingB);
  const toolRun = (probe: Probe, label: string) => {
    const run = new AgentRun(probe.store, probe.activity, { binding: probe.binding, source: probe.archive }, route, budget);
    run.receive(randomUUID(), `Check inventory ${label}.`);
    const request = run.nextModel()!, attempt = run.startModel(request, request.payload);
    assert.equal(run.maySend(attempt.attemptId, request.payload), true);
    probe.transport.send(request.payload, attempt);
    const id = 'inventory-check', text = `Inventory ${label} checked.`;
    run.finishModel(attempt.attemptId, { text: '', calls: [{ id, name: 'controlled.echo', arguments: { text } }], stop: 'tools' });
    assert.ok(run.startTool(id));
    run.finishTool(id, text);
    const source = run.status().tools.find(tool => tool.callId === id)!.result!.source!;
    const original = probe.archive.read(source).text;
    assert.deepEqual(JSON.parse(original), { callId: id, outcome: 'success', modelResult: text });
    run.cancel(); // No later request uses the result as context.
    const job = probe.store.queueCaptureBoundary(probe.activity, run.runId, attempt.attemptId)!;
    const lease = probe.store.claimCaptureJob(probe.activity, job.jobId, budget, 30000);
    assert.ok(lease, 'claim the tool boundary capture job in the synthetic project');
    const { record } = probe.store.captureProposedMemory(lease, { type: 'fact', content: JSON.stringify({ note: text, payloadHash: request.payloadHash }) });
    assert.ok(record);
    assert.deepEqual(record.source, source);
    return { record, original, runId: run.runId, ledger: probe.store.requestStatus(probe.activity, run.runId) };
  };
  const b = openProbe(sandbox, budget, undefined, bindingB, undefined, true);
  const independent = (() => { try { return toolRun(b, 'B'); } finally { b.close(); } })();
  const a = openProbe(sandbox, budget, undefined, undefined, undefined, true);
  try {
    // B's tool argument was independently produced before A's source existed.
    const original = a.archive.append(randomUUID(), JSON.stringify({ text: 'Inventory B checked.' }, null, 2));
    const target = capture(a, original, 'Synthetic target inventory fact.');
    const policy = a.store.activatePolicy(a.activity, a.binding.ownerId, archivedPolicyCopy(a, target));
    const affected = toolRun(a, 'A');
    assert.equal(affected.ledger.assemblies[0]!.context?.policyContentHash, policy.contentHash);
    a.store.activatePolicy(a.activity, a.binding.ownerId, 'Use the current synthetic inventory.');
    return { target, affected, independent, policy };
  } finally { a.close(); }
}

function seedNoClaimCapture(root: string) {
  const probe = openProbe(openSandbox(root), budget, undefined, undefined, undefined, true);
  try {
    const input = probe.archive.append(randomUUID(), '记住：本次临时盘点已完成。', 'user');
    const queued = probe.store.queueOwnerCapture(probe.activity, input);
    const lease = probe.store.claimCaptureJob(probe.activity, queued.jobId, budget, 30000);
    assert.ok(lease);
    const routes = [{ ...route, capability: 'standard' as const }];
    const run = new CaptureRun(probe.store, lease, probe.archive, { proposer: routes, verifier: routes }, undefined, 'capture-counting@1');
    const request = run.nextModel()!, attempt = run.startModel(request, request.payload);
    assert.ok(run.maySend(attempt.attemptId, request.payload));
    probe.transport.send(request.payload, attempt);
    const noClaim: ModelReply = { text: 'null', calls: [], stop: 'end' };
    run.finishModel(attempt.attemptId, noClaim);
    const job = run.status();
    assert.equal(job.stage, 'complete');
    assert.equal(job.reason, 'no-reusable-claim');
    assert.equal(job.record, null);
    const output = probe.archive.lookup(attempt.attemptId)!;
    assert.deepEqual(JSON.parse(probe.archive.read(output).text), noClaim);
    const archive = probe.archive.events(), ledger = probe.store.requestStatus(lease.activity, run.runId);
    // A later inventory has no outstanding items. Its empty list also occurs in the ordinary reply schema.
    const inventory = probe.archive.append(randomUUID(), JSON.stringify([]));
    const target = capture(probe, inventory, 'The synthetic inventory has no outstanding items.');
    return { target, job, input, output, archive, ledger };
  } finally { probe.close(); }
}

function seedForegroundRetrieval(root: string, name: 'source.search' | 'source.expand') {
  const sandbox = openSandbox(root), bindingB = { ...bindingOf(sandbox), sessionId: randomUUID(), branchId: randomUUID() };
  createSandboxSession(sandbox, bindingB);
  const retrieve = (probe: Probe, source: SourceAck, query: string) => {
    const run = new AgentRun(probe.store, probe.activity, { binding: probe.binding, source: probe.archive }, route, budget);
    run.receive(randomUUID(), 'Check the archived inventory note.');
    const request = run.nextModel()!, attempt = run.startModel(request, request.payload);
    assert.ok(run.maySend(attempt.attemptId, request.payload));
    probe.transport.send(request.payload, attempt);
    const id = 'inventory-note', args = name === 'source.search' ? { query, scope: 'session' } : { eventId: source.eventId, offset: 0, limit: 4096 };
    run.finishModel(attempt.attemptId, { text: '', calls: [{ id, name, arguments: args }], stop: 'tools' });
    assert.ok(run.startTool(id));
    const result = run.coreToolResult(id)!;
    assert.equal(result.outcome, 'success', result.modelResult);
    run.finishTool(id, result.modelResult, result.outcome);
    const output = run.status().tools[0]!.result!.source;
    const envelope = JSON.parse(probe.archive.read(output).text);
    assert.deepEqual(envelope, { callId: id, ...result });
    const body = JSON.parse(envelope.modelResult);
    if (name === 'source.search') assert.deepEqual(body.results.find((hit: { ref: SourceAck }) => hit.ref.eventId === source.eventId)?.ref, source);
    else assert.deepEqual(body.ref, source);
    run.cancel(); // The tool result is durable, but was never sent back to the model.
    const ledger = probe.store.requestStatus(probe.activity, run.runId);
    assert.equal(ledger.assemblies.length, 1);
    assert.ok(!ledger.assemblies[0]!.sources.some(ref => ref.eventId === source.eventId));
    return { output, runId: run.runId, ledger };
  };
  const b = openProbe(sandbox, budget, undefined, bindingB, undefined, true);
  const independent = (() => {
    try {
      const source = b.archive.append(randomUUID(), 'Quartz inventory was checked.');
      return { ...retrieve(b, source, 'Quartz'), archive: b.archive.events() };
    } finally { b.close(); }
  })();
  const a = openProbe(sandbox, budget, undefined, undefined, undefined, true);
  try {
    const source = a.archive.append(randomUUID(), 'Cobalt inventory was checked.');
    const target = capture(a, source, 'The synthetic stock count is complete.');
    return { target, affected: retrieve(a, source, 'Cobalt'), independent };
  } finally { a.close(); }
}

function seedPartialExcerpts(root: string) {
  const sandbox = openSandbox(root), binding = bindingOf(sandbox);
  const bindingB = { ...binding, sessionId: randomUUID(), branchId: randomUUID() };
  createSandboxSession(sandbox, bindingB);
  const content = `Synthetic inventory status ${randomUUID()}`;
  const archiveExcerpt = (probe: Probe, prefix: string) => {
    const raw = `${prefix}${content}. End of inventory.`;
    const ref = probe.archive.append(randomUUID(), raw);
    const range = { ref, offset: prefix.length, limit: content.length };
    const excerpt = probe.store.expandSource(probe.activity, range);
    assert.equal(excerpt.text, content);
    assert.equal(excerpt.truncated, true);
    assert.deepEqual(excerpt.ref, ref);
    const copy = probe.archive.append(randomUUID(), JSON.stringify(excerpt));
    return { range, raw, excerpt, copy };
  };
  const b = openProbe(sandbox, budget, undefined, bindingB, undefined, true);
  const independent = (() => { try { return archiveExcerpt(b, 'B inventory: '); } finally { b.close(); } })();
  const a = openProbe(sandbox, budget, undefined, binding, undefined, true);
  try {
    const affected = archiveExcerpt(a, 'From inventory A: ');
    const target = capture(a, affected.range.ref, content);
    return { target, affected, independent };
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
    const mirrorCopy = b.archive.append(randomUUID(), JSON.stringify({ nested: { source: mirror, content: b.archive.read(mirror).text } }));
    const excerpt = b.store.expandSource(b.activity, { ref: mirror, offset: 0, limit: 4096 });
    assert.equal(excerpt.text, b.archive.read(mirror).text);
    assert.deepEqual(excerpt.ref, mirror);
    const excerptCopy = b.archive.append(randomUUID(), JSON.stringify(excerpt));
    const text = 'Independent observation with its own complete source identity.';
    const source = b.archive.append(target.recordId, text, 'user');
    const intent = b.store.transitionIntent(b.activity, null, source, { status: 'active', step: 'review' }, text);
    assert.deepEqual(intent.goalInput, source);
    const policyText = JSON.stringify({ evidence: Object.fromEntries(Object.entries(source).reverse()) });
    const policy = b.store.activatePolicy(b.activity, binding.ownerId, policyText);
    return { target, text, source, policyText, policy, retained, mirrorCopy, excerpt, excerptCopy, intent };
  } finally { b.close(); }
}

function seedPolicyReference(root: string, historical: boolean) {
  const probe = openProbe(openSandbox(root), budget, undefined, undefined, undefined, true);
  try {
    const activate = (text: string) => probe.store.activatePolicy(probe.activity, probe.binding.ownerId, text);
    const target = targetMemory(probe), policy = activate(archivedPolicyCopy(probe, target));
    const text = JSON.stringify({ rule: 'Review the independent synthetic schedule.', ownerPolicy: policy });
    const reference = activate(text);
    const active = historical ? { ...activate('Use the current schedule.'), text: 'Use the current schedule.' } : { ...reference, text };
    return { target, reference, active };
  } finally { probe.close(); }
}

function seedGuidance(root: string) {
  const probe = openProbe(openSandbox(root), budget, undefined, undefined, undefined, true);
  try {
    const target = targetMemory(probe);
    const policy = probe.store.activatePolicy(probe.activity, probe.binding.ownerId, archivedPolicyCopy(probe, target));
    const session = new GuidanceSession(probe.store, probe.activity, probe.archive,
      { dataRoot: probe.activity.root, projects: [], sources: [], sharedSkills: null });
    const text = 'Review the synthetic schedule.', input = probe.archive.append(randomUUID(), text);
    probe.store.transitionIntent(probe.activity, null, input, { status: 'active', step: 'review' }, text);
    const assembly = session.prepare([]);
    assert.equal(assembly.status, 'ready');
    assert.deepEqual(assembly.snapshot.ownerPolicy, policy);
    const ledger = probe.store.requestStatus(probe.activity, session.runId);
    const source = ledger.assemblies.find(a => a.assemblyId === assembly.assemblyId)!.sources[1]!;
    assert.deepEqual(JSON.parse(probe.archive.read(source).text).ownerPolicy, policy);
    const cleanText = 'Use the current schedule.';
    const clean = probe.store.activatePolicy(probe.activity, probe.binding.ownerId, cleanText);
    return { target, policy, source, clean, cleanText };
  } finally { probe.close(); }
}

const seeds = { runs: seedRuns, 'candidate-reference': seedCandidateReference, 'no-claim': seedNoClaimCapture,
  'source.search': (root: string) => seedForegroundRetrieval(root, 'source.search'),
  'source.expand': (root: string) => seedForegroundRetrieval(root, 'source.expand'),
  'nested-source-object': seedNestedSourceObject, 'tool-result': seedToolResult,
  'record-reference': (root: string) => seedCandidateReference(root, 'record'), ack: seedAck, guidance: seedGuidance,
  'assembly-reference': (root: string) => seedCandidateReference(root, 'assembly'),
  'packet-reference': (root: string) => seedCandidateReference(root, 'packet'), 'partial-excerpts': seedPartialExcerpts,
  'active-reference': (root: string) => seedPolicyReference(root, false),
  'historical-reference': (root: string) => seedPolicyReference(root, true) };

function seed<K extends keyof typeof seeds>(root: string, kind: K): ReturnType<(typeof seeds)[K]> {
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

function assertPurgeRejected(root: string, recordId: string, reason: string) {
  const result = spawnSync(process.execPath, [cliEntry, 'purge', '--sandbox', root, '--record', recordId],
    { input: '', encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  const observations = result.stdout.trim().split(/\r?\n/u).map(line => JSON.parse(line));
  assert.equal(observations.some(item => item.event === 'purge-preview'), false, 'must reject before asking for approval');
  const rejected = observations.find(item => item.event === 'purge-rejected');
  assert.equal(rejected?.reason, reason);
  assert.equal(rejected.cleanup, 'not-started');
}

if (process.argv[2] === 'seed') {
  const root = process.argv[3]!, kind = process.argv[4];
  assert.ok(kind && Object.hasOwn(seeds, kind));
  console.log(JSON.stringify(seeds[kind as keyof typeof seeds](root)));
} else {
  test('purging historical policy A preserves an independent policy B run with an identical reply', async () => {
    const sandbox = createSessionSandbox(randomUUID(), randomUUID());
    try {
      const { target, affected, independent, clean, cleanText, policyTextB, payloadReference } = seed(sandbox.root, 'runs');
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        assert.deepEqual(manifest.records.map(r => r.recordId), [target.recordId]);
        assert.deepEqual(manifest.ownerPolicyVersions, [affected.policy]);
        const sources = manifest.carriers.filter(c => c.role === 'source').flatMap(c => c.entries.map(e => e.id));
        assert.ok(sources.includes(target.source.eventId));
        assert.ok(sources.includes(affected.source.eventId));
        assert.ok(sources.includes(affected.packet.eventId), 'include the archived request packet');
        assert.equal(sources.includes(independent.packet.eventId), false);
        assert.ok(sources.includes(payloadReference.eventId), 'include the source referencing the affected request payload');
        assert.equal(sources.includes(independent.payloadReference.eventId), false);
        assert.equal(sources.includes(independent.source.eventId), false);
      });
      const a = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        a.store.auditStore(a.activity);
        assert.throws(() => a.store.readMemory(a.activity, target.recordId));
        const events = a.archive.events().map(e => e.ack.eventId);
        assert.equal(events.includes(target.source.eventId), false);
        assert.equal(events.includes(affected.source.eventId), false);
        assert.equal(events.includes(payloadReference.eventId), false);
        assert.equal(events.includes(affected.packet.eventId), false);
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

  test('purge rejects a candidate referencing the affected request when its source is independent', () => {
    const sandbox = createSessionSandbox(randomUUID(), randomUUID());
    try {
      const { target, candidate, note } = seed(sandbox.root, 'candidate-reference');
      assertPurgeRejected(sandbox.root, target.recordId, 'purge-request-reference-ownership-unresolved');
      const a = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        a.store.auditStore(a.activity);
        assert.deepEqual(a.store.readMemory(a.activity, target.recordId), target);
        assert.deepEqual(a.store.readMemory(a.activity, candidate.recordId), candidate);
        assert.equal(a.archive.read(candidate.source).text, note);
      } finally { a.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
  });

  for (const [kind, reason] of [['assembly-reference', 'purge-request-reference-ownership-unresolved'],
    ['record-reference', 'purge-memory-source-ownership-unresolved']] as const) test(`${kind} cannot authorize erasing an independent source`, () => {
    const sandbox = createSessionSandbox(randomUUID(), randomUUID());
    try {
      const { target, candidate, archive, runId, ledger } = seed(sandbox.root, kind);
      assertPurgeRejected(sandbox.root, target.recordId, reason);
      const a = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        a.store.auditStore(a.activity);
        assert.deepEqual(a.store.readMemory(a.activity, target.recordId), target);
        assert.deepEqual(a.store.readMemory(a.activity, candidate.recordId), candidate);
        assert.deepEqual(a.archive.events(), archive);
        assert.deepEqual(a.store.requestStatus(a.activity, runId), ledger);
      } finally { a.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
  });

  test('a candidate sourced from the affected request packet is previewed and purged with it', async () => {
    const sandbox = createSessionSandbox(randomUUID(), randomUUID());
    try {
      const { target, candidate, policy } = seed(sandbox.root, 'packet-reference');
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        assert.deepEqual(manifest.records.map(r => r.recordId).sort(), [target.recordId, candidate.recordId].sort());
        assert.deepEqual(manifest.ownerPolicyVersions, [policy]);
        assert.ok(manifest.carriers.some(c => c.role === 'source' && c.entries.some(e => e.id === candidate.source.eventId && e.hash === candidate.source.hash)));
      });
      const a = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        a.store.auditStore(a.activity);
        for (const record of [target, candidate]) {
          assert.throws(() => a.store.readMemory(a.activity, record.recordId));
          assert.equal(a.archive.events().some(e => e.ack.eventId === record.source.eventId), false);
        }
      } finally { a.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
  });

  test('purge removes an archive entry containing the original source object without an explicit reference', async () => {
    const sandbox = createSessionSandbox(randomUUID(), randomUUID());
    try {
      const { target, copy, independent, independentText } = seed(sandbox.root, 'nested-source-object');
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        const entries = manifest.carriers.filter(c => c.role === 'source').flatMap(c => c.entries);
        assert.ok(entries.some(e => e.id === copy.eventId && e.hash === copy.hash));
        assert.equal(entries.some(e => e.id === independent.eventId), false);
      });
      const probe = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        probe.store.auditStore(probe.activity);
        assert.equal(probe.archive.events().some(e => e.ack.eventId === copy.eventId), false);
        assert.equal(probe.archive.read(independent).text, independentText);
      } finally { probe.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
  });

  test('purge includes a candidate sourced from the affected tool result but preserves the independent run', async () => {
    const sandbox = createSandbox();
    try {
      const { target, affected, independent, policy } = seed(sandbox.root, 'tool-result');
      const result = affected.record.source;
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        assert.deepEqual(manifest.ownerPolicyVersions, [policy]);
        assert.deepEqual(manifest.records.map(r => r.recordId).sort(), [target.recordId, affected.record.recordId].sort());
        const entries = manifest.carriers.filter(c => c.role === 'source').flatMap(c => c.entries);
        assert.ok(entries.some(e => e.id === result.eventId && e.hash === result.hash));
        assert.equal(entries.some(e => e.id === independent.record.source.eventId), false);
      });
      const a = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        a.store.auditStore(a.activity);
        assert.throws(() => a.store.readMemory(a.activity, affected.record.recordId));
        assert.equal(a.archive.events().some(e => e.ack.eventId === result.eventId), false);
      } finally { a.close(); }
      const b = openProbe(sandbox, budget, undefined, independent.record.source.binding, undefined, true);
      try {
        assert.deepEqual(b.store.readMemory(b.activity, independent.record.recordId), independent.record);
        assert.equal(b.archive.read(independent.record.source).text, independent.original);
        assert.deepEqual(b.store.requestStatus(b.activity, independent.runId), independent.ledger);
      } finally { b.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
  });

  test('an earlier no-claim capture survives purge of a later empty inventory', async () => {
    const sandbox = createSandbox();
    try {
      const { target, job, input, output, archive, ledger } = seed(sandbox.root, 'no-claim');
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        assert.deepEqual(manifest.records.map(r => r.recordId), [target.recordId]);
        const entries = manifest.carriers.filter(c => c.role === 'source').flatMap(c => c.entries);
        assert.ok(entries.some(e => e.id === target.source.eventId && e.hash === target.source.hash));
        for (const ref of [input, output]) assert.equal(entries.some(e => e.id === ref.eventId), false);
        // This capture was the only request run in the sandbox.
        assert.equal(manifest.database.some(item => item.table === 'request_runs'), false);
        assert.equal(manifest.carriers.some(c => c.role === 'receiver'), false);
      });
      const probe = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        probe.store.auditStore(probe.activity);
        assert.throws(() => probe.store.readMemory(probe.activity, target.recordId));
        assert.deepEqual(probe.archive.events(), archive);
        assert.deepEqual(probe.store.reconcileCaptureJob(probe.activity, job.jobId), ledger);
        assert.deepEqual(probe.store.readCaptureJob(probe.activity, job.jobId), job);
        assert.equal(probe.transport.query(ledger.attempts[0]!).outcome, 'received');
      } finally { probe.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
  });

  for (const name of ['source.search', 'source.expand'] as const) test(`purge includes a final foreground ${name} result for the target source`, async () => {
    const sandbox = createSandbox();
    try {
      const { target, affected, independent } = seed(sandbox.root, name);
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        const entries = manifest.carriers.filter(c => c.role === 'source').flatMap(c => c.entries);
        for (const ref of [target.source, affected.output]) assert.ok(entries.some(e => e.id === ref.eventId && e.hash === ref.hash), `missing ${ref.locator}`);
        assert.equal(entries.some(e => e.id === independent.output.eventId), false);
      });
      const a = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        a.store.auditStore(a.activity);
        assert.throws(() => a.store.readMemory(a.activity, target.recordId));
        for (const ref of [target.source, affected.output]) assert.equal(a.archive.lookup(ref.eventId), null);
      } finally { a.close(); }
      const b = openProbe(sandbox, budget, undefined, independent.output.binding, undefined, true);
      try {
        assert.deepEqual(b.archive.events(), independent.archive);
        assert.deepEqual(b.store.requestStatus(b.activity, independent.runId), independent.ledger);
      } finally { b.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
  });

  test('matching partial expandSource text is removed only for the affected source and range', async () => {
    const sandbox = createSessionSandbox(randomUUID(), randomUUID());
    try {
      const { target, affected, independent } = seed(sandbox.root, 'partial-excerpts');
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        const entries = manifest.carriers.filter(c => c.role === 'source').flatMap(c => c.entries);
        for (const ack of [affected.range.ref, affected.copy]) assert.ok(entries.some(e => e.id === ack.eventId && e.hash === ack.hash));
        for (const ack of [independent.range.ref, independent.copy]) assert.equal(entries.some(e => e.id === ack.eventId), false);
      });
      const a = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        a.store.auditStore(a.activity);
        const ids = a.archive.events().map(e => e.ack.eventId);
        assert.equal(ids.includes(affected.copy.eventId), false);
        assert.equal(ids.includes(affected.range.ref.eventId), false);
        assert.throws(() => a.store.readMemory(a.activity, target.recordId));
      } finally { a.close(); }
      const b = openProbe(sandbox, budget, undefined, independent.range.ref.binding, undefined, true);
      try {
        assert.equal(b.archive.read(independent.range.ref).text, independent.raw);
        assert.deepEqual(b.store.expandSource(b.activity, independent.range), independent.excerpt);
        assert.equal(b.archive.read(independent.copy).text, JSON.stringify(independent.excerpt));
      } finally { b.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
  });

  for (const kind of ['active-reference', 'historical-reference'] as const) {
    test(`purge rejects an independently published ${kind} to the affected policy`, () => {
      const sandbox = createSessionSandbox(randomUUID(), randomUUID());
      try {
        const { target, reference, active } = seed(sandbox.root, kind);
        const reason = kind === 'active-reference' ? 'purge-active-owner-policy-replacement-required' : 'purge-owner-policy-ownership-unresolved';
        const checkRejected = () => assertPurgeRejected(sandbox.root, target.recordId, `${reason}:${reference.version}`);
        checkRejected();
        // A fresh preview must still encounter the same independent historical publication.
        if (kind === 'historical-reference') checkRejected();
        const probe = openProbe(sandbox, budget, undefined, undefined, undefined, true);
        try {
          assert.deepEqual(probe.store.readMemory(probe.activity, target.recordId), target);
          assert.deepEqual(probe.store.activePolicy(probe.activity), active);
        } finally { probe.close(); }
      } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
    });
  }

  test('approved purge removes the guidance snapshot referencing a historical owner policy', async () => {
    const sandbox = createSessionSandbox(randomUUID(), randomUUID());
    try {
      const { target, policy, source, clean, cleanText } = seed(sandbox.root, 'guidance');
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        assert.deepEqual(manifest.records.map(r => r.recordId), [target.recordId]);
        assert.deepEqual(manifest.ownerPolicyVersions, [policy]);
        assert.ok(manifest.carriers.some(c => c.role === 'source' && c.entries.some(e => e.id === source.eventId && e.hash === source.hash)),
          'include the guidance snapshot source in the manifest before approval');
      });
      const probe = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        probe.store.auditStore(probe.activity);
        assert.equal(probe.archive.events().some(e => e.ack.eventId === source.eventId), false);
        assert.throws(() => probe.store.readMemory(probe.activity, target.recordId));
        assert.deepEqual(probe.store.activePolicy(probe.activity), { ...clean, text: cleanText });
      } finally { probe.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
  });

  test('a complete independent policy source ACK may use the target record UUID as its eventId', async () => {
    const sandbox = createSessionSandbox(randomUUID(), randomUUID());
    try {
      const { target, text, source, policy, policyText, retained, mirrorCopy, excerpt, excerptCopy, intent } = seed(sandbox.root, 'ack');
      assert.equal(source.eventId, target.recordId);
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        assert.deepEqual(manifest.records.map(r => r.recordId), [target.recordId]);
        assert.deepEqual(manifest.ownerPolicyVersions ?? [], []);
        const selected = manifest.carriers.filter(c => c.role === 'source').flatMap(c => c.entries.map(e => e.id));
        assert.equal(selected.includes(source.eventId), false);
        assert.equal(selected.includes(excerptCopy.eventId), false);
      });
      const b = openProbe(sandbox, budget, undefined, source.binding, undefined, true);
      try {
        b.store.auditStore(b.activity);
        assert.equal(b.archive.read(source).text, text);
        assert.deepEqual(b.store.recoverIntent(b.activity), intent);
        assert.deepEqual(JSON.parse(b.archive.read(excerptCopy).text), excerpt);
        assert.deepEqual(b.store.expandSource(b.activity, { ref: retained.source, offset: 0, limit: 4096 }), excerpt);
        assert.deepEqual(b.store.readMemory(b.activity, retained.recordId), retained);
        const { nested } = JSON.parse(b.archive.read(mirrorCopy).text);
        assert.deepEqual(nested.source, retained.source);
        assert.equal(nested.content, b.archive.read(retained.source).text);
        assert.deepEqual(b.store.activePolicy(b.activity), { ...policy, text: policyText });
      } finally { b.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
  });
}
