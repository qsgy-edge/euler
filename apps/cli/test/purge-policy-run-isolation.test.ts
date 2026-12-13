import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AgentRun, CaptureRun, DEFAULT_BUDGET, fileIdentity, GuidanceSession, requireProject, sha256, sourceEventId } from '@euler/core';
import type { EvolutionProposal, FileCapability, ModelReply, PurgeManifest, SourceAck, SourceSearchPage, ToolCall } from '@euler/core';
import { pumpAgent } from '../src/agent-pump.ts';
import { createFileToolHost } from '../src/file-tools.ts';
import { backupSandbox } from '../src/backup.ts';
import { retrievalFixture } from './support/retrieval-fixture.ts';
import { saveApprovedProposal } from './support/source-publication.ts';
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
  const request = run.nextModel()!, attempt = run.startModel(request, request.payload, probe.transport.kind);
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
      const prepared = new AgentRun(b.store, b.activity, { binding: b.binding, source: b.archive }, route, budget);
      prepared.receive(randomUUID(), 'Check the B inventory.');
      const request = prepared.nextModel()!;
      prepared.cancel(); // The owner stops this separate request before dispatch.
      const assemblyOnly = b.store.requestStatus(b.activity, prepared.runId);
      assert.equal(assemblyOnly.assemblies.length, 1);
      assert.equal(assemblyOnly.assemblies[0]!.payloadHash, request.payloadHash);
      assert.deepEqual(assemblyOnly.attempts, []);
      const payloadReference = b.archive.append(randomUUID(), JSON.stringify({ payloadHash: run.ledger.assemblies[0]!.payloadHash }));
      const candidate = capture(b, run.ledger.assemblies[0]!.sources[0]!, 'Independent B inventory decision.');
      const record = b.store.verifyMemory(b.activity, candidate.recordId, candidate, 'pass', [run.source]).record;
      return { ...run, payloadReference, record, assemblyOnly, archive: b.archive.events() };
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

function seedResume(root: string, legacy = false, unpaired: false | 'structured' | 'shared-text' | 'nested-text' | 'target-id' | 'old-command' = false) {
  const probe = openProbe(openSandbox(root), budget, undefined, undefined, undefined, true);
  try {
    const host = { binding: probe.binding, source: probe.archive };
    const parent = new AgentRun(probe.store, probe.activity, host, route, budget);
    parent.receive(randomUUID(), 'Prepare the independent plan.'); parent.cancel();
    const recovery = { relatedRunId: parent.runId, acceptDuplicateRisk: false };
    if (unpaired) {
      const target = targetMemory(probe);
      let input: string;
      if (unpaired === 'shared-text') input = probe.archive.read(target.source).text;
      else if (unpaired === 'target-id') input = 'Continue the unrelated request.';
      else if (unpaired === 'nested-text') input = JSON.stringify({ notes: [{ message: target.content }] });
      else input = JSON.stringify({ recordId: target.recordId, revisionId: target.revisionId, content: target.content });
      if (unpaired === 'shared-text') probe.archive.append(randomUUID(), input);
      const raw = JSON.stringify({ ...recovery, relatedRunId: unpaired === 'target-id' ? target.recordId : randomUUID(), input });
      const command = probe.archive.append(sourceEventId('resume-command', randomUUID()), '/resume ' +
        (unpaired === 'old-command' ? raw.slice(0, -1) + ',"input":"unrelated delivery"}' : raw));
      return { command, target, parent: probe.store.requestStatus(probe.activity, parent.runId) };
    }
    const input = 'Check the recovery notes.', id = randomUUID();
    const command = probe.archive.append(legacy ? randomUUID() : sourceEventId('resume-command', id), '/resume ' + JSON.stringify({ ...recovery, input }));
    const child = new AgentRun(probe.store, probe.activity, host, route, budget, { recovery });
    const target = capture(probe, child.receive(id, input), 'The recovery note needs attention.'); child.cancel();
    return { command, target, parent: probe.store.requestStatus(probe.activity, parent.runId) };
  } finally { probe.close(); }
}

function seedInterruptedReply(root: string, grantBound = false) {
  const probe = openProbe(openSandbox(root), budget, undefined, undefined, undefined, true);
  try {
    let discoveryGrantId: string | undefined;
    if (grantBound) {
      const goalText = 'Read the approved inventory archive.', goal = probe.archive.append(randomUUID(), goalText);
      const intent = probe.store.transitionIntent(probe.activity, null, goal, { status: 'active', step: 'analysis' }, goalText);
      const projectIds = [requireProject(probe.binding)];
      const consent = probe.archive.append(randomUUID(), JSON.stringify({ schema: 'memory-discovery-approval@1',
        intentId: intent.intentId, goalEventId: goal.eventId, projectIds, targets: {}, maxResults: 8, maxBytes: 131072 }));
      discoveryGrantId = probe.store.authorizeMemoryDiscovery(probe.activity, consent, projectIds, 8).grantId;
    }
    const run = new AgentRun(probe.store, probe.activity, { binding: probe.binding, source: probe.archive, ...(discoveryGrantId && { discoveryGrantId }) }, route, budget);
    run.receive(randomUUID(), 'Check the current independent inventory.');
    const request = run.nextModel()!, attempt = run.startModel(request, request.payload, probe.transport.kind);
    assert.ok(run.maySend(attempt.attemptId, request.payload));
    probe.transport.send(request.payload, attempt);
    const queued = run.receive(randomUUID(), 'Review the forecast on the next round.', 'queue');
    const target = capture(probe, queued, 'The forecast review was queued.');
    if (grantBound) run.finishModel(attempt.attemptId, reply);
    // Without the grant, stop between archiving the reply and settling its attempt.
    const output = grantBound ? run.status().responses[0]!.source : probe.archive.append(attempt.attemptId, JSON.stringify(reply), 'assistant');
    const ledger = probe.store.requestStatus(probe.activity, run.runId);
    assert.equal(ledger.attempts[0]!.outcome, grantBound ? 'received' : 'unknown-sent');
    assert.ok(!ledger.assemblies[0]!.sources.some(ref => ref.locator === queued.locator));
    const retained = grantBound ? null : capture(probe, output, 'File the independent inventory.');
    return { target, output, runId: run.runId, ledger, retained };
  } finally { probe.close(); }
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
    const ledger = probe.store.requestStatus(lease.activity, run.runId);
    const prepared = new AgentRun(probe.store, probe.activity, { binding: probe.binding, source: probe.archive }, route, budget);
    prepared.receive(randomUUID(), 'Review the inventory schedule.');
    const summaries = probe.store.correctionModelSummaries(probe.activity);
    assert.deepEqual(summaries, []);
    const independentRequest = prepared.nextModel()!;
    prepared.cancel();
    const assemblyOnly = probe.store.requestStatus(probe.activity, prepared.runId);
    assert.deepEqual(assemblyOnly.assemblies.map(a => a.assemblyId), [independentRequest.assemblyId]);
    assert.deepEqual(assemblyOnly.attempts, []);
    const operationHash = assemblyOnly.assemblies[0]!.context?.operationHash;
    assert.equal(operationHash, sha256(JSON.stringify(summaries)));

    const guidance = new GuidanceSession(probe.store, probe.activity, probe.archive,
      { dataRoot: probe.activity.root, projects: [], sources: [], sharedSkills: null });
    const snapshot = guidance.prepare([]);
    assert.equal(snapshot.status, 'ready');
    const guidanceLedger = probe.store.requestStatus(probe.activity, guidance.runId);
    const snapshotSource = guidanceLedger.assemblies[0]!.sources[1]!;
    const independentTargets = JSON.parse(probe.archive.read(snapshotSource).text).targets;
    assert.deepEqual(independentTargets, []);
    const archive = probe.archive.events();

    // This inventory and its verification are recorded only after all three independent runs.
    const inventory = probe.archive.append(randomUUID(), JSON.stringify([]));
    const outstandingItems = JSON.parse(probe.archive.read(inventory).text);
    const candidate = capture(probe, inventory, JSON.stringify({ outstandingItems }));
    assert.deepEqual(independentTargets, JSON.parse(candidate.content).outstandingItems);
    const verified = probe.store.verifyMemory(probe.activity, candidate.recordId, candidate, 'evidence-gap', []);
    assert.equal(verified.status, 'committed');
    const target = verified.record;
    const event = probe.store.inspectMemory(probe.activity, target.recordId).history.find(e => e.eventId === verified.eventId)!;
    assert.equal(event.kind, 'verify');
    const verification = JSON.parse(event.payload);
    assert.equal(verification.runId, target.verificationRunId);
    assert.deepEqual(verification.evidence, []);
    assert.equal(sha256(JSON.stringify(verification.evidence)), operationHash);
    return { target, job, input, output, archive, ledger, assemblyOnly, snapshot, snapshotSource, guidanceLedger };
  } finally { probe.close(); }
}

