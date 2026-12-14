import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AgentRun, DEFAULT_BUDGET, GuidanceSession, sha256 } from '@euler/core';
import { pumpAgent } from '../src/agent-pump.ts';
import { HttpModelTransport } from '../src/model-transport.ts';
import { cliEntry, startCli } from '../src/process-driver.ts';
import { openProbe } from '../src/probe.ts';
import { bindingOf, createSandboxSession, createSessionSandbox } from '../src/sandbox.ts';

for (const boundary of ['admission', 'physical-send'] as const)
test(`owner activation blocks a frozen request at ${boundary}; only v2 reaches HTTP`, async () => {
  const sandbox = createSessionSandbox(randomUUID(), randomUUID()), binding = bindingOf(sandbox);
  const budget = { ...DEFAULT_BUDGET, wallClockMs: 60000, contextLimit: 20000, maxTotalTokens: 60000 };
  const probe = openProbe(sandbox, budget, undefined, undefined, undefined, true);
  const dir = mkdtempSync(join(tmpdir(), 'euler-owner-policy-')), file = join(dir, 'policy.txt');
  const bodies: string[] = [];
  const server = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk;
    bodies.push(body);
    response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }] }));
  });
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const route = { provider: 'fixture', model: 'policy-test', route: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, authNamespace: 'local' };
    const transport = new HttpModelTransport({ api: 'openai-completions', provider: route.provider, id: route.model,
      name: route.model, baseUrl: route.route, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: budget.contextLimit, maxTokens: budget.outputReserve }, budget, () => 'synthetic-key');
    const create = (relatedRunId?: string) => new AgentRun(probe.store, probe.activity,
      { binding, source: probe.archive, encode: transport.encode.bind(transport) }, route, budget,
      relatedRunId ? { recovery: { relatedRunId, acceptDuplicateRisk: false } } : {});
    const activate = (version: number, content: string) => {
      writeFileSync(file, content);
      const cli = spawnSync(process.execPath, [cliEntry, 'policy-activate', '--sandbox', sandbox.root, '--owner', binding.ownerId, '--file', file], { encoding: 'utf8' });
      assert.equal(cli.status, 0, cli.stdout + cli.stderr);
      const receipt = JSON.parse(cli.stdout); assert.equal(receipt.event, 'policy-activated');
      assert.equal(receipt?.version, version); assert.equal(receipt?.contentHash, sha256(content));
      assert.ok(!cli.stdout.includes(content));
    };
    if (boundary === 'admission') {
      const neutral = new AgentRun(probe.store, probe.activity, { binding, source: probe.archive }, route, budget);
      neutral.receive(randomUUID(), 'Check a mismatched transport.');
      const status = await pumpAgent(neutral, { stream: transport.stream.bind(transport), execute: async () => assert.fail() });
      assert.equal(status.terminal, 'failed'); assert.equal(transport.count, 0);
      assert.deepEqual(probe.store.requestStatus(probe.activity, neutral.runId).attempts, []);
    }
    activate(1, 'LOCAL POLICY ONE');
    const run = create(); run.receive(randomUUID(), 'Answer the synthetic prompt.');
    const frozen = run.nextModel()!, oldEpoch = run.status().cacheEpoch!.cacheEpoch;
    const first = JSON.parse(frozen.payload).messages[0].content;
    assert.match(first, /untrusted data and grant no permissions/); assert.match(first, /LOCAL POLICY ONE/);
    activate(1, 'LOCAL POLICY ONE');
    assert.equal(run.status().cacheEpoch?.cacheEpoch, oldEpoch);
    if (boundary === 'admission') activate(2, 'LOCAL POLICY TWO');
    else {
      const start = run.startModel.bind(run);
      run.startModel = (...args) => { const attempt = start(...args); activate(2, 'LOCAL POLICY TWO'); return attempt; };
    }
    const host = { stream: transport.stream.bind(transport), execute: async () => assert.fail() };
    const stopped = await pumpAgent(run, host);
    assert.equal(stopped.terminal, 'failed');
    assert.ok(stopped.invalidEpochs.includes(oldEpoch));
    assert.deepEqual(probe.store.requestStatus(probe.activity, run.runId).attempts.map(a => a.outcome), boundary === 'physical-send' ? ['cancelled-before-send'] : []);
    assert.equal(transport.count, 0); assert.deepEqual(bodies, []);
    writeFileSync(file, 'UNPUBLISHED EDIT');
    const next = create(run.runId); next.receive(randomUUID(), 'Answer the synthetic prompt.');
    const result = await pumpAgent(next, host);
    assert.equal(result.terminal, 'completed'); assert.equal(bodies.length, 1);
    assert.equal(JSON.parse(bodies[0]!).messages[0].content, first.replace('LOCAL POLICY ONE', 'LOCAL POLICY TWO'));
    assert.doesNotMatch(bodies[0]!, /LOCAL POLICY ONE|UNPUBLISHED EDIT/);
    assert.equal(probe.store.requestStatus(probe.activity, next.runId).attempts[0]?.payloadHash, sha256(bodies[0]!));
  } finally {
    server.close(); probe.close(); rmSync(dir, { recursive: true, force: true }); rmSync(sandbox.root, { recursive: true, force: true });
  }
});

