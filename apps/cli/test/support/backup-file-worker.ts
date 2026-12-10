import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentRun, DEFAULT_BUDGET, fileIdentity, GuidanceSession, requireProject, sourceEventId } from '@euler/core';
import type { FileCapability } from '@euler/core';
import { openSandbox, bindingOf, createSandboxSession } from '../../src/sandbox.ts';
import { backupSandbox } from '../../src/backup.ts';
import { openProbe } from '../../src/probe.ts';
import { createFileToolHost } from '../../src/file-tools.ts';
import { pumpAgent } from '../../src/agent-pump.ts';

const [sandboxPath, root, decision = 'approved', content = 'EULER-T20 controlled project output', mode, fileName = 'result.md'] = process.argv.slice(2);
const sandbox = openSandbox(sandboxPath!);
const budget = { ...DEFAULT_BUDGET, contextLimit: 32000, maxTotalTokens: 128000, maxToolCalls: 8, maxModelAttempts: 3, toolTimeoutMs: 2000, wallClockMs: 30000 };
const laterSkill = mode === 'later-catalog' || mode === 'later-activation' || mode === 'interrupted-activation';
const laterSession = mode === 'later-read' || mode === 'later-write' || mode === 'remember-read-presentation' || laterSkill;
const binding = laterSession ? { ...bindingOf(sandbox), sessionId: randomUUID(), branchId: randomUUID() } : bindingOf(sandbox);
if (laterSession) createSandboxSession(sandbox, binding);
const probe = openProbe(sandbox, budget, undefined, binding);
try {
  if (laterSkill) {
    const text = 'Inspect the current cobalt inventory skill.';
    const source = probe.archive.append(randomUUID(), text);
    probe.store.transitionIntent(probe.activity, null, source, { status: 'active', step: 'inspect' }, text);
    const projectId = requireProject(binding), targets = [{ projectId, path: root! }];
    const guidance = new GuidanceSession(probe.store, probe.activity, probe.archive, {
      dataRoot: probe.activity.root, projects: [{ projectId, root: { path: root!, identity: fileIdentity(root!) } }], sources: [], sharedSkills: null });
    if (mode !== 'later-catalog') {
      guidance.activate(guidance.select('cobalt', projectId).selected, projectId, 'owner-explicit');
      if (mode === 'interrupted-activation') {
        const append = probe.archive.append.bind(probe.archive);
        probe.archive.append = (...args) => { append(...args); throw new Error('lost-guidance-ack'); };
        try { assert.throws(() => guidance.prepare(targets), /lost-guidance-ack/); }
        finally { probe.archive.append = append; }
        assert.equal(guidance.latest(), null);
      } else guidance.prepare(targets);
      const archived = probe.archive.events().find(e => e.text.startsWith('{"schema":"instruction-snapshot@1",')
        && JSON.parse(e.text).guidance.some((block: { text: string }) => block.text === content));
      assert.ok(archived); console.log(JSON.stringify({ readback: archived.ack }));
    } else {
      const run = new AgentRun(probe.store, probe.activity, { binding, source: probe.archive,
        guidance: { session: guidance, targets, operation: { name: 'synthetic.read', targets: [root!] } } },
        { provider: 'fake', model: 'test', route: 'fixture', authNamespace: 'none' }, budget);
      run.receive(randomUUID(), text);
      const request = run.nextModel()!, attempt = run.startModel(request, request.payload);
      assert.ok(run.maySend(attempt.attemptId, request.payload));
      run.finishModel(attempt.attemptId, { text: '', calls: [{ id: 'search', name: 'skill.search', arguments: { query: 'cobalt' } }], stop: 'tools' });
      assert.ok(run.startTool('search'));
      const result = run.coreToolResult('search')!;
      assert.equal(JSON.parse(result.modelResult).entries[0].name, 'cobalt');
      run.finishTool('search', result.modelResult);
      console.log(JSON.stringify({ readback: run.status().tools[0]!.result!.source }));
      run.cancel();
    }
  } else await ordinaryFileRun();
} finally { probe.close(); }