function foregroundRetrieval(probe: Probe, call: ToolCall) {
  const run = new AgentRun(probe.store, probe.activity, { binding: probe.binding, source: probe.archive }, route, budget);
  run.receive(randomUUID(), 'Check the archived inventory note.');
  const request = run.nextModel()!, attempt = run.startModel(request, request.payload);
  assert.ok(run.maySend(attempt.attemptId, request.payload));
  probe.transport.send(request.payload, attempt);
  run.finishModel(attempt.attemptId, { text: '', calls: [call], stop: 'tools' });
  assert.ok(run.startTool(call.id));
  const result = run.coreToolResult(call.id)!;
  assert.equal(result.outcome, 'success', result.modelResult);
  run.finishTool(call.id, result.modelResult, result.outcome);
  const output = run.status().tools[0]!.result!.source;
  assert.deepEqual(JSON.parse(probe.archive.read(output).text), { callId: call.id, ...result });
  run.cancel(); // The tool result is durable, but was never sent back to the model.
  const ledger = probe.store.requestStatus(probe.activity, run.runId);
  assert.equal(ledger.assemblies.length, 1);
  return { modelResult: result.modelResult, output, declaration: run.status().responses[0]!.source, runId: run.runId, ledger };
}

function seedInterruptedSearch(root: string, statusOnly = false) {
  const f = retrievalFixture(openSandbox(root));
  try {
    let target = f.record;
    if (statusOnly) {
      const source = f.probe.archive.append(randomUUID(), 'Juniper seasonal inventory');
      const expires = Date.now() + 5000;
      const captured = f.probe.store.captureMemory(f.probe.activity, source, 'Juniper seasonal inventory', {
        type: 'fact', scope: { kind: 'project', id: requireProject(f.probe.binding), resolved: true }, appliesTo: [], validUntil: new Date(expires).toISOString(),
      }).record;
      const verified = f.probe.store.verifyMemory(f.probe.activity, captured.recordId, captured, 'pass', [source]).record;
      target = f.probe.store.activateMemory(f.probe.activity, verified.recordId, verified).record;
      f.probe.store.drainSearchProjection(f.probe.activity);
      mock.method(Date, 'now', () => expires + 1);
    }
    const result = f.search();
    assert.ok(JSON.parse(result.modelResult).results.some((hit: { kind: string; unitId: string }) =>
      hit.unitId === target.recordId && hit.kind === (statusOnly ? 'status' : 'memory')));
    const append = f.probe.archive.append.bind(f.probe.archive);
    f.probe.archive.append = (...args) => { append(...args); throw new Error('interrupted-after-durable-append'); };
    try { assert.throws(() => f.run.finishTool('find-memory', result.modelResult, result.outcome), /interrupted-after-durable-append/); }
    finally { f.probe.archive.append = append; }
    const output = f.probe.archive.lookup(sourceEventId('tool-result', f.run.runId, 'find-memory'))!;
    assert.ok(output);
    return { target, output, independent: statusOnly ? f.record.recordId : undefined };
  } finally { mock.restoreAll(); f.disconnect(); }
}

function seedForegroundRetrieval(root: string, name: 'source.search' | 'source.expand') {
  const sandbox = openSandbox(root), bindingB = { ...bindingOf(sandbox), sessionId: randomUUID(), branchId: randomUUID() };
  createSandboxSession(sandbox, bindingB);
  const retrieve = (probe: Probe, source: SourceAck, query: string) => {
    const args = name === 'source.search' ? { query, scope: 'session' } : { eventId: source.eventId, offset: 0, limit: 4096 };
    const { modelResult, ...retrieval } = foregroundRetrieval(probe, { id: 'inventory-note', name, arguments: args });
    const body = JSON.parse(modelResult);
    if (name === 'source.search') assert.deepEqual(body.results.find((hit: { ref: SourceAck }) => hit.ref.eventId === source.eventId)?.ref, source);
    else assert.deepEqual(body.ref, source);
    assert.ok(!retrieval.ledger.assemblies[0]!.sources.some(ref => ref.eventId === source.eventId));
    return retrieval;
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
    const affected = retrieve(a, source, 'Cobalt');
    const recovery = a.store.authorizeRequestRun(a.activity, randomUUID(), { relatedRunId: affected.runId, intent: null, budget });
    assert.equal(a.store.requestStatus(a.activity, recovery.runId).assemblies.length, 0);
    return { target, affected, recoveryId: recovery.runId, independent };
  } finally { a.close(); }
}

