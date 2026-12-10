import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AgentRun, DEFAULT_BUDGET } from '@euler/core';
import type { PurgeManifest } from '@euler/core';
import { cliEntry, sendCommand, startCli } from '../src/process-driver.ts';
import { openProbe } from '../src/probe.ts';
import { createSessionSandbox, openSandbox } from '../src/sandbox.ts';

function run(args: string[]) {
  const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

if (process.argv[2] === 'packet') {
  const budget = { ...DEFAULT_BUDGET, contextLimit: 20000, maxTotalTokens: 60000 };
  const probe = openProbe(openSandbox(process.argv[3]!), budget, undefined, undefined, undefined, true);
  try {
    const run = new AgentRun(probe.store, probe.activity, { binding: probe.binding, source: probe.archive },
      { provider: 'fixture', model: 'policy-test', route: 'local', authNamespace: 'local' }, budget);
    run.receive(randomUUID(), 'Check the active synthetic policy.');
    const request = run.nextModel()!, attempt = run.startModel(request, request.payload);
    assert.equal(run.maySend(attempt.attemptId, request.payload), true);
    probe.transport.send(request.payload);
    run.finishModel(attempt.attemptId, { text: 'OK', calls: [], stop: 'end' });
    console.log(JSON.stringify({ runId: run.runId, payload: request.payload }));
  } finally { probe.close(); }
} else if (process.argv[2] === 'seed') {
  const probe = openProbe(openSandbox(process.argv[3]!), undefined, undefined, undefined, undefined, true);
  try {
    const content = process.argv[4] === 'json-boundary' ? '":"' : `A synthetic policy purge fact ${randomUUID()}`;
    const observation = JSON.stringify(`Raw synthetic source material ${randomUUID()}`);
    const original = process.argv[4] === 'overwritten-source-object'
      ? `{"observation":"First count","observation":${observation}}` : `{"observation":${observation}}`;
    const source = probe.archive.append(randomUUID(), original);
    const { record } = probe.store.captureMemory(probe.activity, source, content, {
      type: 'fact', scope: { kind: 'session', id: probe.binding.sessionId, resolved: false }, appliesTo: [],
    });
    console.log(JSON.stringify({ recordId: record.recordId, content, original, record }));
  } finally { probe.close(); }
} else for (const kind of ['attributed', 'public-snapshot', 'ambiguous', 'source-only', 'source-object-quote', 'overwritten-source-object', 'non-roundtrip', 'request-hash', 'json-boundary'] as const) {
  test(`privacy purge preserves owner policy authority for an ${kind} copy`, async () => {
    const sandbox = createSessionSandbox(randomUUID(), randomUUID());
    const directory = mkdtempSync(join(tmpdir(), 'euler-policy-input-'));
    const processes: ReturnType<typeof startCli>[] = [];
    try {
      const target = run([fileURLToPath(import.meta.url), 'seed', sandbox.root, kind]);
      const activate = (name: string, text: string) => {
        const file = join(directory, name);
        writeFileSync(file, text);
        return run([cliEntry, 'policy-activate', '--sandbox', sandbox.root, '--owner', sandbox.fixture.ownerId, '--file', file]);
      };
      const purge = () => {
        const p = startCli(['purge', '--sandbox', sandbox.root, '--record', target.recordId]);
        processes.push(p); return p;
      };
      const rows = (sql: string) => {
        const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
        try { return db.prepare(sql).all(); } finally { db.close(); }
      };
      const copy = kind === 'non-roundtrip' ? `{"rule":${JSON.stringify(target.content)},"rule":"Independent rule."}`
        : kind === 'overwritten-source-object' ? `{"quote":${target.original},"quote":null,"rule":"Independent rule."}`
        : kind === 'ambiguous' ? 'Independent rule.\n' + target.content
        : kind === 'source-only' ? JSON.stringify({ quote: target.original, rule: 'Independent rule.' })
        : kind === 'source-object-quote' ? JSON.stringify({ quote: JSON.parse(target.original), rule: 'Independent rule.' })
        : kind === 'public-snapshot' ? JSON.stringify(target.record) : JSON.stringify({ recordId: target.recordId, content: target.content });
      activate('unrelated', kind === 'json-boundary' ? JSON.stringify({ mode: 'strict' }) : 'Preserve this independent historical rule.');
      const affected = activate('affected', copy);
      const packet = () => run([fileURLToPath(import.meta.url), 'packet', sandbox.root]);
      const ambiguous = ['ambiguous', 'source-only', 'source-object-quote', 'overwritten-source-object', 'non-roundtrip'].includes(kind);
      const before = ambiguous ? null : packet();
      if (before) assert.ok(before.payload.includes(target.recordId));
      const first = purge();
      assert.equal((await first.waitFor('purge-rejected')).reason, 'purge-active-owner-policy-replacement-required:2');
      assert.equal((await first.exit).code, 0);
      assert.equal(rows('SELECT count(*) AS n FROM memory_records')[0]!.n, 1);
      assert.equal(rows("SELECT count(*) AS n FROM memory_events WHERE kind LIKE 'purge-%'")[0]!.n, 0);
      const digest = before && rows('SELECT payload_hash FROM request_assemblies')[0]?.payload_hash;
      const clean = activate('replacement', kind === 'request-hash'
        ? JSON.stringify({ payloadHash: digest }) : 'Keep the clean replacement active.');
      const second = purge();
      if (kind === 'request-hash') {
        assert.equal((await second.waitFor('purge-rejected')).reason, 'purge-active-owner-policy-replacement-required:3');
        assert.equal((await second.exit).code, 0);
        assert.equal(rows('SELECT count(*) AS n FROM owner_policies')[0]!.n, 3);
        return;
      }
      if (ambiguous) {
        assert.equal((await second.waitFor('purge-rejected')).reason, 'purge-owner-policy-ownership-unresolved:2');
        assert.equal((await second.exit).code, 0);
        assert.equal(rows('SELECT count(*) AS n FROM memory_records')[0]!.n, 1);
        assert.equal(rows("SELECT count(*) AS n FROM memory_events WHERE kind LIKE 'purge-%'")[0]!.n, 0);
        assert.equal(rows('SELECT count(*) AS n FROM owner_policies')[0]!.n, 3);
        if (kind === 'source-object-quote' || kind === 'overwritten-source-object') {
          const probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
          try {
            assert.deepEqual(probe.store.readMemory(probe.activity, target.recordId), target.record);
            assert.equal(probe.archive.read(target.record.source).text, target.original);
            assert.equal(rows('SELECT body FROM owner_policies WHERE version=2')[0]!.body, copy);
            assert.equal(probe.store.activePolicy(probe.activity)?.contentHash, clean.contentHash);
          } finally { probe.close(); }
        }
        return;
      }
      const preview = await second.waitFor('purge-preview');
      const manifest = preview.manifest as PurgeManifest;
      assert.deepEqual(manifest.ownerPolicyVersions, [{ ownerId: sandbox.fixture.ownerId, storeId: sandbox.storeId, version: 2, contentHash: affected.contentHash }]);
      assert.equal(rows('SELECT count(*) AS n FROM owner_policies')[0]!.n, 3);
      assert.equal((await sendCommand(second, String(preview.phrase), 'purge-result')).status, 'logical-commit');
      assert.equal((await sendCommand(second, 'cleanup', 'purge-result')).status, 'controlled-complete');
      assert.equal((await second.exit).code, 0);
      assert.deepEqual(rows('SELECT version FROM owner_policies ORDER BY version').map(r => r.version), [1, 3]);
      assert.equal(rows('SELECT content_hash FROM owner_policies WHERE version=3')[0]!.content_hash, clean.contentHash);
      assert.equal(readFileSync(join(directory, 'affected'), 'utf8'), copy);
      assert.deepEqual(rows('SELECT run_id FROM request_runs WHERE redacted=1').map(r => r.run_id), [before.runId]);
      const after = packet();
      assert.ok(after.payload.includes('Keep the clean replacement active.'));
      assert.ok(!after.payload.includes(target.recordId));
      if (kind !== 'json-boundary') assert.ok(!after.payload.includes(target.content));
    } finally {
      for (const p of processes) { if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill(); await p.exit; }
      rmSync(sandbox.root, { recursive: true, force: true });
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
