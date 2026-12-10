#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { openSync, closeSync, constants, fstatSync, readSync, ftruncateSync, fsyncSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { requireProject, DEFAULT_BUDGET, OWNER_POLICY_BYTE_LIMIT, ProbeStore, check } from '@euler/core';
import type { ProbeBudget } from '@euler/core';
import { createSandbox, createSessionSandbox, createSandboxSession, openSandbox, bindingOf, resourcesOf } from './sandbox.ts';
import type { Sandbox } from './sandbox.ts';
import { openProbe } from './probe.ts';
import { startCli } from './process-driver.ts';
import { AGENT_BUDGET, runAgentDemo, runInteractiveSession } from './agent-cli.ts';
import { deliverMemoryInfo, runInfoDelivery, runInfoQuery, runRememberSession } from './owner-memory.ts';
import { runHandoffDemo } from './analysis-handoff.ts';
import { runContextDemo } from './context-cli.ts';
import { backupSandbox, listSandboxBackups, openMaintenanceStore, restoreSandboxSnapshot, runNewRecoverySession } from './backup.ts';
import { runHistorianDemo, runHistorianDrain } from './historian.ts';
import { runCaptureDemo, runCaptureDrain } from './capture.ts';
import { runPurge } from './purge.ts';
import { killPoint } from './kill-point.ts';
import memoryFixture from '../../../fixtures/scoped-memory.json' with { type: 'json' };

function emit(event: string, fields: Record<string, unknown> = {}) {
  process.stdout.write(JSON.stringify({ ...fields, event }) + '\n');
}

async function hold(sandbox: Sandbox, task: boolean, reservationId?: string, waitChildLaunch = false) {
  let probe: ReturnType<typeof openProbe> | undefined = openProbe(sandbox, DEFAULT_BUDGET,
    task ? reservationId ?? { newOwner: 'job' } : undefined);
  let child: ReturnType<typeof startCli> | undefined;
  const lines = createInterface({ input: process.stdin });
  const commands = lines[Symbol.asyncIterator]();
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const input = probe.archive.append(sandbox.fixture.eventId, sandbox.fixture.text);
    probe.archive.read(input);
    if (!task) {
      const reservation = probe.store.reserveChild(probe.activity);
      if (waitChildLaunch) {
        // The synthetic race probe controls ordering instead of polling a
        // transient database state. No child exists before this acknowledgement.
        emit('child-reserved', { reservationId: reservation, activityId: probe.activity.id });
        const command = await commands.next();
        check(!command.done && command.value === 'launch', 'controlled-launch-cancelled');
      }
      child = startCli(['task', '--sandbox', sandbox.root, '--reservation', reservation]);
      if (child.child.pid !== undefined) probe.store.recordChildLaunch(probe.activity, reservation, child.child.pid);
      await child.waitFor('task-ready');
    }
    emit(task ? 'task-ready' : 'runtime-ready', { pid: process.pid, activityId: probe.activity.id, streamId: probe.activity.streamId, incarnation: probe.activity.incarnation, epoch: probe.activity.epoch, childPid: child?.child.pid ?? null, source: input });
    for await (const line of commands) {
      if (line === 'stop') break;
      if (line === 'close') {
        probe?.close();
        probe = undefined;
        emit('probe-closed');
        continue;
      }
      if (line === 'append') {
        try {
          probe!.archive.append(sandbox.fixture.eventId, sandbox.fixture.text);
          emit('late-append-accepted');
        } catch (error) { emit('late-append-blocked', { reason: (error as Error).message }); }
      }
    }
  } finally {
    try {
      probe?.session.cancel();
      if (child) {
        if (child.child.exitCode === null && child.child.signalCode === null) child.command('stop');
        const result = await child.exit;
        emit('controlled-task-exit', { pid: child.child.pid, ...result });
        check(result.code === 0, 'controlled-task-failed');
      }
    } finally {
      lines.close();
      clearInterval(keepAlive);
      probe?.close();
    }
  }
}