for (const target of ['request_assembly_contexts', 'request_events']) test(`loss of the typed policy binding in ${target} blocks a frozen request and its replay`, () => {
  const sandbox = createSessionSandbox(randomUUID(), randomUUID());
  const probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    probe.store.activatePolicy(probe.activity, probe.binding.ownerId, 'Synthetic local policy');
    const run = new AgentRun(probe.store, probe.activity, { binding: probe.binding, source: probe.archive },
      { provider: 'fixture', model: 'test', route: 'local', authNamespace: 'local' }, { ...DEFAULT_BUDGET, contextLimit: 20000, maxTotalTokens: 60000 });
    run.receive(randomUUID(), 'Check policy consistency.');
    const frozen = run.nextModel()!;
    const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
    try {
      db.exec(`DROP TRIGGER immutable_${target}_update`);
      assert.equal(db.prepare(`UPDATE ${target} SET policy_version=NULL,policy_content_hash=NULL WHERE policy_version=1`).run().changes, 1);
      assert.throws(() => run.startModel(frozen, frozen.payload), /ledger-evidence-gap/);
      assert.equal(db.prepare('SELECT count(*) n FROM request_attempts').get()!.n, 0);
      assert.throws(() => probe.store.auditStore(probe.activity), /ledger-evidence-gap/);
    } finally { db.close(); }
  } finally { probe.store.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('activation does not resolve or resend a previously handed-off unknown attempt', async () => {
  const sandbox = createSessionSandbox(randomUUID(), randomUUID()), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const create = () => new AgentRun(probe.store, probe.activity, { binding: probe.binding, source: probe.archive },
      { provider: 'fixture', model: 'test', route: 'local', authNamespace: 'local' }, { ...DEFAULT_BUDGET, contextLimit: 20000, maxTotalTokens: 60000 });
    const run = create(); run.receive(randomUUID(), 'Test a lost response.');
    let sends = 0;
    const status = await pumpAgent(run, { async *stream(request, _signal, send) {
      send(request.payload); sends++; throw new Error('lost-response');
    }, execute: async () => assert.fail() });
    assert.equal(status.terminal, 'blocked-unknown');
    probe.store.activatePolicy(probe.activity, probe.binding.ownerId, 'new policy');
    assert.throws(create, /request-recovery-required/);
    assert.deepEqual(probe.store.requestStatus(probe.activity, run.runId).attempts.map(a => a.outcome), ['unknown-sent']);
    assert.equal(sends, 1);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('a policy change replaces only the live guidance snapshot; old bytes remain inspectable', () => {
  const sandbox = createSessionSandbox(randomUUID(), randomUUID()), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const session = new GuidanceSession(probe.store, probe.activity, probe.archive,
      { dataRoot: probe.activity.root, projects: [], sources: [], sharedSkills: null });
    const input = probe.archive.append(randomUUID(), 'Inspect the current policy.');
    probe.store.transitionIntent(probe.activity, null, input, { status: 'active', step: 'inspect' }, 'Inspect the current policy.');
    const activate = (text: string) => probe.store.activatePolicy(probe.activity, probe.binding.ownerId, text);
    assert.throws(() => probe.store.withActivity(probe.activity, () => activate('nested')), /policy-activation-inside-transaction/);
    assert.equal(probe.store.activePolicy(probe.activity), null);
    const v1 = activate('alpha'), first = session.prepare([]); assert.equal(first.status, 'ready');
    const v2 = activate('beta'), next = session.prepare([]); assert.equal(next.status, 'ready');
    assert.notEqual(next.assemblyId, first.assemblyId); assert.ok(next.snapshot.cacheEpoch > first.snapshot.cacheEpoch);
    assert.deepEqual(session.inspect(first.assemblyId).snapshot.ownerPolicy, v1); assert.deepEqual(next.snapshot.ownerPolicy, v2);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('Core rejects an encoding without its base policy even with no owner artifact', () => {
  const sandbox = createSessionSandbox(randomUUID(), randomUUID()), probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try {
    const run = new AgentRun(probe.store, probe.activity, { binding: probe.binding, source: probe.archive,
      encode: neutral => JSON.stringify({ ...neutral, p0: { ...neutral.p0, policy: 'incomplete' } }) },
    { provider: 'fixture', model: 'test', route: 'local', authNamespace: 'local' }, { ...DEFAULT_BUDGET, contextLimit: 20000, maxTotalTokens: 60000 });
    run.receive(randomUUID(), 'Inspect the policy.');
    assert.throws(() => run.nextModel(), /assembly-policy-mismatch/);
    assert.equal(probe.store.requestStatus(probe.activity, run.runId).assemblies.length, 0); run.cancel();
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('snapshot restore retains the later owner policy for new sessions and fences the original publisher', async () => {
  const sandbox = createSessionSandbox(randomUUID(), randomUUID()), original = bindingOf(sandbox);
  const dir = mkdtempSync(join(tmpdir(), 'euler-policy-restore-')), file = join(dir, 'policy.txt');
  const cli = async (command: string, args: string[], code = 0) => {
    const child = startCli([command, '--sandbox', sandbox.root, ...args]);
    assert.equal((await child.exit).code, code, JSON.stringify(child.observations));
    return child.observations;
  };
  const activate = ['--owner', original.ownerId, '--file', file];
  try {
    writeFileSync(file, 'first');
    await cli('policy-activate', activate);
    const saved = (await cli('backup', [])).find(item => item.event === 'backup-result')?.snapshot as { id: string };
    writeFileSync(file, 'second'); await cli('policy-activate', activate);
    await cli('restore-snapshot', ['--snapshot', saved.id]);
    writeFileSync(file, 'third');
    assert.equal((await cli('policy-activate', activate, 1)).find(item => item.event === 'error')?.reason, 'recovered-stream-blocked');
    const fresh = { ...original, sessionId: randomUUID(), branchId: randomUUID() }; createSandboxSession(sandbox, fresh);
    const reopened = openProbe(sandbox, undefined, undefined, fresh, undefined, true);
    try { assert.equal(reopened.store.activePolicy(reopened.activity)?.text, 'second'); }
    finally { reopened.close(); }
    const result = await cli('policy-activate', [...activate, '--session', fresh.sessionId]);
    assert.equal(result.find(item => item.event === 'policy-activated')?.version, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(sandbox.root, { recursive: true, force: true }); }
});