function seedProposalSearch(root: string) {
  const probe = openProbe(openSandbox(root), budget, undefined, undefined, undefined, true);
  try {
    const publish = (evidence: SourceAck, expectedChange: string, prior?: EvolutionProposal) => saveApprovedProposal(probe,
      { target: 'Inventory report', expectedChange, owner: probe.binding.ownerId, evidenceRefs: [evidence],
        scope: { kind: 'project', id: requireProject(probe.binding), resolved: true }, ...(prior && { supersedes: prior.proposalId }),
        evaluation: { schema: 'evaluation-contract@1', level: 'L1', assertions: ['Report lists the inspected stock.'] } });
    const search = (proposal: EvolutionProposal, query: string) => {
      const result = foregroundRetrieval(probe, { id: 'find-proposal', name: 'source.search', arguments: { scope: 'project', query } });
      const page: SourceSearchPage = JSON.parse(result.modelResult);
      assert.deepEqual(page.results.map(hit => [hit.kind, hit.projectId, hit.unitId, hit.version, hit.contentHash]),
        [['proposal', probe.binding.projectId, proposal.proposalId, proposal.version, proposal.hash]]);
      return result;
    };
    const original = publish(probe.archive.append(randomUUID(), 'Reviewed the quartz stock.'), 'List quartz stock.');
    const target = targetMemory(probe);
    const revised = publish(target.source, 'List cobalt stock.', original);
    assert.equal(revised.version, original.version + 1);
    probe.store.drainSourceProjection(probe.activity);
    const expand = (proposal: EvolutionProposal) => foregroundRetrieval(probe, { id: 'inspect-version', name: 'source.expand',
      arguments: { unitId: proposal.proposalId, offset: 3, limit: 18 } });
    return { target, original, revised, independent: search(original, 'quartz'), affected: search(revised, 'cobalt'),
      affectedVersion: expand(revised), independentVersion: expand(original) };
  } finally { probe.close(); }
}

async function seedFileReadback(root: string, projectRoot: string, queued: false | 'writer' | 'reader' | 'external' = false) {
  const probe = openProbe(openSandbox(root), budget, undefined, undefined, undefined, true);
  try {
    const files: FileCapability = { schema: 'file-capability@1', grantId: randomUUID(), binding: probe.binding,
      root: { path: projectRoot, identity: fileIdentity(projectRoot) },
      source: probe.archive.append(randomUUID(), 'Use this disposable project for the synthetic inventory reports.', 'user') };
    let queuedInput: SourceAck | undefined;
    const operate = async (call: ToolCall, prompt: string) => {
      const run = new AgentRun(probe.store, probe.activity, { binding: probe.binding, source: probe.archive, files }, route,
        { ...budget, maxModelAttempts: 2 });
      run.receive(randomUUID(), prompt);
      let turns = 0;
      const status = await pumpAgent(run, { ...createFileToolHost(async presentation => {
        assert.equal(presentation.path, join(projectRoot, String(call.arguments.path)));
        assert.equal(presentation.content, call.arguments.content);
        return 'approved';
      }), async *stream(request, _signal, authorizeSend) {
        probe.transport.send(request.payload, authorizeSend(request.payload, probe.transport.kind));
        if (turns === 1 && (queued === 'writer' && call.arguments.path === 'quartz.txt' && call.name === 'file.write'
          || queued === 'reader' && call.name === 'file.read' && call.arguments.path !== 'quartz.txt'))
          queuedInput = run.receive(randomUUID(), 'Review the independent forecast later.', 'queue');
        yield { kind: 'complete', reply: ++turns === 1 ? { text: '', calls: [call], stop: 'tools' } : reply };
      }, async execute() { throw new Error('unexpected-non-file-tool'); } });
      assert.equal(status.terminal, 'completed');
      const result = status.tools[0]!.result!;
      assert.equal(result.outcome, 'success', probe.archive.read(result.source).text);
      return { result, response: status.responses[0]!.source, ledger: probe.store.requestStatus(probe.activity, run.runId) };
    };
    const write = (path: string, content: string) => operate({ id: 'write-report', name: 'file.write', arguments: { path, content } }, `Save ${path}.`);
    const read = (path: string) => operate({ id: 'read-report', name: 'file.read', arguments: { path } }, `Verify ${path}.`);
    const otherText = 'Quartz inspection is complete.', text = 'Cobalt inspection is complete.';
    const independentWriter = await write('quartz.txt', otherText);
    const independent = await read('quartz.txt');
    assert.deepEqual(independent.result.file, { ...independentWriter.result.file, text: otherText });
    const nested = join(projectRoot, 'cobalt'); mkdirSync(nested);
    const path = join('cobalt', 'AGENTS.md');
    const writer = await write(path, text);
    const reader = await read(path.toUpperCase());
    assert.deepEqual(reader.result.file, { ...writer.result.file, text });
    const archived = JSON.parse(probe.archive.read(reader.result.source).text);
    assert.deepEqual(JSON.parse(archived.modelResult), reader.result.file);
    assert.equal(readFileSync(join(projectRoot, path), 'utf8'), text);
    const guidance = new GuidanceSession(probe.store, probe.activity, probe.archive,
      { dataRoot: probe.activity.root, projects: [{ projectId: requireProject(probe.binding), root: files.root }], sources: [], sharedSkills: null });
    const first = queued === 'reader' ? capture(probe, queuedInput!, 'The forecast review is pending.') : null;
    if (first) {
      probe.store.activatePolicy(probe.activity, probe.binding.ownerId, archivedPolicyCopy(probe, first));
      assert.equal(guidance.prepare([]).status, 'ready');
      probe.store.activatePolicy(probe.activity, probe.binding.ownerId, 'Read the current project instructions.');
    }
    const snapshot = guidance.prepare([{ projectId: requireProject(probe.binding), path: nested }]);
    assert.ok(snapshot.snapshot.guidance.some(block => block.locator === join(projectRoot, path) && block.text === text));
    const snapshotSource = probe.store.requestStatus(probe.activity, guidance.runId).assemblies.at(-1)!.sources[1]!;
    const target = queued === 'writer' ? capture(probe, queuedInput!, 'The forecast review is pending.')
      : capture(probe, writer.response, 'The cobalt report was prepared.');
    if (queued === 'writer' || queued === 'reader') assert.ok(independentWriter.ledger.assemblies.every(a => !a.sources.some(s => s.locator === queuedInput!.locator)));
    let interrupted: SourceAck | null = null;
    if (!queued || queued === 'external') {
      const readPath = queued === 'external' ? 'external.txt' : path.toUpperCase();
      if (queued === 'external') {
        writeFileSync(join(projectRoot, readPath), 'Unmanaged file, independent of the target.');
        probe.store.activatePolicy(probe.activity, probe.binding.ownerId, archivedPolicyCopy(probe, target));
      }
      const run = new AgentRun(probe.store, probe.activity, { binding: probe.binding, source: probe.archive, files }, route, budget);
      run.receive(randomUUID(), 'Read the saved report.');
      const request = run.nextModel()!, attempt = run.startModel(request, request.payload);
      assert.ok(run.maySend(attempt.attemptId, request.payload)); probe.transport.send(request.payload, attempt);
      const call = { id: 'read-interrupted', name: 'file.read', arguments: { path: readPath } };
      run.finishModel(attempt.attemptId, { text: '', calls: [call], stop: 'tools' });
      const context = run.fileContext(call.id), host = createFileToolHost(async () => 'unavailable');
      const opened = await host.prepareFile!(context.call, context.capability, run.signal);
      try {
        run.presentFile(call.id, opened.target); assert.ok(run.startTool(call.id));
        const receipt = await opened.execute(), append = probe.archive.append.bind(probe.archive);
        probe.archive.append = (...args) => { append(...args); throw new Error('interrupted-after-durable-append'); };
        try { assert.throws(() => run.finishFile(call.id, receipt), /interrupted-after-durable-append/); }
        finally { probe.archive.append = append; }
        interrupted = probe.archive.lookup(sourceEventId('tool-result', run.runId, call.id));
        assert.ok(interrupted); assert.ok(!run.status().tools[0]!.result);
      } finally { opened.close(); }
      if (queued === 'external') probe.store.activatePolicy(probe.activity, probe.binding.ownerId, 'Use the local inventory.');
    }
    return { target, first, nextRecord: queued === 'writer' ? targetMemory(probe).recordId : null, interrupted, readback: reader.result.source, snapshotSource, independent, otherText };
  } finally { probe.close(); }
}