async function maintain(sandbox: Sandbox, sessionId?: string) {
  const store = openMaintenanceStore(sandbox, sessionId);
  const coordinator = randomUUID();
  const lines = createInterface({ input: process.stdin });
  try {
    const fence = store.beginMaintenance(coordinator);
    emit('maintenance-closing', { coordinator, epoch: fence.epoch, pid: process.pid });
    const acquire = () => {
      const result = store.acquireMaintenance(coordinator);
      emit(result.acquired ? 'maintenance-exclusive' : 'maintenance-blocked', { coordinator, ...result, fence: store.fence() });
    };
    acquire();
    for await (const line of lines) {
      if (line === 'acquire') acquire();
      if (line === 'inspect') emit('maintenance-status', store.maintenanceStatus());
      if (line === 'seal-recovered' || line.startsWith('seal-recovered ')) {
        const runId = line.slice('seal-recovered '.length);
        try {
          store.sealRecoveredWorkerRequest(coordinator, runId);
          emit('maintenance-request-sealed', { runId });
        } catch (error) {
          emit('maintenance-seal-denied', { reason: (error as Error).message });
        }
      }
      if (line === 'cancel') {
        const cancelled = store.cancelMaintenance(coordinator);
        emit('maintenance-cancelled', { epoch: cancelled.epoch, fence: cancelled });
        break;
      }
      if (line === 'release') {
        const released = store.releaseMaintenance(coordinator);
        emit('maintenance-released', { epoch: released.epoch, fence: released });
        break;
      }
    }
    // EOF closes the process, not the durable fence. A later coordinator must
    // establish this process's actual absence before taking over.
  } finally { lines.close(); store.close(); }
}

function run(sandbox: Sandbox, scenario: string, budget: ProbeBudget) {
  check(['success', 'blocked', 'archive-only', 'archive-failure', 'cancelled'].includes(scenario), 'invalid-scenario');
  const probe = openProbe(sandbox, budget);
  try {
    if (scenario === 'archive-failure') {
      // Deliberate torn carrier in a newly generated disposable fixture only.
      const fd = openSync(join(sandbox.root, 'session.jsonl'), 'r+');
      try { ftruncateSync(fd, 3); fsyncSync(fd); } finally { closeSync(fd); }
    }
    try {
      const turn = probe.session.prepare(sandbox.fixture.eventId, sandbox.fixture.text);
      emit('source-ack', { ack: turn.input, intent: turn.intent, sends: probe.transport.count });
      if (scenario === 'archive-only') {
        emit('run-result', { scenario, source: turn.input, sends: probe.transport.count, eventCount: probe.archive.inspect().eventCount });
        return;
      }
      if (scenario === 'cancelled') probe.session.cancel();
      const receipt = probe.session.dispatch(turn, () => { if (scenario === 'blocked') throw new Error('final-gate-denied'); });
      emit('run-result', { scenario, receipt, sends: probe.transport.count, payloads: probe.transport.payloads,
        eventCount: probe.archive.inspect().eventCount, usage: probe.session.usage() });
    } catch (error) {
      emit('run-result', { scenario, reason: (error as Error).message, sends: probe.transport.count,
        payloads: probe.transport.payloads, usage: probe.session.usage() });
      process.exitCode = 1;
    }
  } finally { probe.close(); }
}