async function ordinaryFileRun() {
  const grantText = 'Owner binds this disposable test project for a controlled file write.';
  const source = mode === 'reuse-grant' ? probe.archive.events().find(e => e.role === 'user' && e.text === grantText)!.ack
    : probe.archive.append(randomUUID(), grantText, 'user');
  const files: FileCapability = { schema: 'file-capability@1', grantId: randomUUID(), binding,
    root: { path: root!, identity: fileIdentity(root!) }, source };
  let discoveryGrantId: string | undefined;
  if (mode === 'granted-read') {
    const projectIds = [sandbox.fixture.projectId!];
    const intent = probe.store.transitionIntent(probe.activity, null, source, { status: 'active', step: 'read' }, grantText);
    const consent = probe.archive.append(randomUUID(), JSON.stringify({ schema: 'memory-discovery-approval@1',
      intentId: intent.intentId, goalEventId: source.eventId, projectIds, targets: {}, maxResults: 8, maxBytes: 131072 }));
    discoveryGrantId = probe.store.authorizeMemoryDiscovery(probe.activity, consent, projectIds, 8).grantId;
  }
  const read = mode === 'read' || mode === 'granted-read' || mode === 'later-read' || mode === 'remember-read-presentation';
  const run = new AgentRun(probe.store,probe.activity,{ binding,source: probe.archive,files, ...(discoveryGrantId ? { discoveryGrantId } : {}) },
    { provider: 'fake',model: 'test',route: 'fixture',authNamespace: 'none' },budget);
  run.receive(sandbox.fixture.eventId,sandbox.fixture.text);
  let count = 0;
  let snapshotId: string | undefined;
  let queued: ReturnType<typeof run.receive> | undefined;
  const host = createFileToolHost(async () => {
    if (mode === 'snapshot-pending') {
      const saved = await backupSandbox(sandbox);
      assert.ok(saved.snapshot); snapshotId = saved.snapshot.id;
    }
    return decision === 'rejected' ? 'rejected' : 'approved';
  });
  if (mode === 'interrupted-read' || mode === 'prior-interrupted-read') {
    const call = { id: 'read-result', name: 'file.read', arguments: { path: fileName } };
    const request = run.nextModel()!, attempt = run.startModel(request, request.payload);
    assert.ok(run.maySend(attempt.attemptId, request.payload));
    run.finishModel(attempt.attemptId, { text: '', stop: 'tools', calls: [call] });
    const opened = await host.prepareFile!(call, files, run.signal);
    try {
      run.presentFile(call.id, opened.target); assert.ok(run.startTool(call.id));
      const receipt = await opened.execute(), append = probe.archive.append.bind(probe.archive);
      assert.equal(receipt.text, content);
      probe.archive.append = (...args) => { append(...args); throw new Error('lost-result-ack'); };
      try { assert.throws(() => run.finishFile(call.id, receipt), /lost-result-ack/); }
      finally { probe.archive.append = append; }
      const readback = probe.archive.lookup(sourceEventId('tool-result', run.runId, call.id));
      assert.ok(readback); assert.ok(!run.status().tools[0]!.result);
      if (mode === 'prior-interrupted-read') {
        run.fail();
        new AgentRun(probe.store, probe.activity, { binding, source: probe.archive },
          { provider: 'fake', model: 'test', route: 'fixture', authNamespace: 'none' }, budget,
          { recovery: { relatedRunId: run.runId, acceptDuplicateRisk: true } }).cancel();
      }
      console.log(JSON.stringify({ readback }));
    } finally { opened.close(); }
    return;
  }
  const result = await pumpAgent(run,{ ...host, async prepareFile(call, capability, signal) {
    const file = await host.prepareFile!(call, capability, signal);
    if (mode !== 'unsettled-write') return file;
    return { ...file, async execute() { await file.execute(); throw new Error('lost-completion'); } };
  }, async *stream(request,_signal,send) {
    send(request.payload);
    if (mode === 'queued' && count === 1) queued = run.receive(randomUUID(), 'Check a separate delivery later.', 'queue');
    const call = read ? { id: 'read-result', name: 'file.read', arguments: { path: 'result.md' } }
      : { id: 'project-output', name: 'file.write', arguments: { path: fileName, content } };
    yield { kind: 'complete',reply: ++count === 1
      ? { text: '',stop: 'tools',calls: [call] }
      : { text: 'Done',stop: 'end',calls: [] } };
  },async execute() { throw new Error('unexpected-non-file-tool'); } });
  assert.equal(result.terminal, mode === 'unsettled-write' ? 'blocked-unknown' : 'completed');
  if (read) assert.equal(result.tools[0]!.result!.outcome, 'success');
  if (decision === 'approved') assert.equal(readFileSync(join(root!,fileName),'utf8'),content);
  const queuedRecord = queued && probe.store.captureMemory(probe.activity, queued, 'A separate delivery is pending.',
    { type: 'fact', scope: { kind: 'session', id: probe.binding.sessionId, resolved: false }, appliesTo: [] }).record.recordId;
  const memorySource = mode === 'remember-read-presentation' ? probe.archive.lookup(sourceEventId('file-presentation', run.runId, 'read-result')) : mode === 'remember-grant' ? source : undefined;
  if (mode === 'remember-read-presentation') assert.ok(memorySource);
  const target = memorySource ? probe.store.captureMemory(probe.activity, memorySource, randomUUID(),
    { type: 'fact', scope: { kind: 'session', id: binding.sessionId, resolved: false }, appliesTo: [] }).record.recordId : undefined;
  console.log(JSON.stringify({ runId: run.runId, snapshotId, queuedRecord, target, readback: read ? result.tools[0]!.result!.source : undefined, controlledFiles: probe.store.maintenanceStatus().controlledFiles }));
}