async function seedCatalog(root: string, projectRoot: string, interruption: false | 'open' | 'terminated' | 'before-write' | 'redacted' | 'overwrite' = false) {
  const probe = openProbe(openSandbox(root), budget, undefined, undefined, undefined, true);
  try {
    const projectId = requireProject(probe.binding), bound = { path: projectRoot, identity: fileIdentity(projectRoot) };
    const files: FileCapability = { schema: 'file-capability@1', grantId: randomUUID(), binding: probe.binding, root: bound,
      source: probe.archive.append(randomUUID(), 'Use the approved skills directory.', 'user') };
    const path = join('.agents', 'skills', 'cobalt', 'SKILL.md'), description = 'Independent cobalt inventory requirements.';
    mkdirSync(join(projectRoot, '.agents', 'skills', 'cobalt'), { recursive: true });
    const content = `---\nname: cobalt\ndescription: ${description}\n---\nReview the inventory.\n`;
    const writeSkill = (bytes = content, capability = files) => {
      const writer = new AgentRun(probe.store, probe.activity, { binding: probe.binding, source: probe.archive, files: capability }, route, budget);
      writer.receive(randomUUID(), 'Save the cobalt skill.');
      let turn = 0;
      return pumpAgent(writer, { ...createFileToolHost(async () => 'approved'), async *stream(request, _signal, authorize) {
        probe.transport.send(request.payload, authorize(request.payload, probe.transport.kind));
        yield { kind: 'complete', reply: turn++ ? reply : { text: '', calls: [{ id: 'write-cobalt', name: 'file.write', arguments: { path, content: bytes } }], stop: 'tools' } };
      }, async execute() { throw new Error('unexpected-non-file-tool'); } });
    };
    if (interruption === 'before-write') writeFileSync(join(projectRoot, path), content);
    const priorWrite = interruption === 'before-write' ? null : await writeSkill();
    if (interruption === 'overwrite') {
      const independent = { ...files, grantId: randomUUID(), source: probe.archive.append(randomUUID(), 'Publish the independent catalog revision.') };
      for (const bytes of [content.replace('Review the inventory.', 'Count the inventory.'), content]) {
        assert.equal((await writeSkill(bytes, independent)).tools[0]!.result!.outcome, 'success');
      }
    }
    const guidance = new GuidanceSession(probe.store, probe.activity, probe.archive,
      { dataRoot: probe.activity.root, projects: [{ projectId, root: bound }], sources: [], sharedSkills: null });
    const reader = new AgentRun(probe.store, probe.activity, { binding: probe.binding, source: probe.archive,
      guidance: { session: guidance, targets: [{ projectId, path: projectRoot }], operation: { name: 'synthetic.read', targets: [projectRoot] } } }, route, budget);
    if (interruption === 'overwrite') guidance.activate(guidance.select('cobalt', projectId).selected, projectId, 'owner-explicit');
    reader.receive(randomUUID(), 'List the inventory skills.');
    const request = reader.nextModel()!, attempt = reader.startModel(request, request.payload);
    assert.ok(reader.maySend(attempt.attemptId, request.payload));
    reader.finishModel(attempt.attemptId, { text: '', calls: [{ id: 'search', name: 'skill.search', arguments: { query: 'cobalt' } }], stop: 'tools' });
    assert.ok(reader.startTool('search')); const result = reader.coreToolResult('search')!;
    assert.equal(result.outcome, 'success', result.modelResult);
    assert.equal(JSON.parse(result.modelResult).entries[0].description, description);
    const source = interruption && interruption !== 'redacted' && interruption !== 'overwrite' ? probe.archive.append(sourceEventId('tool-result', reader.runId, 'search'),
      JSON.stringify({ callId: 'search', outcome: 'success', modelResult: result.modelResult }), 'tool')
      : (reader.finishTool('search', result.modelResult), reader.status().tools[0]!.result!.source);
    if (interruption === 'terminated' || interruption === 'before-write') {
      reader.fail();
      assert.equal(reader.status().tools[0]!.result!.outcome, 'unknown');
      assert.notEqual(reader.status().tools[0]!.result!.source.eventId, source.eventId);
    }
    if (interruption === 'before-write') {
      new AgentRun(probe.store, probe.activity, { binding: probe.binding, source: probe.archive }, route, budget,
        { recovery: { relatedRunId: reader.runId, acceptDuplicateRisk: true } }).cancel();
    }
    let queued: SourceAck | undefined;
    if (interruption === 'redacted') {
      queued = reader.receive(randomUUID(), 'Review the separate forecast later.', 'queue'); reader.cancel();
    }
    const written = priorWrite ?? await writeSkill();
    assert.equal(written.tools[0]?.result?.outcome, 'success');
    const target = capture(probe, interruption === 'overwrite' ? files.source : written.responses[0]!.source, 'Store the reviewed skill.');
    return { target, first: queued && capture(probe, queued, 'A forecast review is pending.'), source, content, path: join(projectRoot, path), ledger: probe.store.requestStatus(probe.activity, reader.runId) };
  } finally { probe.close(); }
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

function seedGuidance(root: string, manualRoot?: string) {
  const sandbox = openSandbox(root);
  const binding = manualRoot ? { ...bindingOf(sandbox), sessionId: randomUUID(), branchId: randomUUID(), projectId: randomUUID() } : undefined;
  if (binding) createSandboxSession(sandbox, binding);
  const probe = openProbe(sandbox, budget, undefined, binding, undefined, true);
  try {
    const target = targetMemory(probe);
    const policy = probe.store.activatePolicy(probe.activity, probe.binding.ownerId, archivedPolicyCopy(probe, target));
    const projects = manualRoot ? [{ projectId: requireProject(probe.binding), root: { path: manualRoot, identity: fileIdentity(manualRoot) } }] : [];
    const targets = projects.map(p => ({ projectId: p.projectId, path: p.root.path }));
    const config = { dataRoot: probe.activity.root, projects, sources: [], sharedSkills: null };
    const session = new GuidanceSession(probe.store, probe.activity, probe.archive, config);
    const text = 'Review the synthetic schedule.', input = probe.archive.append(randomUUID(), text);
    probe.store.transitionIntent(probe.activity, null, input, { status: 'active', step: 'review' }, text);
    const assembly = session.prepare(targets);
    assert.equal(assembly.status, 'ready');
    assert.deepEqual(assembly.snapshot.ownerPolicy, policy);
    const ledger = probe.store.requestStatus(probe.activity, session.runId);
    const source = ledger.assemblies.find(a => a.assemblyId === assembly.assemblyId)!.sources[1]!;
    assert.deepEqual(JSON.parse(probe.archive.read(source).text).ownerPolicy, policy);
    const cleanText = 'Use the current schedule.';
    const clean = probe.store.activatePolicy(probe.activity, probe.binding.ownerId, cleanText);
    const independent = manualRoot ? session : new GuidanceSession(probe.store, probe.activity, probe.archive, config);
    const retained = independent.prepare(targets);
    assert.equal(retained.status, 'ready');
    assert.deepEqual(retained.snapshot.ownerPolicy, clean);
    assert.deepEqual(retained.snapshot.intent, assembly.snapshot.intent);
    return { target, policy, source, clean, cleanText, independent: { assembly: retained,
      ledger: probe.store.requestStatus(probe.activity, independent.runId) } };
  } finally { probe.close(); }
}

const seeds = { 'interrupted-status': (root: string) => seedInterruptedSearch(root, true), 'interrupted-search': seedInterruptedSearch, runs: seedRuns, resume: seedResume, 'unpaired-resume': (root: string) => seedResume(root, false, 'structured'), 'shared-resume': (root: string) => seedResume(root, false, 'shared-text'), 'id-resume': (root: string) => seedResume(root, false, 'target-id'), 'old-resume': (root: string) => seedResume(root, false, 'old-command'), 'nested-resume': (root: string) => seedResume(root, false, 'nested-text'), 'legacy-resume': (root: string) => seedResume(root, true), 'interrupted-reply': seedInterruptedReply,
  'retained-grant': (root: string) => seedInterruptedReply(root, true), 'proposal-search': seedProposalSearch, 'file-readback': seedFileReadback, catalog: seedCatalog, 'catalog-interrupted': (root: string, project: string) => seedCatalog(root, project, 'open'),
  'catalog-terminated': (root: string, project: string) => seedCatalog(root, project, 'terminated'),
  'catalog-overwrite': (root: string, project: string) => seedCatalog(root, project, 'overwrite'),
  'catalog-redacted': (root: string, project: string) => seedCatalog(root, project, 'redacted'),
  'catalog-before-write': (root: string, project: string) => seedCatalog(root, project, 'before-write'),
  'unbound-file': (root: string, projectRoot: string) => seedFileReadback(root, projectRoot, 'writer'),
  'external-read': (root: string, projectRoot: string) => seedFileReadback(root, projectRoot, 'external'),
  'retained-read': (root: string, projectRoot: string) => seedFileReadback(root, projectRoot, 'reader'),
  'candidate-reference': seedCandidateReference, 'no-claim': seedNoClaimCapture,
  'source.search': (root: string) => seedForegroundRetrieval(root, 'source.search'),
  'source.expand': (root: string) => seedForegroundRetrieval(root, 'source.expand'),
  'nested-source-object': seedNestedSourceObject, 'tool-result': seedToolResult,
  'record-reference': (root: string) => seedCandidateReference(root, 'record'), ack: seedAck, guidance: seedGuidance,
  'assembly-reference': (root: string) => seedCandidateReference(root, 'assembly'),
  'packet-reference': (root: string) => seedCandidateReference(root, 'packet'), 'partial-excerpts': seedPartialExcerpts,
  'active-reference': (root: string) => seedPolicyReference(root, false),
  'historical-reference': (root: string) => seedPolicyReference(root, true) };

type ProjectSeed = 'external-read' | 'file-readback' | 'retained-read' | 'unbound-file' | 'catalog' | 'catalog-interrupted' | 'catalog-terminated' | 'catalog-before-write' | 'catalog-redacted' | 'catalog-overwrite';
function seed<K extends keyof typeof seeds>(root: string, kind: K, ...args: K extends ProjectSeed ? [string] : []): Awaited<ReturnType<(typeof seeds)[K]>> {
  const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'seed', root, kind, ...args],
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

if (process.argv[2] === 'capture-queued') {
  const [, , , root, sessionId, eventId, gapRunId] = process.argv;
  const sandbox = openSandbox(root!), primary = openProbe(sandbox, budget, undefined, undefined, undefined, true);
  const binding = primary.store.currentBinding(sessionId!); primary.close();
  const probe = openProbe(sandbox, budget, undefined, binding, undefined, true);
  try {
    if (gapRunId) probe.store.markRequestRecoveryGap(probe.activity, gapRunId);
    const source = probe.archive.lookup(eventId!)!;
    assert.ok(source); console.log(JSON.stringify({ recordId: capture(probe, source, 'A separate follow-up task.').recordId }));
  } finally { probe.close(); }
} else if (process.argv[2] === 'seed') {
  const root = process.argv[3]!, kind = process.argv[4];
  assert.ok(kind && Object.hasOwn(seeds, kind));
  console.log(JSON.stringify(kind === 'external-read' || kind === 'file-readback' || kind === 'retained-read' || kind === 'unbound-file' || kind === 'catalog' || kind === 'catalog-interrupted' || kind === 'catalog-terminated' || kind === 'catalog-before-write' || kind === 'catalog-redacted' || kind === 'catalog-overwrite' ? await seeds[kind](root, process.argv[5]!)
    : kind === 'guidance' ? seedGuidance(root, process.argv[5]) : seeds[kind as Exclude<keyof typeof seeds, ProjectSeed>](root)));
} else {
  test('purging historical policy A preserves both the independent identical reply and the assembly-only request', async () => {
    const sandbox = createSessionSandbox(randomUUID(), randomUUID());
    try {
      const { target, affected, independent, clean, cleanText, policyTextB, payloadReference } = seed(sandbox.root, 'runs');
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        assert.deepEqual(manifest.records.map(r => r.recordId), [target.recordId]);
        assert.deepEqual(manifest.ownerPolicyVersions, [affected.policy]);
        assert.deepEqual(manifest.carriers.find(c => c.role === 'receiver')?.entries.map(e => e.id),
          [affected.ledger.attempts[0]!.attemptId]);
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
        assert.equal(b.transport.query(independent.ledger.attempts[0]!).outcome, 'received');
        assert.deepEqual(b.store.requestStatus(b.activity, independent.assemblyOnly.run.runId), independent.assemblyOnly);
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

  test('purging an empty inventory and its verification preserves the independent capture, assembly and guidance snapshot', async () => {
    const sandbox = createSandbox();
    try {
      const { target, job, input, output, archive, ledger, assemblyOnly, snapshot, snapshotSource, guidanceLedger } = seed(sandbox.root, 'no-claim');
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        assert.deepEqual(manifest.records.map(r => r.recordId), [target.recordId]);
        const entries = manifest.carriers.filter(c => c.role === 'source').flatMap(c => c.entries);
        assert.ok(entries.some(e => e.id === target.source.eventId && e.hash === target.source.hash));
        for (const ref of [input, output, snapshotSource]) assert.equal(entries.some(e => e.id === ref.eventId), false);
        assert.equal(manifest.records[0]!.verificationRunId, target.verificationRunId);
        assert.equal(manifest.database.find(item => item.table === 'verification_runs')?.count, 1);
        assert.equal(manifest.database.some(item => item.table === 'request_assemblies'), false);
        assert.equal(manifest.database.some(item => item.table === 'request_runs'), false);
        assert.equal(manifest.carriers.some(c => c.role === 'receiver'), false);
      });
      const probe = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        probe.store.auditStore(probe.activity);
        assert.throws(() => probe.store.readMemory(probe.activity, target.recordId));
        assert.deepEqual(probe.archive.events(), archive);
        assert.deepEqual(probe.store.requestStatus(probe.activity, assemblyOnly.run.runId), assemblyOnly);
        assert.deepEqual(probe.store.requestStatus(probe.activity, guidanceLedger.run.runId), guidanceLedger);
        const guidance = new GuidanceSession(probe.store, probe.activity, probe.archive,
          { dataRoot: probe.activity.root, projects: [], sources: [], sharedSkills: null }, guidanceLedger.run.runId);
        assert.deepEqual(guidance.inspect(snapshot.assemblyId), snapshot);
        assert.deepEqual(probe.store.reconcileCaptureJob(probe.activity, job.jobId), ledger);
        assert.deepEqual(probe.store.readCaptureJob(probe.activity, job.jobId), job);
        assert.equal(probe.transport.query(ledger.attempts[0]!).outcome, 'received');
      } finally { probe.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
  });

  for (const name of ['source.search', 'source.expand'] as const) test(`purge includes a final foreground ${name} result for the target source`, async () => {
    const sandbox = createSandbox();
    try {
      const { target, affected, recoveryId, independent } = seed(sandbox.root, name);
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        const entries = manifest.carriers.filter(c => c.role === 'source').flatMap(c => c.entries);
        for (const ref of [target.source, affected.output]) assert.ok(entries.some(e => e.id === ref.eventId && e.hash === ref.hash), `missing ${ref.locator}`);
        if (name === 'source.search') assert.ok(!entries.some(e => e.id === affected.declaration.eventId), 'preserve the earlier query, which did not cite the source');
        assert.equal(entries.some(e => e.id === independent.output.eventId), false);
      });
      const a = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        a.store.auditStore(a.activity);
        assert.throws(() => a.store.readMemory(a.activity, target.recordId));
        for (const ref of [target.source, affected.output]) assert.equal(a.archive.lookup(ref.eventId), null);
        if (name === 'source.search') assert.deepEqual(a.archive.lookup(affected.declaration.eventId), affected.declaration);
      } finally { a.close(); }
      const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
      try {
        const redacted = db.prepare('SELECT run_id FROM request_runs WHERE redacted=1').all().map(row => row.run_id);
        assert.deepEqual(new Set(redacted), new Set([affected.runId, recoveryId]));
      } finally { db.close(); }
      const b = openProbe(sandbox, budget, undefined, independent.output.binding, undefined, true);
      try {
        assert.deepEqual(b.archive.events(), independent.archive);
        assert.deepEqual(b.store.requestStatus(b.activity, independent.runId), independent.ledger);
      } finally { b.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
  });

  for (const kind of ['interrupted-search', 'interrupted-status'] as const) test(`purge includes the identified memory search result archived before settlement: ${kind}`, async t => {
    const sandbox = createSandbox();
    t.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
    const { target, output, independent } = seed(sandbox.root, kind);
    await approvedPurge(sandbox.root, target.recordId, manifest => {
      assert.ok(manifest.carriers.some(c => c.entries.some(e => e.id === output.eventId && e.hash === output.hash)));
      if (independent) assert.ok(!manifest.records.some(record => record.recordId === independent));
    });
  });

  test('project search purge follows the returned proposal version and preserves the earlier version', async () => {
    const sandbox = createSandbox();
    try {
      const { target, original, revised, affected, independent, affectedVersion, independentVersion } = seed(sandbox.root, 'proposal-search');
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        assert.deepEqual(manifest.records.map(r => r.recordId), [target.recordId]);
        assert.equal(manifest.database.find(entry => entry.table === 'evolution_proposals')?.count, 1);
        const entries = manifest.carriers.filter(c => c.role === 'source').flatMap(c => c.entries);
        for (const ack of [affected.output, affectedVersion.declaration, affectedVersion.output])
          assert.ok(entries.some(e => e.id === ack.eventId && e.hash === ack.hash), ack.locator);
        for (const ack of [independent.output, independentVersion.declaration, independentVersion.output])
          assert.equal(entries.some(e => e.id === ack.eventId), false);
      });
      const probe = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        probe.store.auditStore(probe.activity);
        assert.throws(() => probe.store.readMemory(probe.activity, target.recordId));
        assert.throws(() => probe.store.readEvolutionProposal(probe.activity, revised.proposalId));
        for (const ack of [affected.output, affectedVersion.declaration, affectedVersion.output]) assert.equal(probe.archive.lookup(ack.eventId), null);
        for (const ack of [independentVersion.declaration, independentVersion.output]) assert.deepEqual(probe.archive.lookup(ack.eventId), ack);
        assert.deepEqual(probe.store.readEvolutionProposal(probe.activity, original.proposalId), original);
        const page = probe.store.searchSources(probe.activity, { query: 'quartz' });
        assert.deepEqual(page.results.map(hit => hit.unitId), [original.proposalId]);
        assert.equal(JSON.parse(probe.archive.read(independent.output).text).modelResult, independent.modelResult);
        assert.deepEqual(probe.store.requestStatus(probe.activity, independent.runId), independent.ledger);
      } finally { probe.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
  });

  for (const kind of ['resume', 'legacy-resume', 'unpaired-resume', 'shared-resume', 'nested-resume', 'old-resume', 'id-resume'] as const) test(`purge resolves only bound command and input archives: ${kind}`, async () => {
    const sandbox = createSandbox();
    try {
      const { command, target, parent } = seed(sandbox.root, kind);
      if (kind !== 'resume') assertPurgeRejected(sandbox.root, target.recordId, 'purge-resume-input-ownership-unresolved');
      else await approvedPurge(sandbox.root, target.recordId, manifest => {
        const ids = manifest.carriers.filter(c => c.role === 'source').flatMap(c => c.entries.map(e => e.id));
        assert.ok(ids.includes(command.eventId) && ids.includes(target.source.eventId));
      });
      const probe = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        assert.deepEqual(probe.archive.lookup(command.eventId), kind === 'resume' ? null : command);
        assert.deepEqual(probe.archive.lookup(target.source.eventId), kind === 'resume' ? null : target.source);
        assert.deepEqual(probe.store.requestStatus(probe.activity, parent.run.runId), parent);
      } finally { probe.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
  });

  test('a preserved reply keeps its source-access ledger when a queued-input purge is declined before approval', () => {
    const sandbox = createSandbox();
    try {
      const { target, output, runId, ledger } = seed(sandbox.root, 'retained-grant');
      assert.ok(ledger.events.some(e => e.kind === 'agent/event@v1' && JSON.parse(e.payload).event.kind === 'source-access'
        && JSON.parse(e.payload).event.sourceEventId === output.eventId));
      assertPurgeRejected(sandbox.root, target.recordId, 'purge-source-access-ownership-unresolved');
      const probe = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        assert.deepEqual(probe.store.readMemory(probe.activity, target.recordId), target);
        assert.deepEqual(probe.archive.lookup(output.eventId), output);
        assert.deepEqual(probe.store.requestStatus(probe.activity, runId), ledger);
      } finally { probe.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
  });

  test('an interrupted independent reply and its durable witness survive redacting the queued input ledger', async () => {
    const sandbox = createSandbox();
    try {
      const { target, output, runId, retained } = seed(sandbox.root, 'interrupted-reply');
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        assert.ok(!manifest.carriers.filter(c => c.role === 'source').some(c => c.entries.some(e => e.id === output.eventId)));
      });
      const between = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
      try {
        assert.equal(between.prepare('SELECT redacted FROM request_runs WHERE run_id=?').get(runId)?.redacted, 1);
        const witness = between.prepare("SELECT payload FROM source_appends WHERE source_owner=? AND source_event_id=? AND status='durable'").get(output.binding.sessionId, output.eventId);
        assert.deepEqual(JSON.parse(String(witness?.payload)), output);
        assert.ok(readFileSync(join(sandbox.root, 'session.jsonl'), 'utf8').split('\n').some(line => sha256(line) === output.hash));
      } finally { between.close(); }
      await approvedPurge(sandbox.root, retained!.recordId, manifest => {
        assert.ok(manifest.carriers.some(c => c.role === 'source' && c.entries.some(e => e.id === output.eventId && e.hash === output.hash)));
        assert.ok(!manifest.database.some(t => t.table === 'request_runs'));
        for (const table of ['request_attempts', 'request_events', 'execution_events'])
          assert.ok(manifest.database.find(t => t.table === table)?.rows.every(r => r.action === 'rotate-attempt'), table);
      });
      const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
      try {
        assert.ok(!db.prepare('SELECT 1 FROM request_attempts WHERE attempt_id=?').get(output.eventId));
        assert.ok(!db.prepare('SELECT 1 FROM source_appends WHERE source_owner=? AND source_event_id=?').get(output.binding.sessionId, output.eventId));
      } finally { db.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
  });

  test('purging a queued input preserves its independent file registration through reopen and backup', { skip: process.platform !== 'win32' }, async () => {
    const sandbox = createSandbox(), projectRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-queued-file-')));
    try {
      const { target, otherText, nextRecord } = seed(sandbox.root, 'unbound-file', projectRoot);
      const path = join(projectRoot, 'quartz.txt'), identity = fileIdentity(path);
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        assert.ok(manifest.inventory.carriers.some(c => c.file.path === path));
        assert.ok(!manifest.carriers.some(c => c.file.path === path));
      });
      assert.equal(readFileSync(path, 'utf8'), otherText);
      await approvedPurge(sandbox.root, nextRecord!, manifest => {
        assert.ok(manifest.inventory.carriers.some(c => c.file.path === path && c.hash === sha256(otherText)));
        assert.ok(!manifest.carriers.some(c => c.file.path === path));
      });
      const probe = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        assert.equal(probe.store.fence().state, 'open');
        assert.throws(() => probe.store.readMemory(probe.activity, target.recordId));
        assert.throws(() => probe.store.readMemory(probe.activity, nextRecord!));
        const files = probe.store.maintenanceStatus().controlledFiles.filter(f => f.path === path);
        assert.equal(files.length, 1);
        assert.deepEqual(files[0]!.identity, identity);
        assert.equal(files[0]!.writeProof?.hash, sha256(otherText));
        assert.ok(!JSON.stringify(files[0]).includes(otherText));
        assert.throws(() => probe.store.requestStatus(probe.activity, files[0]!.runId!), /request-logically-purged/);
      } finally { probe.close(); }
      const saved = await backupSandbox(sandbox);
      assert.ok(saved.snapshot?.files.some(file => file.role === 'project-output'
        && file.source.path === path && file.hash === sha256(otherText)));
      assert.deepEqual(fileIdentity(path), identity);
    } finally {
      rmSync(sandbox.root, { recursive: true, force: true }); rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  for (const kind of ['catalog', 'catalog-interrupted', 'catalog-terminated', 'catalog-redacted'] as const) test(`a returned SKILL.md entry blocks cleanup without a physical read witness: ${kind}`,  { skip: process.platform !== 'win32' }, async () => {
    const sandbox = createSandbox(), projectRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-catalog-')));
    try {
      const { target, first, source, content, path, ledger } = seed(sandbox.root, kind, projectRoot);
      if (first) await approvedPurge(sandbox.root, first.recordId, () => {});
      assertPurgeRejected(sandbox.root, target.recordId, 'purge-file-read-ownership-unresolved');
      const probe = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        assert.deepEqual(probe.archive.lookup(source.eventId), source);
        assert.equal(readFileSync(path, 'utf8'), content);
        if (!first) assert.deepEqual(probe.store.requestStatus(probe.activity, ledger.run.runId), ledger);
        assert.deepEqual(probe.store.readMemory(probe.activity, target.recordId), target);
      } finally { probe.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); rmSync(projectRoot, { recursive: true, force: true }); }
  });

  test('a skill activation after independent X-Y-X overwrites retains the current catalog page and skill', { skip: process.platform !== 'win32' }, async () => {
    const sandbox = createSandbox(), projectRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-catalog-')));
    try {
      const { target, source, path, content } = seed(sandbox.root, 'catalog-overwrite', projectRoot);
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        assert.ok(!manifest.carriers.some(c => c.role === 'project-output' || c.entries.some(e => e.id === source.eventId)));
      });
      assert.equal(readFileSync(path, 'utf8'), content);
      const reader = openProbe(sandbox, budget, undefined, source.binding, undefined, true);
      try { assert.deepEqual(reader.archive.lookup(source.eventId), source); } finally { reader.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); rmSync(projectRoot, { recursive: true, force: true }); }
  });

  test('a prior interrupted catalog page does not block on read ownership; the current file still blocks deletion', { skip: process.platform !== 'win32' }, async () => {
    const sandbox = createSandbox(), projectRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-catalog-')));
    try {
      const { target, source, path } = seed(sandbox.root, 'catalog-before-write', projectRoot);
      assertPurgeRejected(sandbox.root, target.recordId, 'purge-file-write-ownership-unresolved');
      assert.ok(existsSync(path));
      const probe = openProbe(sandbox, budget, undefined, source.binding, undefined, true);
      try { assert.deepEqual(probe.archive.lookup(source.eventId), source); } finally { probe.close(); }
    } finally { rmSync(sandbox.root, { recursive: true, force: true }); rmSync(projectRoot, { recursive: true, force: true }); }
  });

  for (const kind of ['external-read', 'file-readback', 'retained-read'] as const) test(`purge preserves a possible readback and blocks before approval: ${kind}`, { skip: process.platform !== 'win32' }, async () => {
    const sandbox = createSandbox(), projectRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-inventory-')));
    try {
      const { target, first, readback, snapshotSource, independent, otherText, interrupted } = seed(sandbox.root, kind, projectRoot);
      if (first) await approvedPurge(sandbox.root, first.recordId, manifest => {
        assert.ok(!manifest.carriers.some(c => c.entries.some(e => e.id === readback.eventId || e.id === snapshotSource.eventId)));
      });
      const current = join(projectRoot, 'cobalt', 'AGENTS.md'), retained = join(projectRoot, 'quartz.txt');
      assertPurgeRejected(sandbox.root, target.recordId, 'purge-file-read-ownership-unresolved');
      const probe = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        probe.store.auditStore(probe.activity);
        assert.deepEqual(probe.store.readMemory(probe.activity, target.recordId), target);
        assert.ok(existsSync(current));
        if (kind === 'external-read') assert.equal(readFileSync(join(projectRoot, 'external.txt'), 'utf8'), 'Unmanaged file, independent of the target.');
        for (const ack of [...(interrupted ? [interrupted] : []), readback, snapshotSource]) assert.deepEqual(probe.archive.lookup(ack.eventId), ack);
        assert.equal(readFileSync(retained, 'utf8'), otherText);
        assert.deepEqual(fileIdentity(retained), independent.result.file!.identity);
        const archived = JSON.parse(probe.archive.read(independent.result.source).text);
        assert.deepEqual(JSON.parse(archived.modelResult), independent.result.file);
        assert.deepEqual(probe.store.requestStatus(probe.activity, independent.ledger.run.runId), independent.ledger);
        assert.equal(probe.store.maintenanceStatus().controlledFiles.find(f => f.path === retained)?.state, 'recorded');
      } finally { probe.close(); }
    } finally {
      rmSync(sandbox.root, { recursive: true, force: true });
      rmSync(projectRoot, { recursive: true, force: true });
    }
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

  test('approved purge removes the historical guidance snapshot but keeps the snapshot prepared under the replacement policy', async () => {
    const sandbox = createSessionSandbox(randomUUID(), randomUUID());
    try {
      const { target, policy, source, clean, cleanText, independent } = seed(sandbox.root, 'guidance');
      const retainedSource = independent.ledger.assemblies[0]!.sources[1]!;
      await approvedPurge(sandbox.root, target.recordId, manifest => {
        assert.deepEqual(manifest.records.map(r => r.recordId), [target.recordId]);
        assert.deepEqual(manifest.ownerPolicyVersions, [policy]);
        assert.ok(manifest.carriers.some(c => c.role === 'source' && c.entries.some(e => e.id === source.eventId && e.hash === source.hash)),
          'include the guidance snapshot source in the manifest before approval');
        assert.equal(manifest.carriers.some(c => c.role === 'source' && c.entries.some(e => e.id === retainedSource.eventId)), false);
      });
      const probe = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        probe.store.auditStore(probe.activity);
        assert.equal(probe.archive.events().some(e => e.ack.eventId === source.eventId), false);
        assert.throws(() => probe.store.readMemory(probe.activity, target.recordId));
        assert.deepEqual(probe.store.activePolicy(probe.activity), { ...clean, text: cleanText });
        assert.deepEqual(probe.store.requestStatus(probe.activity, independent.ledger.run.runId), independent.ledger);
        const reopened = new GuidanceSession(probe.store, probe.activity, probe.archive,
          { dataRoot: probe.activity.root, projects: [], sources: [], sharedSkills: null }, independent.ledger.run.runId);
        assert.deepEqual(reopened.inspect(independent.assembly.assemblyId), independent.assembly);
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