async function maintenanceDemo(sandbox: Sandbox) {
  const runtime = startCli(['hold', '--sandbox', sandbox.root]);
  let maintenance: ReturnType<typeof startCli> | undefined;
  try {
    const ready = await runtime.waitFor('runtime-ready');
    emit('runtime-ready', ready);
    maintenance = startCli(['maintain', '--sandbox', sandbox.root]);
    emit('maintenance-blocked', await maintenance.waitFor('maintenance-blocked'));
    runtime.command('append');
    emit('late-append-blocked', await runtime.waitFor('late-append-blocked'));
    runtime.command('stop');
    emit('controlled-task-exit', await runtime.waitFor('controlled-task-exit'));
    emit('runtime-exit', { pid: runtime.child.pid, ...await runtime.exit });
    maintenance.command('acquire');
    emit('maintenance-exclusive', await maintenance.waitFor('maintenance-exclusive'));
    maintenance.command('release');
    emit('maintenance-released', await maintenance.waitFor('maintenance-released'));
    emit('maintenance-exit', { pid: maintenance.child.pid, ...await maintenance.exit });
    const restored = startCli(['run', '--sandbox', sandbox.root]);
    const result = await restored.waitFor('run-result');
    emit('resumed-run', result);
    check((await restored.exit).code === 0 && result.sends === 1, 'recovery-failed');
  } finally {
    for (const proc of [runtime, maintenance]) {
      if (!proc) continue;
      if (proc.child.exitCode === null && proc.child.signalCode === null) {
        proc.child.stdin.end('stop\n');
        await proc.exit;
      }
    }
  }
}

async function memoryDemo(sandbox: Sandbox) {
  const probe = openProbe(sandbox);
  try {
    const { intent } = probe.session.prepare(sandbox.fixture.eventId, sandbox.fixture.text);
    const input = probe.archive.append(memoryFixture.sourceEventId, memoryFixture.sourceText);
    const options = { type: 'decision' as const, claimKey: memoryFixture.claimKey,
      scope: { kind: 'project' as const, id: requireProject(sandbox.fixture), resolved: true }, appliesTo: memoryFixture.appliesTo };
    const captured = probe.store.captureMemory(probe.activity, input, memoryFixture.memoryText, options);
    const verified = probe.store.verifyMemory(probe.activity, captured.record.recordId, captured.record, 'pass', [input]);
    const activated = probe.store.activateMemory(probe.activity, verified.record.recordId, verified.record);
    const proposalInput = { target: 'synthetic/AGENTS.md', expectedChange: 'Explain the synthetic receipt rule', owner: sandbox.fixture.ownerId,
      scope: options.scope, evidenceRefs: [input], evaluation: { schema: 'evaluation-contract@1' as const, level: 'L0' as const, assertions: ['Check synthetic source bytes'] } };
    const proposalApproval = probe.archive.append(randomUUID(), JSON.stringify({ schema: 'analysis-proposal-approval@1', proposal: proposalInput }));
    const proposal = probe.store.saveEvolutionProposal(probe.activity, proposalApproval, proposalInput);
    const revisionInput = { ...proposalInput, expectedChange: 'Explain the synthetic receipt rule and scope', supersedes: proposal.proposalId };
    const revisionApproval = probe.archive.append(randomUUID(), JSON.stringify({ schema: 'analysis-proposal-approval@1', proposal: revisionInput }));
    const revision = probe.store.saveEvolutionProposal(probe.activity, revisionApproval, revisionInput);
    emit('memory-result', { synthetic: true, intent, captured, verified, activated, proposals: [proposal, revision],
      eligible: probe.store.listEligibleMemories(probe.activity), inspection: probe.store.inspectMemory(probe.activity, activated.record.recordId),
      outbox: probe.store.pendingMemoryProjections(probe.activity) });
  } finally { probe.close(); }
}

