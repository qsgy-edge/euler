import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AgentRun, DEFAULT_BUDGET, sha256 } from '@euler/core';
import { startCli } from '../src/process-driver.ts';

const budget = { ...DEFAULT_BUDGET, contextLimit: 20000, maxTotalTokens: 60000, outputReserve: 1024, maxModelAttempts: 3 };
const credential = 'synthetic-x14-A';
const identity = { provider: 'fixture', model: 'x14', authNamespace: 'domain-A', credentialEnv: 'EULER_X14_TEST_KEY' };
const settings = { authorization: 'synthetic-test-only', contextWindow: 20000, maxTokens: 1024, budget, captureCapability: 'standard' };

test('X-14: same wire bytes cannot cross a frozen namespace or rotated Host credential before dispatch', async t => {
  const root = mkdtempSync(join(tmpdir(), 'euler-x14-')), path = join(root, 'route.json');
  const received: { valid: boolean; body: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    received.push({ valid: req.headers.authorization === `Bearer ${credential}`, body });
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] }));
  });
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(root, { recursive: true, force: true }); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const record = { ...identity, baseUrl, credentialSha256: sha256(credential) };
  const pin = JSON.stringify(record);
  const config = { ...identity, baseUrl, ...settings };
  // This isolated test process plays the Host. Set the independent pin before loading any CLI transport.
  process.env.EULER_PROVIDER_BINDING = pin;
  process.env.EULER_X14_TEST_KEY = credential;
  process.env.EULER_X14_OTHER_KEY = credential;
  t.after(() => {
    delete process.env.EULER_PROVIDER_BINDING; delete process.env.EULER_X14_TEST_KEY; delete process.env.EULER_X14_OTHER_KEY;
  });
  const { configuredTransport, HttpModelTransport } = await import('../src/model-transport.ts');
  const { openProbe } = await import('../src/probe.ts');
  const { pumpAgent } = await import('../src/agent-pump.ts');
  const { createSandbox, bindingOf } = await import('../src/sandbox.ts');
  for (const changed of [{ provider: 'unconfirmed' }, { model: 'other' }, { baseUrl: baseUrl + '/other' },
    { authNamespace: 'domain-B' }, { credentialEnv: 'EULER_X14_OTHER_KEY' }]) {
    writeFileSync(path, JSON.stringify({ ...config, ...changed }));
    assert.throws(() => configuredTransport(path), /provider-binding-mismatch/);
  }
  writeFileSync(path, JSON.stringify({ ...config, credentialSha256: sha256(credential) }));
  assert.throws(() => configuredTransport(path), /invalid-transport-config/);
  writeFileSync(path, JSON.stringify(config));
  const { transport, model } = configuredTransport(path);
  assert.throws(() => new HttpModelTransport({ ...model, baseUrl: 'https://example.invalid' }, budget,
    () => credential), /provider-binding-required/);
  let first: import('@euler/core').ModelRequest | undefined;
  for (const [scenario, reason] of [['changed-key', 'provider-binding-mismatch'], ['missing-key', 'credential-unavailable'],
    ['removed-pin', 'provider-binding-changed'], ['replaced-pin', 'provider-binding-changed'],
    ['wrong-namespace', 'route-mismatch'], ['swapped-request', 'dispatch-request-mismatch'],
    ['wrong-wire-model', 'route-mismatch'], ['valid', null]] as const) {
    await t.test(scenario, async () => {
      const differentDomain = scenario === 'wrong-namespace' || scenario === 'swapped-request';
      const sandbox = createSandbox(), probe = openProbe(sandbox, budget, undefined, undefined, undefined, true);
      try {
        const run = new AgentRun(probe.store, probe.activity, { binding: bindingOf(sandbox), source: probe.archive,
          encode(neutral) {
            if (differentDomain) assert.throws(() => transport.encode(neutral), /route-mismatch/);
            if (scenario === 'changed-key') {
              process.env.EULER_X14_TEST_KEY = 'synthetic-x14-B';
              assert.throws(() => transport.encode(neutral), /provider-binding-mismatch/);
              process.env.EULER_X14_TEST_KEY = credential;
            }
            // A miswired encoder may produce identical bytes across domains, or the wrong model.
            const payload = transport.encode({ ...neutral, authNamespace: identity.authNamespace });
            return scenario === 'wrong-wire-model' ? JSON.stringify({ ...JSON.parse(payload), model: 'different' }) : payload;
          } }, { provider: identity.provider, model: identity.model, route: baseUrl,
            authNamespace: differentDomain ? 'domain-B' : identity.authNamespace }, budget);
        run.receive(sandbox.fixture.eventId, sandbox.fixture.text);
        const expected = scenario === 'valid' ? 1 : 0;
        let attempts = 0, observations = 0;
        let rejection: string | null = null;
        await pumpAgent(run, { async *stream(request, signal, send) {
          first ??= request;
          if (scenario === 'removed-pin') delete process.env.EULER_PROVIDER_BINDING;
          if (scenario === 'changed-key') process.env.EULER_X14_TEST_KEY = 'synthetic-x14-B';
          if (scenario === 'missing-key') delete process.env.EULER_X14_TEST_KEY;
          if (scenario === 'replaced-pin') {
            process.env.EULER_X14_TEST_KEY = 'synthetic-x14-B';
            process.env.EULER_PROVIDER_BINDING = JSON.stringify({ ...record, credentialSha256: sha256('synthetic-x14-B') });
          }
          const outbound = scenario === 'swapped-request' ? first : request;
          try { yield* transport.stream(outbound, signal, (...args) => {
            const attempt = send(...args); attempts++; return attempt;
          }, () => { observations++; }); }
          catch (error) { rejection = (error as Error).message; throw error; }
        }, async execute() { throw new Error('unexpected-tool'); } });
        const ledger = probe.store.requestStatus(probe.activity, run.runId);
        assert.equal(ledger.assemblies.length, 1, scenario);
        if (scenario !== 'wrong-wire-model') assert.equal(ledger.assemblies[0]!.payloadHash, first!.payloadHash);
        if (scenario === 'swapped-request') {
          assert.notEqual(ledger.assemblies[0]!.assemblyId, first!.assemblyId);
          assert.equal(JSON.parse(ledger.assemblies[0]!.route).authNamespace, 'domain-B');
          assert.equal(first!.target.authNamespace, identity.authNamespace);
        }
        assert.deepEqual({ registered: ledger.attempts.length, delivered: received.length, rejection },
          { registered: expected, delivered: expected, rejection: reason }, scenario);
        assert.equal(attempts, expected, scenario); assert.equal(observations, expected, scenario);
        assert.equal(transport.count, expected, scenario);
        assert.doesNotMatch(JSON.stringify(ledger) + JSON.stringify(received), new RegExp(`synthetic-x14-[AB]|${record.credentialSha256}`));
      } finally {
        process.env.EULER_PROVIDER_BINDING = pin; process.env.EULER_X14_TEST_KEY = credential;
        probe.close(); rmSync(sandbox.root, { recursive: true, force: true });
      }
    });
  }
  assert.deepEqual(received, [{ valid: true, body: first!.payload }]);

  // Both independent background queues must reject another domain under the same Host pin.
  const { createCaptureWorker } = await import('../src/capture.ts');
  const sandbox = createSandbox(), probe = openProbe(sandbox, budget, undefined, undefined, undefined, true);
  try {
    const run = new AgentRun(probe.store, probe.activity, { binding: bindingOf(sandbox), source: probe.archive },
      { provider: 'fixture', model: 'background-source', route: 'fixture', authNamespace: 'local' }, budget);
    const release = run.observeExecution();
    try {
      run.receive(randomUUID(), 'Synthetic work for the Historian.');
      for (const id of ['first', 'recent']) {
        const request = run.nextModel(); assert.ok(request);
        const attempt = run.startModel(request, request.payload);
        assert.ok(run.maySend(attempt.attemptId, request.payload));
        run.finishModel(attempt.attemptId, { text: 'Synthetic observation. '.repeat(80), stop: 'tools',
          calls: [{ id, name: 'controlled.echo', arguments: { text: id } }] });
        run.startTool(id); run.finishTool(id, 'Synthetic result.');
      }
      const job = probe.store.queueHistorianBoundary(probe.activity, run.runId, { minBytes: 1000, maxBytes: 30000 });
      assert.ok(job); run.cancel();
    } finally { release(); }
    probe.store.queueOwnerCapture(probe.activity, probe.archive.append(randomUUID(), '记住：合成内容'));
    writeFileSync(path, JSON.stringify({ ...config, authNamespace: 'domain-B' }));
    for (const consumer of ['memory', 'historian'] as const) {
      const worker = createCaptureWorker(path, undefined, undefined, consumer);
      await assert.rejects(worker(probe), /provider-binding-mismatch/);
      const job = probe.store.listCaptureJobs(probe.activity, 1, true, consumer)[0]!;
      assert.equal(job.reason, 'capture-configuration-unavailable');
    }
    assert.equal(received.length, 1);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('X-14: CLI rejects missing, invalid or cross-domain Host records without exposing their contents', async t => {
  const root = mkdtempSync(join(tmpdir(), 'euler-x14-launch-')), path = join(root, 'route.json');
  const { createSandbox } = await import('../src/sandbox.ts');
  const sandbox = createSandbox();
  t.after(() => { for (const dir of [root, sandbox.root]) rmSync(dir, { recursive: true, force: true }); });
  const baseUrl = 'http://127.0.0.1:1/v1';
  writeFileSync(path, JSON.stringify({ ...identity, baseUrl, ...settings }));
  const record = { ...identity, baseUrl, credentialSha256: sha256(credential) };
  for (const [binding, reason] of [[undefined, 'provider-binding-required'], ['broken-synthetic-pin', 'invalid-provider-binding'],
    [JSON.stringify({ ...record, authNamespace: '' }), 'invalid-provider-binding'],
    [JSON.stringify({ ...record, credentialSha256: sha256('synthetic-x14-B') }), 'provider-binding-mismatch']] as const) {
    const env: NodeJS.ProcessEnv = { ...process.env, EULER_X14_TEST_KEY: credential };
    if (binding) env.EULER_PROVIDER_BINDING = binding; else delete env.EULER_PROVIDER_BINDING;
    const cli = startCli(['agent', '--sandbox', sandbox.root, '--scenario', 'real', '--transport-config', path], 15000, undefined, env);
    const exit = await cli.exit;
    assert.equal(exit.code, 1);
    assert.equal(cli.observations.find(row => row.event === 'error')?.reason, reason);
    assert.doesNotMatch(JSON.stringify(cli.observations) + cli.stderr(), /broken-synthetic-pin|synthetic-x14-[AB]|credentialSha256/);
  }
});