async function memoryWorker(sandbox: Sandbox, scenario: string) {
  check(['compete', 'crash-in-transaction', 'crash-after-commit'].includes(scenario), 'invalid-memory-scenario');
  const probe = openProbe(sandbox);
  const lines = createInterface({ input: process.stdin });
  try {
    const expected = probe.store.recoverMemories(probe.activity)[0];
    check(expected, 'memory-required');
    const source = probe.archive.append(randomUUID(), 'Synthetic correction evidence');
    const request = { schema: 'memory-request@1', kind: 'correct', expected,
      args: { recordId: expected.recordId, input: source, content: memoryFixture.correctionText } };
    const requestHash = probe.store.memoryCorrectionRequestHash(expected.recordId, expected, source, request.args.content);
    emit('memory-ready', { pid: process.pid, expected, scenario, request, requestHash });
    for await (const line of lines) {
      if (line !== 'commit') break;
      const change = () => probe.store.correctMemory(probe.activity, expected.recordId, expected, source, request.args.content);
      // Deliberately leave the transaction/process open for the parent kill probe.
      const checkpoint = (stage: string) => killPoint('memory-checkpoint', stage, 5000);
      if (scenario === 'crash-in-transaction') {
        probe.store.withActivity(probe.activity, () => { change(); checkpoint('uncommitted'); });
      } else {
        const result = change();
        if (scenario === 'crash-after-commit') checkpoint('committed-before-ack');
        emit('memory-written', { result });
      }
      break;
    }
  } finally { lines.close(); probe.close(); }
}

function registeredArchiveBinding(sandbox: Sandbox, budget: ProbeBudget, sessionId: string) {
  const probe = openProbe(sandbox, budget, undefined, undefined, undefined, true);
  try {
    const source = probe.store.snapshotSources(probe.activity).find(item => item.binding.sessionId === sessionId);
    check(source, 'archive-session-not-registered');
    return source.binding;
  } finally { probe.close(); }
}

function readPolicyFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.size > 0 && stat.size <= OWNER_POLICY_BYTE_LIMIT, 'invalid-policy-file');
    const bytes = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, null);
      if (!count) break;
      used += count;
    }
    check(used === stat.size, 'policy-file-changed');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, used));
  } finally { closeSync(fd); }
}

async function main() {
  const args = parseArgs({ allowPositionals: true, options: {
    sandbox: { type: 'string' }, owner: { type: 'string' }, host: { type: 'string' },
    scenario: { type: 'string', default: 'success' }, budget: { type: 'string' },
    request: { type: 'string' }, job: { type: 'string' }, record: { type: 'string' }, reservation: { type: 'string' },
    'transport-config': { type: 'string' }, 'capture-config': { type: 'string' }, 'historian-config': { type: 'string' }, interactive: { type: 'boolean', default: false },
    file: { type: 'string' }, attempt: { type: 'string' }, snapshot: { type: 'string' }, session: { type: 'string' },
    'accept-duplicate-risk': { type: 'boolean', default: false },
    'wait-child-launch': { type: 'boolean', default: false },
    'host-info': { type: 'string', default: 'durable' }, 'no-active-project': { type: 'boolean', default: false },
    'synthetic-proposals': { type: 'boolean', default: false }, batch: { type: 'string' },
  } });
  check(args.positionals.length <= 1, 'invalid-command');
  const command = args.positionals[0] ?? 'success';
  check(args.values.file === undefined || command === 'policy-activate', 'policy-only-option');
  if (command === 'policy-activate') {
    check(args.values.sandbox && args.values.owner && args.values.file, 'policy-sandbox-owner-file-required');
    const sandbox = openSandbox(args.values.sandbox);
    check(sandbox.sessionBinding && args.values.owner === sandbox.sessionBinding.ownerId, 'policy-owner-required');
    const binding = args.values.session ? registeredArchiveBinding(sandbox, AGENT_BUDGET, args.values.session) : bindingOf(sandbox);
    const probe = openProbe(sandbox, AGENT_BUDGET, undefined, binding, undefined, true);
    try { emit('policy-activated', probe.store.activatePolicy(probe.activity, args.values.owner, readPolicyFile(args.values.file))); }
    finally { probe.close(); }
    return;
  }
  if (command === 'session-create') {
    const existing = args.values.sandbox ? openSandbox(args.values.sandbox) : null;
    check(existing?.sessionBinding || args.values.owner && args.values.host, 'explicit-owner-host-required');
    const sandbox = existing ?? createSessionSandbox(args.values.owner!, args.values.host!);
    let binding = bindingOf(sandbox);
    if (existing) {
      check(existing.sessionBinding && (!args.values.owner || args.values.owner === binding.ownerId)
        && (!args.values.host || args.values.host === binding.hostId), 'store-binding-mismatch');
      binding = { ...binding, projectId: null, sessionId: randomUUID(), branchId: randomUUID() };
      createSandboxSession(existing, binding);
    }
    emit('session-created', { root: sandbox.root, storeId: sandbox.storeId, binding, mode: 'synthetic-only' });
    return;
  }
  if (command === 'session') {
    check(args.values.sandbox, 'sandbox-required');
    const sandbox = openSandbox(args.values.sandbox);
    return runInteractiveSession(sandbox, {
      ...(args.values.session ? { binding: registeredArchiveBinding(sandbox, AGENT_BUDGET, args.values.session) } : {}),
      ...(args.values['transport-config'] ? { transportConfig: args.values['transport-config'] } : {}),
      ...(args.values['capture-config'] ? { captureConfig: args.values['capture-config'] } : {}),
      ...(args.values['historian-config'] ? { historianConfig: args.values['historian-config'] } : {}),
    });
  }
  const requestCommands = ['request-status', 'request-seal', 'request-reconcile', 'request-resume', 'request-gap'];
  const snapshotCommands = ['backup', 'backups', 'restore-snapshot', 'recovery-new-session'];
  check([...snapshotCommands, ...requestCommands, 'archive-reconcile', 'purge', 'historian', 'historian-drain', 'context', 'capture-drain', 'capture-status', 'capture-reconcile', 'handoff', 'capture', 'agent', 'agent-status', 'remember', 'info', 'create', 'run', 'recover', 'memory', 'memory-worker', 'memory-reconcile', 'hold', 'task', 'maintain', 'maintenance-status', 'success', 'blocked', 'archive-failure', 'archive-only', 'cancelled', 'maintenance'].includes(command), 'invalid-command');
  const options = args.values.budget ? JSON.parse(args.values.budget) as Partial<ProbeBudget> : {};
  check(args.values.session === undefined || command === 'archive-reconcile' || command === 'maintain', 'session-selection-unavailable');
  check(!args.values['wait-child-launch'] || command === 'hold', 'hold-only-option');
  check(Object.keys(options).every(key => key in DEFAULT_BUDGET), 'invalid-budget');
  const budget = { ...DEFAULT_BUDGET, ...options };
  if (['run', 'recover', 'memory', 'memory-worker', 'memory-reconcile', 'remember', 'info', 'hold', 'task', 'maintain', 'maintenance-status'].includes(command)) check(args.values.sandbox, 'sandbox-required');
  if (snapshotCommands.includes(command) || command === 'archive-reconcile') check(args.values.sandbox, 'sandbox-required');
  if (command === 'purge') check(args.values.sandbox, 'purge-sandbox-required');
  if (command === 'restore-snapshot') check(args.values.snapshot, 'snapshot-required');
  if (['historian-drain','capture-drain','capture-status','capture-reconcile'].includes(command)) check(args.values.sandbox, 'sandbox-required');
  check(!args.values['capture-config'] || ['agent','remember','capture-drain'].includes(command), 'capture-config-command-required');
  check(!args.values['historian-config'] || ['agent','historian-drain'].includes(command), 'historian-config-command-required');
  if (command === 'capture-reconcile') check(args.values.job, 'capture-identity-required');
  if (['capture','handoff'].includes(command)) check(!args.values['transport-config'], 'capture-real-route-unavailable');
  if (requestCommands.includes(command)) check(args.values.sandbox && args.values.request, 'request-identity-required');
  // Fault injection never modifies a caller-selected existing sandbox.
  if (command === 'archive-failure' || args.values.scenario === 'archive-failure') check(!args.values.sandbox, 'fault-requires-fresh-sandbox');
  const sandbox = args.values.sandbox ? openSandbox(args.values.sandbox) : createSandbox();
  emit('sandbox', { root: sandbox.root, storeId: sandbox.storeId, fixtureDigest: sandbox.fixtureDigest, mode: 'synthetic-only' });
  if (command === 'archive-reconcile') {
    const binding = args.values.session === undefined ? undefined : registeredArchiveBinding(sandbox, budget, args.values.session);
    const probe = openProbe(sandbox, budget, undefined, binding, undefined, true);
    try { emit('archive-reconciled', { sources: probe.archive.reconcile(), sends: probe.transport.count }); }
    finally { probe.close(); }
    return;
  }
  if (command === 'backup') { emit('backup-result', await backupSandbox(sandbox)); return; }
  if (command === 'backups') { emit('backups', { snapshots: listSandboxBackups(sandbox) }); return; }
  if (command === 'restore-snapshot') { emit('snapshot-restored', await restoreSandboxSnapshot(sandbox, args.values.snapshot!)); return; }
  if (command === 'recovery-new-session') { emit('recovery-new-session', runNewRecoverySession(sandbox)); return; }
  if (command === 'capture-status' || command === 'capture-reconcile') {
    const probe = openProbe(sandbox, budget, undefined, undefined, undefined, true);
    try {
      if (command === 'capture-reconcile') emit('capture-reconciliation', { ledger: probe.store.reconcileCaptureJob(probe.activity, args.values.job!) });
      emit('capture-status', { jobs: args.values.job ? [probe.store.readCaptureJob(probe.activity, args.values.job)] : probe.store.listCaptureJobs(probe.activity) });
    } finally { probe.close(); }
    return;
  }
  if (command === 'capture-drain') { await runCaptureDrain(sandbox, args.values['capture-config'], probe => deliverMemoryInfo(sandbox, probe)); return runInfoDelivery(sandbox); }
  if (command === 'historian') return runHistorianDemo(sandbox, args.values.scenario === 'success' ? 'synthetic' : args.values.scenario, args.values['transport-config']);
  if (command === 'historian-drain') return runHistorianDrain(sandbox, args.values['historian-config'], args.values.request);
  if (command === 'context') return runContextDemo(sandbox, args.values.scenario === 'success' ? 'synthetic' : args.values.scenario, args.values['transport-config']);
  if (command === 'handoff') return runHandoffDemo(sandbox, args.values.scenario);
  if (command === 'capture') { await runCaptureDemo(sandbox, args.values.scenario, probe => deliverMemoryInfo(sandbox, probe)); return runInfoDelivery(sandbox); }
  if (command === 'agent') return runAgentDemo(sandbox, args.values.scenario === 'success' ? 'tool' : args.values.scenario,
    { ...AGENT_BUDGET, ...options }, { interactive: args.values.interactive,
      ...(args.values['capture-config'] ? { captureConfig: args.values['capture-config'] } : {}),
      ...(args.values['historian-config'] ? { historianConfig: args.values['historian-config'] } : {}),
      ...(args.values['transport-config'] ? { transportConfig: args.values['transport-config'] } : {}),
      ...(args.values.request ? { recovery: { relatedRunId: args.values.request, acceptDuplicateRisk: args.values['accept-duplicate-risk'] } } : {}) });
  if (command === 'agent-status') {
    check(args.values.request && args.values.sandbox, 'request-identity-required');
    const probe = openProbe(sandbox, budget, undefined, undefined, undefined, true);
    try { emit('agent-status', { runId: args.values.request, status: probe.store.agentStatus(probe.activity, args.values.request), ledger: probe.store.requestStatus(probe.activity, args.values.request) }); }
    finally { probe.close(); }
    return;
  }
  if (command === 'remember') {
    check(['durable', 'unavailable'].includes(args.values['host-info']), 'invalid-host-info');
    return runRememberSession(sandbox, { hostInfo: args.values['host-info'] as 'durable' | 'unavailable',
      noActiveProject: args.values['no-active-project'], scenario: args.values.scenario,
      syntheticProposals: args.values['synthetic-proposals'],
      ...(args.values['transport-config'] ? { transportConfig: args.values['transport-config'] } : {}),
      ...(args.values['capture-config'] ? { captureConfig: args.values['capture-config'] } : {}) });
  }
  if (command === 'info') return runInfoQuery(sandbox, args.values.batch);
  if (requestCommands.includes(command)) {
    const probe = openProbe(sandbox, budget, undefined, undefined, command === 'request-resume'
      ? { relatedRunId: args.values.request!, acceptDuplicateRisk: args.values['accept-duplicate-risk'] } : undefined, true);
    try {
      if (command === 'request-gap') probe.store.markRequestRecoveryGap(probe.activity, args.values.request!);
      if (command === 'request-seal') probe.store.sealRequestRun(probe.activity, args.values.request!);
      if (command === 'request-reconcile') {
        check(args.values.attempt, 'reconciliation-attempt-required');
        const old = probe.store.requestStatus(probe.activity, args.values.request!);
        check(old.attempts.some(attempt => attempt.attemptId === args.values.attempt), 'attempt-owner-mismatch');
        probe.store.reconcileRequestAttempt(probe.activity, args.values.attempt);
      }
      const status = probe.store.requestStatus(probe.activity, args.values.request!);
      if (command === 'request-resume') {
        const source = status.assemblies.at(-1)?.sources[0];
        check(source, 'recovery-source-required');
        const text = probe.archive.read(source).text;
        const receipt = probe.session.dispatch(probe.session.prepare(source.eventId, text));
        emit('request-resumed', { relatedRunId: status.run.runId, receipt });
      } else emit('request-status', { ...status, warning: status.recovery
        ? 'Recovered from snapshot with a gap. This old stream is blocked; start a new session.'
        : status.attempts.some(attempt => attempt.outcome === 'unknown-sent')
        ? 'Unknown delivery: repeating work may duplicate cost or side effects. Reconcile or explicitly accept this risk for a linked new run.' : null });
    } finally { probe.close(); }
    return;
  }
  if (command === 'create') return;
  if (command === 'hold' || command === 'task') return hold(sandbox, command === 'task', args.values.reservation, args.values['wait-child-launch']);
  if (command === 'purge') return runPurge(sandbox, args.values.record, args.values.scenario);
  if (command === 'maintain') return maintain(sandbox, args.values.session);
  if (command === 'maintenance-status') {
    const store = new ProbeStore(resourcesOf(sandbox), sandbox.storeId, bindingOf(sandbox), false, undefined, sandbox.appId);
    try { emit('maintenance-status', store.maintenanceStatus()); }
    finally { store.close(); }
    return;
  }
  if (command === 'maintenance') return maintenanceDemo(sandbox);
  if (command === 'recover') {
    const probe = openProbe(sandbox);
    try { emit('recovered', { source: probe.archive.lookup(sandbox.fixture.eventId), intent: probe.session.recoverIntent(), memories: probe.store.recoverMemories(probe.activity), eventCount: probe.archive.inspect().eventCount, sends: 0 }); }
    finally { probe.close(); }
    return;
  }
  if (command === 'memory-worker') return memoryWorker(sandbox, args.values.scenario);
  if (command === 'memory-reconcile') {
    check(args.values.record && args.values.request, 'memory-identity-required');
    const probe = openProbe(sandbox);
    try {
      emit('memory-reconciled', { operation: probe.store.lookupMemoryOperation(probe.activity, args.values.record, args.values.request),
        recovered: probe.store.recoverMemory(probe.activity, args.values.record), outbox: probe.store.pendingMemoryProjections(probe.activity) });
    } finally { probe.close(); }
    return;
  }
  if (command === 'memory') return memoryDemo(sandbox);
  run(sandbox, command === 'run' ? args.values.scenario : command, budget);
}

main().catch(error => { emit('error', { reason: (error as Error).message }); process.exitCode = 1; });
