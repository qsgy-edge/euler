import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { AgentRun, AnalysisArtifacts } from '@euler/core';
import { AGENT_BUDGET } from '../src/agent-cli.ts';
import { approvedSourceUnit } from './support/source-publication.ts';
import { evolutionBudget } from './support/memory-evolution.ts';
import corpus from '../../../fixtures/t10-retrieval-dev.json' with { type: 'json' };
import supplement from '../../../fixtures/t10-retrieval-supplement.json' with { type: 'json' };
import { createSandbox, createSandboxSession, bindingOf } from '../src/sandbox.ts';
import { openProbe } from '../src/probe.ts';

const corpusDigest = 'c389e0256e980832d96241e6cd84286bf13098d348d795cff4ab4b0009d9c600';
assert.equal(createHash('sha256').update(readFileSync(new URL('../../../fixtures/t10-retrieval-dev.json', import.meta.url))).digest('hex'), corpusDigest);
assert.equal(createHash('sha256').update(readFileSync(new URL('../../../fixtures/t10-retrieval-supplement.json', import.meta.url))).digest('hex'),
  'd0d63c08714250d356435dad9bf9fae6a0c4eef249991ea2f803dbf94c26240a');

function approveDiscovery(probe: ReturnType<typeof openProbe>, projectIds: string[], maxResults: number,
  targets: Record<string, { agent?: string; platform?: string; component?: string }> = {}, maxBytes = 131072) {
  const intent = probe.store.readIntent(probe.activity)!;
  return probe.archive.append(randomUUID(), JSON.stringify({ schema: 'memory-discovery-approval@1',
    intentId: intent.intentId, goalEventId: intent.goalInput.eventId, projectIds, targets, maxResults, maxBytes }));
}



test('D02: a CJK substring reaches its current canonical memory', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const entry = corpus.cases.find(item => item.id === 'D02')!;
    const source = probe.archive.append(randomUUID(), 'synthetic evidence');
    const options = { type: 'fact' as const, scope: { kind: 'project' as const, id: sandbox.fixture.projectId, resolved: true }, appliesTo: [] };
    const captured = probe.store.captureMemory(probe.activity, source, entry.content, options).record;
    const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
    const active = probe.store.activateMemory(probe.activity, verified.recordId, verified).record;
    probe.store.drainSearchProjection(probe.activity);
    const page = probe.store.searchMemories(probe.activity, { query: entry.query });
    assert.equal(page.status, 'ready');
    assert.equal(page.results[0]?.kind, 'memory');
    assert.equal(page.results[0]?.record.recordId, active.recordId);
    assert.equal(page.results[0]?.record.content, entry.content);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('explicit single-Han memory search pages through authorized cross-session matches', () => {
  const sandbox = createSandbox(), writer = openProbe(sandbox);
  try {
    const inputs = ['记住决定：榆桥检查先核对原件', '记住决定：备用标签为榆', '记住决定：代号〇号'];
    const records = inputs.map(text => writer.store.rememberMemory(writer.activity,
      { input: writer.archive.append(randomUUID(), text, 'user'), hostInfo: 'durable' }).record!);
    writer.store.drainSearchProjection(writer.activity);
    const binding = { ...bindingOf(sandbox), sessionId: randomUUID(), branchId: randomUUID() };
    createSandboxSession(sandbox, binding);
    const reader = openProbe(sandbox, undefined, undefined, binding);
    try {
      const search = { query: '榆', limit: 1 };
      assert.equal(reader.store.searchMemories(reader.activity, search).coverage.reason, 'unsupported-query');
      const literal = { ...search, mode: 'single-han' as const };
      const first = reader.store.searchMemories(reader.activity, literal);
      assert.equal(first.status, 'ready');
      assert.deepEqual(first.results.map(hit => hit.unitId), [records[0]!.recordId]);
      assert.equal(first.retrieval?.queryTokenizer, 'single-han-literal@1');
      assert.equal(first.retrieval?.bm25, null);
      assert.equal(first.retrieval?.candidates[0]?.scoreKind, 'literal-order');
      assert.ok(first.nextCursor);
      const second = reader.store.searchMemories(reader.activity, { ...literal, cursor: first.nextCursor });
      assert.deepEqual(second.results.map(hit => hit.unitId), [records[1]!.recordId]);
      assert.equal(second.nextCursor, null);
      assert.equal(reader.store.retrieveMemorySource(reader.activity,
        { recordId: second.results[0]!.unitId, offset: 0, limit: 256 }).text, inputs[1]);
      assert.deepEqual(reader.store.searchMemories(reader.activity, { ...literal, query: '〇' }).results.map(hit => hit.unitId),
        [records[2]!.recordId]);
      assert.throws(() => reader.store.searchMemories(reader.activity, { ...literal, query: '榆桥' }), /invalid-single-han-query/);
    } finally { reader.close(); }
  } finally { writer.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('single-Han search limits the readable matching scope, not already excluded project rows', t => {
  const { a, b, first, second, remember, search } = discoveryPair(t);
  const remoteIds: string[] = [];
  for (let index = 0; index <= 256; index++) {
    const input = second.archive.append(randomUUID(), index === 256 ? '记住决定：唯一榆桥记录' : `记住决定：无关条目 ${index}`, 'user');
    const saved = second.store.rememberMemory(second.activity, { input, hostInfo: 'durable' });
    assert.equal(saved.status, 'activated');
    remoteIds.push(saved.record!.recordId);
  }
  while (second.store.drainSearchProjection(second.activity, 128).length) { /* drain the fixture */ }
  const literal = { query: '榆', mode: 'single-han' as const };
  const page = second.store.searchMemories(second.activity, literal);
  assert.equal(page.status, 'unavailable');
  assert.equal(page.coverage.reason, 'single-han-scan-limit');
  assert.deepEqual(page.coverage.inspectedProjects, []);
  assert.deepEqual(page.results, []);
  assert.equal(page.truncated, true);
  assert.equal(page.nextCursor, null);
  const normal = second.store.searchMemories(second.activity, { query: '榆桥' });
  assert.equal(normal.results.length, 1);
  assert.equal(normal.retrieval?.candidates[0]?.scoreKind, 'bm25');

  const local = remember(first, '榆桥保留标识');
  first.store.drainSearchProjection(first.activity);
  assert.equal(search(literal).coverage.reason, 'single-han-scan-limit');
  const expectPartial = () => {
    for (const query of [literal, { query: '榆桥' }]) {
      const partial = search(query);
      assert.deepEqual(partial.results.map(hit => hit.unitId), [local]);
      assert.deepEqual(partial.coverage.inspectedProjects, [a]);
      assert.deepEqual(partial.coverage.unavailableReasons, { [b]: 'index-lag' });
    }
  };
  remember(second, '待索引条目');
  expectPartial();
  second.store.drainSearchProjection(second.activity);
  for (const id of remoteIds.slice(0, 129)) second.store.forgetMemory(second.activity, id, second.store.readMemory(second.activity, id));
  expectPartial(); // Each forgotten head is also visible from its obsolete projection.
});

test('D01/D03/D04/D05: frozen exact, boundary, synonym and single-Han judgments', () => {
  for (const entry of corpus.cases.filter(item => item.id !== 'D02')) {
    const sandbox = createSandbox();
    const probe = openProbe(sandbox);
    try {
      const source = probe.archive.append(randomUUID(), `Evidence for ${entry.id}`);
      const captured = probe.store.captureMemory(probe.activity, source, entry.content, {
        type: 'fact', scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true }, appliesTo: [],
      }).record;
      const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
      probe.store.activateMemory(probe.activity, verified.recordId, verified);
      probe.store.drainSearchProjection(probe.activity);
      const page = probe.store.searchMemories(probe.activity, { query: entry.query });
      assert.equal(page.status, 'ready', entry.id);
      assert.deepEqual(page.results.map(result => result.unitId), entry.gold === 'hit' ? [captured.recordId] : [], entry.id);
    } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
  }
});

test('Latin script boundaries and one-digit exact terms remain searchable beside Han', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const source = probe.archive.append(randomUUID(), 'mixed-script evidence');
    const captured = probe.store.captureMemory(probe.activity, source, '缓存API 7', {
      type: 'fact', scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true }, appliesTo: [],
    }).record;
    const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
    probe.store.activateMemory(probe.activity, verified.recordId, verified);
    probe.store.drainSearchProjection(probe.activity);
    for (const query of ['API', '7', '缓存']) {
      const page = probe.store.searchMemories(probe.activity, { query });
      assert.equal(page.status, 'ready');
      assert.deepEqual(page.results.map(item => item.unitId), [captured.recordId], query);
    }
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('S01: lexical lanes cover two different task questions', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const entry = supplement.cases.find(item => item.id === 'S01')!;
    const ids = entry.records!.map(content => {
      const source = probe.archive.append(randomUUID(), `Evidence: ${content}`);
      const captured = probe.store.captureMemory(probe.activity, source, content, {
        type: 'fact', scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true }, appliesTo: [],
      }).record;
      const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
      return probe.store.activateMemory(probe.activity, verified.recordId, verified).record.recordId;
    });
    probe.store.drainSearchProjection(probe.activity);
    const page = probe.store.searchMemories(probe.activity, { query: entry.query });
    assert.equal(page.status, 'ready');
    assert.deepEqual(new Set(page.results.map(item => item.unitId)), new Set(ids));
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('a tight result budget covers separate lexical questions before near duplicates', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    for (const content of ['Cache setting alpha', 'Cache setting beta', 'Cache setting delta',
      'Socket setting gamma ' + 'noise '.repeat(150), 'Socket setting theta ' + 'noise '.repeat(150),
      'Socket setting sigma ' + 'noise '.repeat(150)]) {
      const source = probe.archive.append(randomUUID(), `Evidence: ${content}`);
      const captured = probe.store.captureMemory(probe.activity, source, content, {
        type: 'fact', scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true }, appliesTo: [],
      }).record;
      const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
      probe.store.activateMemory(probe.activity, verified.recordId, verified);
    }
    probe.store.drainSearchProjection(probe.activity);
    const page = probe.store.searchMemories(probe.activity, { query: 'cache socket', limit: 2 });
    assert.equal(page.results.length, 2);
    assert.equal(page.truncated, true);
    assert.ok(page.results.some(item => item.kind === 'memory' && item.record.content.startsWith('Cache')));
    assert.ok(page.results.some(item => item.kind === 'memory' && item.record.content.startsWith('Socket')));
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('an oversized first candidate cannot block a later fitting fact', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const ids = [ 'Atlas ' + 'noise '.repeat(500), 'Atlas small' ].map(content => {
      const source = probe.archive.append(randomUUID(), `Evidence: ${content.slice(0, 20)}`);
      const captured = probe.store.captureMemory(probe.activity, source, content, {
        type: 'fact', scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true }, appliesTo: [],
      }).record;
      const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
      return probe.store.activateMemory(probe.activity, verified.recordId, verified).record.recordId;
    });
    probe.store.drainSearchProjection(probe.activity);
    const page = probe.store.searchMemories(probe.activity, { query: 'Atlas', byteBudget: 1800 });
    assert.equal(page.status, 'ready');
    assert.deepEqual(page.results.map(item => item.unitId), [ids[1]]);
    assert.equal(page.truncated, true);
    assert.equal(page.coverage.reason, 'oversized-candidate-skipped');
    assert.equal(page.nextCursor, null);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('numeric terms gate near neighbors before normal result admission', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const ids = ['RFC 42 route', 'RFC 43 route', 'RFC 43 route; phase 42 approved'].map(content => {
      const source = probe.archive.append(randomUUID(), `Evidence ${content}`);
      const captured = probe.store.captureMemory(probe.activity, source, content, {
        type: 'fact', scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true }, appliesTo: [],
      }).record;
      const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
      return probe.store.activateMemory(probe.activity, verified.recordId, verified).record.recordId;
    });
    probe.store.drainSearchProjection(probe.activity);
    assert.deepEqual(probe.store.searchMemories(probe.activity, { query: 'RFC 42 route' }).results.map(hit => hit.unitId), [ids[0]]);
    assert.deepEqual(probe.store.searchMemories(probe.activity, { query: 'RFC 99 route' }).results, []);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

for (const request of [{ query: 'RFC 43 route' }, { query: '榆', mode: 'single-han' as const }]) {
  test(`local search matches the revision that survives source revalidation: ${request.query}`, () => {
    const sandbox = createSandbox(), probe = openProbe(sandbox);
    const binding = { ...probe.binding, sessionId: randomUUID() };
    createSandboxSession(sandbox, binding);
    const sibling = openProbe(sandbox, undefined, undefined, binding);
    try {
      const original = probe.store.rememberMemory(probe.activity, {
        input: probe.archive.append(randomUUID(), '记住决定：RFC 42 route', 'user'), hostInfo: 'durable' }).record!;
      const text = 'RFC 43 route 榆', source = sibling.archive.append(randomUUID(), text, 'user');
      const newer = probe.store.reviseMemory(probe.activity, original.recordId, original, source, text, [source]).record;
      probe.store.drainSearchProjection(probe.activity);
      assert.deepEqual(probe.store.searchMemories(probe.activity, request).results.map(hit => hit.unitId), [newer.recordId]);
      const archive = sibling.store.sessionSource(binding).path;
      renameSync(archive, archive + '.away');
      try {
        const page = probe.store.searchMemories(probe.activity, request);
        assert.equal(page.status, 'ready');
        assert.deepEqual(page.results, []);
        assert.equal(probe.store.readMemory(probe.activity, original.recordId).revisionId, original.revisionId);
      } finally { renameSync(archive + '.away', archive); }
      probe.store.drainSearchProjection(probe.activity);
      const hit = probe.store.searchMemories(probe.activity, { query: 'RFC 42 route' }).results[0];
      assert.ok(hit?.kind === 'memory' && hit.record.revisionId === original.revisionId);
    } finally { sibling.close(); probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
  });
}

test('a number bound to identifiers on both sides rejects an interrupted phrase', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const ids = ['foo 2026 bar', 'foo 2026 unrelated bar', 'foo unrelated 2026 bar'].map(content => {
      const source = probe.archive.append(randomUUID(), `Evidence: ${content}`);
      const captured = probe.store.captureMemory(probe.activity, source, content, {
        type: 'fact', scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true }, appliesTo: [],
      }).record;
      const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
      return probe.store.activateMemory(probe.activity, verified.recordId, verified).record.recordId;
    });
    probe.store.drainSearchProjection(probe.activity);
    assert.deepEqual(probe.store.searchMemories(probe.activity, { query: 'foo 2026 bar' }).results.map(hit => hit.unitId), [ids[0]]);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('overlapping current validity windows share one claim result slot', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const ids = ['Atlas setting alpha', 'Atlas setting beta'].map((content, index) => {
      const source = probe.archive.append(randomUUID(), `Evidence ${content}`);
      const captured = probe.store.captureMemory(probe.activity, source, content, {
        type: 'fact', scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true }, appliesTo: [], claimKey: 'Atlas setting',
        validFrom: new Date(Date.now() - (index + 1) * 60_000).toISOString(),
        validUntil: new Date(Date.now() + (index + 1) * 60_000).toISOString(),
      }).record;
      const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
      return probe.store.activateMemory(probe.activity, verified.recordId, verified).record.recordId;
    });
    probe.store.drainSearchProjection(probe.activity);
    const page = probe.store.searchMemories(probe.activity, { query: 'Atlas' });
    assert.equal(page.status, 'ready');
    assert.equal(page.results.length, 1);
    assert.ok(ids.includes(page.results[0]!.unitId));
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('workspace memory is evaluated for each approved target while retaining its source project', () => {
  const sandbox = createSandbox();
  const targetBinding = { ...bindingOf(sandbox), projectId: randomUUID(), sessionId: randomUUID() };
  createSandboxSession(sandbox, targetBinding);
  const probe = openProbe(sandbox);
  const target = openProbe(sandbox, undefined, undefined, targetBinding);
  try {
    const workspaceId = randomUUID();
    probe.store.bindWorkspace(probe.activity, workspaceId, [sandbox.fixture.projectId, targetBinding.projectId]);
    const targetPlatform = process.platform === 'linux' ? 'win32' : 'linux';
    const source = probe.archive.append(randomUUID(), 'Shared socket evidence');
    const captured = probe.store.captureMemory(probe.activity, source, 'Socket target mode', {
      type: 'fact', scope: { kind: 'workspace', id: workspaceId, resolved: true }, appliesTo: [`platform:${targetPlatform}`],
    }).record;
    const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
    probe.store.activateMemory(probe.activity, verified.recordId, verified);
    probe.store.drainSearchProjection(probe.activity);
    const goal = 'Analyze both workspace members';
    const input = probe.archive.append(randomUUID(), goal);
    probe.store.transitionIntent(probe.activity, null, input, { status: 'active', step: 'analysis' }, goal);
    const targets = {
      [sandbox.fixture.projectId]: { agent: 'cli', platform: process.platform },
      [targetBinding.projectId]: { agent: 'cli', platform: targetPlatform },
    };
    const approval = approveDiscovery(probe, [sandbox.fixture.projectId, targetBinding.projectId], 4, targets);
    const { grantId } = probe.store.authorizeMemoryDiscovery(probe.activity, approval,
      [sandbox.fixture.projectId, targetBinding.projectId], 4, targets);
    const page = probe.store.searchMemories(probe.activity, { query: 'Socket', grantId });
    assert.equal(page.status, 'ready');
    assert.equal(page.results.length, 1);
    const hit = page.results[0];
    assert.equal(hit?.kind, 'memory');
    assert.equal(hit?.projectId, sandbox.fixture.projectId);
    assert.equal(hit?.targetProjectId, targetBinding.projectId);
    if (hit?.kind === 'memory') assert.equal(hit.applicability, 'applicable');
  } finally { target.close(); probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('one shared fact can occupy separate target pages without losing source provenance', () => {
  const sandbox = createSandbox();
  const other = { ...bindingOf(sandbox), projectId: randomUUID(), sessionId: randomUUID() };
  createSandboxSession(sandbox, other);
  const sourceHost = openProbe(sandbox);
  const targetHost = openProbe(sandbox, undefined, undefined, other);
  try {
    const workspaceId = randomUUID();
    sourceHost.store.bindWorkspace(sourceHost.activity, workspaceId, [sandbox.fixture.projectId, other.projectId]);
    const source = sourceHost.archive.append(randomUUID(), 'Shared workspace evidence');
    const captured = sourceHost.store.captureMemory(sourceHost.activity, source, 'Socket shared mode', {
      type: 'fact', scope: { kind: 'workspace', id: workspaceId, resolved: true }, appliesTo: [],
    }).record;
    const verified = sourceHost.store.verifyMemory(sourceHost.activity, captured.recordId, captured, 'pass', [source]).record;
    sourceHost.store.activateMemory(sourceHost.activity, verified.recordId, verified);
    sourceHost.store.drainSearchProjection(sourceHost.activity);
    const local = targetHost.store.searchMemories(targetHost.activity, { query: 'Socket' });
    assert.equal(local.results[0]?.projectId, sandbox.fixture.projectId);
    assert.equal(local.results[0]?.targetProjectId, other.projectId);
    const goal = 'Analyze both members';
    const input = sourceHost.archive.append(randomUUID(), goal);
    sourceHost.store.transitionIntent(sourceHost.activity, null, input, { status: 'active', step: 'analysis' }, goal);
    const targets = {
      [sandbox.fixture.projectId]: { agent: 'cli', platform: process.platform },
      [other.projectId]: { agent: 'cli', platform: process.platform },
    };
    const approval = approveDiscovery(sourceHost, [sandbox.fixture.projectId, other.projectId], 2, targets);
    const { grantId } = sourceHost.store.authorizeMemoryDiscovery(sourceHost.activity, approval,
      [sandbox.fixture.projectId, other.projectId], 2, targets);
    const first = sourceHost.store.searchMemories(sourceHost.activity, { query: 'Socket', grantId, limit: 1 });
    assert.equal(first.results.length, 1);
    assert.ok(first.nextCursor);
    const second = sourceHost.store.searchMemories(sourceHost.activity, { query: 'Socket', grantId, limit: 1, cursor: first.nextCursor! });
    assert.equal(second.results.length, 1);
    assert.equal(second.nextCursor, null);
    assert.equal(first.results[0]?.unitId, second.results[0]?.unitId);
    assert.deepEqual(new Set([first.results[0]?.targetProjectId, second.results[0]?.targetProjectId]),
      new Set([sandbox.fixture.projectId, other.projectId]));
    assert.ok([...first.results, ...second.results].every(hit => hit.projectId === sandbox.fixture.projectId));
  } finally { targetHost.close(); sourceHost.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('equivalent applicability syntax deduplicates the same current claim and target', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    for (const [index, condition] of ['linux', 'platform:linux'].entries()) {
      const source = probe.archive.append(randomUUID(), `Evidence for ${condition}`);
      const captured = probe.store.captureMemory(probe.activity, source, `Socket setting ${index}`, {
        type: 'fact', scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true },
        appliesTo: [condition], claimKey: 'Socket setting',
      }).record;
      const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
      probe.store.activateMemory(probe.activity, verified.recordId, verified);
    }
    probe.store.drainSearchProjection(probe.activity);
    const page = probe.store.searchMemories(probe.activity, { query: 'Socket', target: { agent: 'cli', platform: 'linux' } });
    assert.equal(page.status, 'ready');
    assert.equal(page.results.length, 1);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('numeric identifiers require both neighboring query terms', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const entries = ['foo 2026 unrelated bar', 'foo 2026 bar', 'foo unrelated 2026 bar'];
    const ids = entries.map(content => {
      const source = probe.archive.append(randomUUID(), `Evidence: ${content}`);
      const captured = probe.store.captureMemory(probe.activity, source, content, {
        type: 'fact', scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true }, appliesTo: [],
      }).record;
      const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
      return probe.store.activateMemory(probe.activity, verified.recordId, verified).record.recordId;
    });
    probe.store.drainSearchProjection(probe.activity);
    const page = probe.store.searchMemories(probe.activity, { query: 'foo 2026 bar' });
    assert.deepEqual(page.results.map(item => item.unitId), [ids[1]]);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('S02: equivalent current claims in one project occupy one result slot', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const entry = supplement.cases.find(item => item.id === 'S02')!;
    const ids = entry.records!.map(content => {
      const source = probe.archive.append(randomUUID(), `Evidence: ${content}`);
      const captured = probe.store.captureMemory(probe.activity, source, content, {
        type: 'fact', scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true }, appliesTo: [], claimKey: entry.claimKey!,
      }).record;
      const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
      return probe.store.activateMemory(probe.activity, verified.recordId, verified).record.recordId;
    });
    probe.store.drainSearchProjection(probe.activity);
    const page = probe.store.searchMemories(probe.activity, { query: entry.query });
    assert.equal(page.status, 'ready');
    assert.deepEqual(page.results.map(item => item.unitId), [ids[0]]);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('S03: FTS operators are treated as untrusted lexical input', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const entry = supplement.cases.find(item => item.id === 'S03')!;
    const ids = entry.records!.map(content => {
      const source = probe.archive.append(randomUUID(), `Evidence: ${content}`);
      const captured = probe.store.captureMemory(probe.activity, source, content, {
        type: 'fact', scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true }, appliesTo: [],
      }).record;
      const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
      return probe.store.activateMemory(probe.activity, verified.recordId, verified).record.recordId;
    });
    probe.store.drainSearchProjection(probe.activity);
    const page = probe.store.searchMemories(probe.activity, { query: entry.query });
    assert.equal(page.status, 'ready');
    assert.deepEqual(new Set(page.results.map(item => item.unitId)), new Set(ids));
    const malformed = probe.store.searchMemories(probe.activity, { query: 'cache" OR *' });
    assert.deepEqual(malformed.results.map(item => item.unitId), [ids[0]]);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('S05: an undersized page budget never emits a partial fact', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const source = probe.archive.append(randomUUID(), 'budget evidence');
    const captured = probe.store.captureMemory(probe.activity, source, 'Atlas budget', {
      type: 'fact', scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true }, appliesTo: [],
    }).record;
    const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
    probe.store.activateMemory(probe.activity, verified.recordId, verified);
    probe.store.drainSearchProjection(probe.activity);
    const page = probe.store.searchMemories(probe.activity, { query: 'Atlas', byteBudget: 1 });
    assert.equal(page.status, 'unavailable');
    assert.equal(page.coverage.reason, 'result-over-budget');
    assert.deepEqual(page.results, []);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('X01/X02/X05/X09: only an owner-bound task grant can discover another registered project', () => {
  const sandbox = createSandbox();
  const secondBinding = { ...bindingOf(sandbox), projectId: randomUUID(), sessionId: randomUUID() };
  createSandboxSession(sandbox, secondBinding);
  const first = openProbe(sandbox);
  const second = openProbe(sandbox, undefined, undefined, secondBinding);
  try {
    const primarySource = first.archive.append(randomUUID(), 'primary synthetic evidence');
    const otherSource = second.archive.append(randomUUID(), 'other synthetic evidence');
    const primaryScope = { kind: 'project' as const, id: sandbox.fixture.projectId, resolved: true };
    const otherScope = { kind: 'project' as const, id: secondBinding.projectId, resolved: true };
    const a = first.store.captureMemory(first.activity, primarySource, 'Atlas index primary', { type: 'fact', scope: primaryScope, appliesTo: [] }).record;
    const b = second.store.captureMemory(second.activity, otherSource, 'Atlas index secondary', { type: 'fact', scope: otherScope, appliesTo: [] }).record;
    for (const [probe, record, source] of [[first, a, primarySource], [second, b, otherSource]] as const) {
      const verified = probe.store.verifyMemory(probe.activity, record.recordId, record, 'pass', [source]).record;
      probe.store.activateMemory(probe.activity, record.recordId, verified);
      probe.store.drainSearchProjection(probe.activity);
    }
    const local = first.store.searchMemories(first.activity, { query: 'Atlas' });
    assert.deepEqual(local.results.map(item => item.projectId), [sandbox.fixture.projectId]);
    const unbound = first.store.searchMemories(first.activity, { query: 'Atlas', noActiveProject: true });
    assert.deepEqual(unbound.results, []);
    assert.deepEqual(unbound.coverage.allowedProjects, []);
    assert.equal(unbound.coverage.reason, 'no-active-project');
    assert.throws(() => first.store.searchMemories(first.activity, { query: 'Atlas', grantId: randomUUID() }), /discovery-not-authorized/);
    const text = 'Owner authorizes read-only analysis of two registered synthetic projects';
    const instruction = first.archive.append(randomUUID(), text);
    first.store.transitionIntent(first.activity, null, instruction, { status: 'active', step: 'analysis' }, text);
    assert.throws(() => first.store.authorizeMemoryDiscovery(first.activity, instruction, [secondBinding.projectId], 1), /discovery-consent-required/);
    const consent = approveDiscovery(first, [sandbox.fixture.projectId, secondBinding.projectId], 4);
    for (const role of ['assistant', 'tool'] as const) {
      const forged = first.archive.append(randomUUID(), first.archive.read(consent).text, role);
      assert.throws(() => first.store.authorizeMemoryDiscovery(first.activity, forged,
        [sandbox.fixture.projectId, secondBinding.projectId], 4), /discovery-consent-required/);
    }
    const grant = first.store.authorizeMemoryDiscovery(first.activity, consent, [sandbox.fixture.projectId, secondBinding.projectId], 4);
    const page = first.store.searchMemories(first.activity, { query: 'Atlas', grantId: grant.grantId, noActiveProject: true });
    assert.equal(page.status, 'ready');
    assert.deepEqual(new Set(page.results.map(item => item.projectId)), new Set([sandbox.fixture.projectId, secondBinding.projectId]));
    assert.deepEqual(new Set(page.results.map(item => item.unitId)), new Set([a.recordId, b.recordId]));
    assert.ok(page.results.every(item => item.kind === 'memory' && item.applicability === 'needs-verification'
      && item.exposureMode === 'reference_only'));
    const unknownProject = randomUUID();
    const unavailable = approveDiscovery(first, [unknownProject], 1);
    assert.throws(() => first.store.authorizeMemoryDiscovery(first.activity, unavailable, [unknownProject], 1), /discovery-project-unavailable/);
    assert.throws(() => first.store.authorizeMemoryDiscovery(first.activity, consent, [secondBinding.projectId], 4), /discovery-consent-required/);
    const firstPage = first.store.searchMemories(first.activity, { query: 'Atlas', grantId: grant.grantId, limit: 1 });
    assert.equal(firstPage.results.length, 1);
    assert.equal(firstPage.truncated, true);
    assert.deepEqual(new Set(firstPage.coverage.inspectedProjects), new Set([sandbox.fixture.projectId, secondBinding.projectId]));
    assert.equal(firstPage.coverage.candidateCount, 2);
    assert.ok(firstPage.nextCursor);
    const secondPage = first.store.searchMemories(first.activity, { query: 'Atlas', grantId: grant.grantId, limit: 1, cursor: firstPage.nextCursor });
    assert.equal(secondPage.results.length, 1);
    assert.equal(secondPage.truncated, false);
    assert.notEqual(secondPage.results[0]?.unitId, firstPage.results[0]?.unitId);
    assert.equal(first.store.searchMemories(first.activity, { query: 'Atlas', grantId: grant.grantId }).coverage.reason, 'task-budget-exhausted');
    first.store.revokeMemoryDiscovery(first.activity, grant.grantId);
    assert.throws(() => first.store.searchMemories(first.activity, { query: 'Atlas', grantId: grant.grantId, cursor: firstPage.nextCursor! }), /discovery-not-authorized/);
    const nextConsent = approveDiscovery(first, [secondBinding.projectId], 2);
    assert.throws(() => first.store.authorizeMemoryDiscovery(first.activity, nextConsent, [secondBinding.projectId], 2), /discovery-already-authorized/);
    const end = first.archive.append(randomUUID(), 'Finish synthetic analysis');
    const current = first.store.readIntent(first.activity)!;
    const completed = first.store.transitionIntent(first.activity, current.eventId, end, { status: 'completed', step: 'done' });
    const resumedInput = first.archive.append(randomUUID(), 'Continue after completion');
    first.store.transitionIntent(first.activity, completed.eventId, resumedInput, { status: 'active', step: 'new-analysis' });
    assert.throws(() => first.store.authorizeMemoryDiscovery(first.activity, nextConsent, [secondBinding.projectId], 2), /discovery-consent-required/);
  } finally { second.close(); first.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

function discoveryPair(t: TestContext, maxResults = 24, options: { platforms?: [string, string]; maxBytes?: number } = {}) {
  const sandbox = createSandbox();
  const a = sandbox.fixture.projectId, b = randomUUID();
  const binding = { ...bindingOf(sandbox), projectId: b, sessionId: randomUUID() };
  createSandboxSession(sandbox, binding);
  const first = openProbe(sandbox), second = openProbe(sandbox, undefined, undefined, binding);
  t.after(() => { second.close(); first.close(); rmSync(sandbox.root, { recursive: true, force: true }); });
  const goal = 'Compare the two approved projects', projects = [a, b].sort();
  first.store.transitionIntent(first.activity, null, first.archive.append(randomUUID(), goal), { status: 'active', step: 'analysis' }, goal);
  const targets = options.platforms ? { [a]: { agent: 'cli', platform: options.platforms[0] }, [b]: { agent: 'cli', platform: options.platforms[1] } } : {};
  const approval = approveDiscovery(first, projects, maxResults, targets, options.maxBytes);
  const { grantId } = first.store.authorizeMemoryDiscovery(first.activity, approval, projects, maxResults, targets, options.maxBytes);
  const remember = (probe: typeof first, text: string) => probe.store.rememberMemory(probe.activity,
    { input: probe.archive.append(randomUUID(), `记住决定：${text}`, 'user'), hostInfo: 'durable' }).record!.recordId;
  const search = (request: Parameters<typeof first.store.searchMemories>[1]) => first.store.searchMemories(first.activity, { ...request, grantId });
  return { sandbox, a, b, projects, first, second, remember, search, grantId };
}

test('discovery returns only independently readable projects until their peer catches up', t => {
  const { sandbox, a, b, projects, first, second, remember, search, grantId } = discoveryPair(t);
  const a1 = remember(first, 'Cedar 榆 east Spruce'), a2 = remember(first, 'Cedar 榆 west Spruce');
  const b1 = remember(second, 'Cedar 榆 northern marker');
  first.store.drainSearchProjection(first.activity);
  second.store.drainSearchProjection(second.activity);
  remember(second, 'Unrelated pending change');
  for (const query of [{ query: 'Cedar' }, { query: '榆', mode: 'single-han' as const }]) {
    const page = search(query);
    assert.equal(page.status, 'ready');
    assert.deepEqual(page.coverage, { allowedProjects: projects, inspectedProjects: [a], unavailableProjects: [b],
      unavailableReasons: { [b]: 'index-lag' }, candidateCount: 2, complete: false, reason: 'index-lag' });
    assert.deepEqual(new Set(page.results.map(hit => hit.unitId)), new Set([a1, a2]));
    assert.equal(page.truncated, true);
    assert.equal(page.nextCursor, null);
    assert.ok(!JSON.stringify(page).includes(b1));
  }
  const empty = search({ query: 'absent' });
  assert.deepEqual(empty.results, []);
  assert.deepEqual(empty.coverage.unavailableReasons, { [b]: 'index-lag' });
  const tiny = search({ query: 'Cedar', byteBudget: 1 });
  assert.equal(tiny.coverage.reason, 'result-over-budget');
  assert.deepEqual(tiny.coverage.inspectedProjects, [a]);
  assert.deepEqual(tiny.coverage.unavailableProjects, [b]);
  assert.deepEqual(tiny.coverage.unavailableReasons, { [b]: 'index-lag' });
  const small = { query: 'Spruce', limit: 1 }, one = search(small);
  assert.ok(one.nextCursor);
  const two = search({ ...small, cursor: one.nextCursor });
  assert.notEqual(two.results[0]!.unitId, one.results[0]!.unitId);
  assert.equal(two.nextCursor, null);
  second.store.drainSearchProjection(second.activity);
  const db = new DatabaseSync(`${sandbox.root}/probe.sqlite`, { readOnly: true });
  try {
    const used = () => Number(db.prepare('SELECT used_queries FROM memory_discovery_grants WHERE grant_id=?').get(grantId)!.used_queries);
    const before = used();
    for (let i = 0; i < 2; i++) assert.throws(() => search({ ...small, cursor: one.nextCursor! }), /invalid-search-cursor/);
    assert.equal(used(), before + 2);
  } finally { db.close(); }
  const restored = search({ query: 'Cedar' });
  assert.deepEqual(restored.coverage.inspectedProjects, projects);
  assert.deepEqual(restored.coverage.unavailableProjects, []);
  assert.deepEqual(new Set(restored.results.map(hit => hit.unitId)), new Set([a1, a2, b1]));
});

test('a missing confirmed project archive does not spend result budget on unreadable records', t => {
  const { a, b, first, second, remember, search, grantId } = discoveryPair(t, 2);
  const local = remember(first, 'Birch local');
  remember(second, 'Birch remote');
  for (const probe of [first, second]) probe.store.drainSearchProjection(probe.activity);
  const archive = second.store.sessionSource(second.binding).path;
  renameSync(archive, archive + '.away');
  try {
    for (let index = 0; index < 2; index++) {
      const page = search({ query: 'Birch' });
      assert.deepEqual(page.results.map(hit => hit.unitId), [local]);
      assert.deepEqual(page.coverage.inspectedProjects, [a]);
      assert.deepEqual(page.coverage.unavailableReasons, { [b]: 'canonical-evidence-gap' });
      assert.equal(page.nextCursor, null);
    }
    assert.equal(search({ query: 'Birch' }).coverage.reason, 'task-budget-exhausted');
    first.store.revokeMemoryDiscovery(first.activity, grantId);
    assert.throws(() => search({ query: 'Birch' }), /discovery-not-authorized/);
  } finally { renameSync(archive + '.away', archive); }
});

test('a missing corroborating archive in B leaves independent matches in A readable', t => {
  const { sandbox, first, second, a, b, search, remember } = discoveryPair(t);
  const binding = { ...second.binding, sessionId: randomUUID() };
  createSandboxSession(sandbox, binding);
  const sibling = openProbe(sandbox, undefined, undefined, binding);
  try {
    const local = remember(first, 'Laurel 桂 green');
    const remote = remember(second, 'Laurel 桂 red');
    assert.equal(remember(sibling, 'Laurel 桂 red'), remote);
    for (const probe of [first, second]) probe.store.drainSearchProjection(probe.activity);
    assert.deepEqual(new Set(search({ query: 'Laurel' }).results.map(hit => hit.unitId)), new Set([local, remote]));
    const archive = sibling.store.sessionSource(binding).path;
    renameSync(archive, archive + '.away');
    try {
      for (const query of [{ query: 'Laurel' }, { query: '桂', mode: 'single-han' as const }]) {
        const page = search(query);
        assert.deepEqual(page.results.map(hit => hit.unitId), [local]);
        assert.deepEqual(page.coverage.inspectedProjects, [a]);
        assert.deepEqual(page.coverage.unavailableReasons, { [b]: 'canonical-evidence-gap' });
      }
    } finally { renameSync(archive + '.away', archive); }
  } finally { sibling.close(); }
});

test('a shared fact applicable only to B does not block an independently supported A target', t => {
  const { a, b, first, second, search, remember } = discoveryPair(t, 24, { platforms: ['linux', 'win32'] });
  const local = remember(first, 'Aspen 杨 local');
  const own = first.archive.append(randomUUID(), 'Aspen 杨 target observation');
  const supporting = second.archive.append(randomUUID(), 'Windows observation');
  const captured = first.store.captureMemory(first.activity, own, 'Aspen 杨 shared', {
    type: 'fact', scope: { kind: 'personal', id: first.binding.ownerId, resolved: true }, appliesTo: ['platform:win32'] }).record;
  const verified = first.store.verifyMemory(first.activity, captured.recordId, captured, 'pass', [supporting]).record;
  first.store.activateMemory(first.activity, verified.recordId, verified);
  first.store.drainSearchProjection(first.activity);
  assert.deepEqual(search({ query: 'Aspen' }).results.filter(hit => hit.unitId === captured.recordId).map(hit => hit.targetProjectId), [b]);
  remember(second, 'Pending project update');
  for (const query of [{ query: 'Aspen' }, { query: '杨', mode: 'single-han' as const }]) {
    const page = search(query);
    assert.deepEqual(page.results.map(hit => [hit.unitId, hit.targetProjectId]), [[local, a]]);
    assert.deepEqual(page.coverage.unavailableReasons, { [b]: 'index-lag' });
  }
});

test('partial discovery excludes the unavailable source and target of shared facts; shared lag fails closed', t => {
  const { a, b, projects, first, second, remember, search } = discoveryPair(t);
  function personal(probe: typeof first, text: string) {
    const source = probe.archive.append(randomUUID(), text, 'user');
    const saved = probe.store.captureMemory(probe.activity, source, text, {
      type: 'fact', scope: { kind: 'personal', id: probe.binding.ownerId, resolved: true }, appliesTo: [] }).record;
    const verified = probe.store.verifyMemory(probe.activity, saved.recordId, saved, 'pass', [source]).record;
    return probe.store.activateMemory(probe.activity, verified.recordId, verified).record.recordId;
  }
  const sharedA = personal(first, 'Elm from A');
  personal(second, 'Elm from B');
  second.store.drainSearchProjection(second.activity);
  remember(second, 'Oak project change');
  const partial = search({ query: 'Elm' });
  assert.deepEqual(partial.results.map(hit => [hit.unitId, hit.projectId, hit.targetProjectId]), [[sharedA, a, a]]);
  assert.deepEqual(partial.coverage.unavailableReasons, { [b]: 'index-lag' });
  personal(second, 'Another pending shared change');
  const blocked = search({ query: 'Elm' });
  assert.equal(blocked.status, 'dirty');
  assert.deepEqual(blocked.coverage.unavailableProjects, projects);
  assert.deepEqual(blocked.results, []);
});

test('partial discovery needs all supporting evidence of a returned fact in the readable subset', t => {
  const { projects, first, second, remember, search } = discoveryPair(t);
  const source = first.archive.append(randomUUID(), 'Alder 椴 detail from A');
  const supporting = second.archive.append(randomUUID(), 'Supporting detail from B');
  const saved = first.store.captureMemory(first.activity, source, 'Alder 椴 joint observation', {
    type: 'fact', scope: { kind: 'personal', id: first.binding.ownerId, resolved: true }, appliesTo: [] }).record;
  const verified = first.store.verifyMemory(first.activity, saved.recordId, saved, 'pass', [source, supporting]).record;
  first.store.activateMemory(first.activity, verified.recordId, verified);
  first.store.drainSearchProjection(first.activity);
  assert.ok(search({ query: 'Alder' }).results.some(hit => hit.unitId === saved.recordId));
  remember(second, 'Pending local change');
  for (const query of [{ query: 'Alder' }, { query: '椴', mode: 'single-han' as const }]) {
    const page = search(query);
    assert.equal(page.status, 'unavailable');
    assert.equal(page.coverage.reason, 'canonical-evidence-gap');
    assert.deepEqual(page.coverage.inspectedProjects, []);
    assert.deepEqual(page.coverage.unavailableProjects, projects);
    assert.deepEqual(page.results, []);
  }
});

test('ungranted verification and missing same-project corroboration cannot support a partial result', t => {
  const { a, b, sandbox, first, second, projects, remember, search } = discoveryPair(t);
  const peer = (projectId: string) => {
    const binding = { ...first.binding, projectId, sessionId: randomUUID() };
    createSandboxSession(sandbox, binding);
    return openProbe(sandbox, undefined, undefined, binding);
  };
  const c = peer(randomUUID()), sibling = peer(sandbox.fixture.projectId);
  try {
    const own = first.archive.append(randomUUID(), 'Maple 枫 local'), other = c.archive.append(randomUUID(), 'Independent detail in C');
    const captured = first.store.captureMemory(first.activity, own, 'Maple 枫 fact', {
      type: 'fact', scope: { kind: 'personal', id: first.binding.ownerId, resolved: true }, appliesTo: [] }).record;
    const verified = first.store.verifyMemory(first.activity, captured.recordId, captured, 'pass', [other]).record;
    first.store.activateMemory(first.activity, verified.recordId, verified);
    const record = remember(first, 'Willow 柳 decision');
    assert.equal(remember(sibling, 'Willow 柳 decision'), record);
    first.store.drainSearchProjection(first.activity);
    remember(second, 'Unrelated B update');
    const archive = sibling.store.sessionSource(sibling.binding).path;
    renameSync(archive, archive + '.away');
    try {
      for (const request of [{ query: 'Maple' }, { query: '枫', mode: 'single-han' as const }]) {
        const page = search(request);
        assert.deepEqual(page.results, []);
        assert.equal(page.coverage.reason, 'canonical-evidence-gap');
        assert.deepEqual(page.coverage.unavailableProjects, projects);
      }
      for (const request of [{ query: 'Willow' }, { query: '柳', mode: 'single-han' as const }]) {
        const page = search(request);
        assert.deepEqual(page.results, []);
        assert.deepEqual(page.coverage.inspectedProjects, []);
        assert.deepEqual(page.coverage.unavailableReasons, { [a]: 'canonical-evidence-gap', [b]: 'index-lag' });
      }
    } finally { renameSync(archive + '.away', archive); }
    assert.deepEqual(search({ query: 'Willow' }).results.map(hit => hit.unitId), [record]);
  } finally { sibling.close(); c.close(); }
});

test('discovery checks a report citing an uncovered project only for actual lexical matches', t => {
  const { a, b, first, second, remember, search, grantId } = discoveryPair(t);
  const ref = second.archive.append(randomUUID(), 'Birch');
  const unit = second.store.publishSourceUnit(second.activity, approvedSourceUnit(second,
    { ref, projectId: b, kind: 'source', offset: 0, length: 5 }));
  second.store.drainSourceProjection(second.activity);
  const report = new AnalysisArtifacts(first.store, first.activity, first.archive).saveReport({
    eventId: randomUUID(), title: 'Tree list', facts: 'Birch', inferences: 'None', recommendations: 'None', unresolved: 'None',
    evidence: [{ request: { unitId: unit.unitId, offset: 0, limit: 5, grantId, queryId: randomUUID() }, hash: unit.contentHash }] });
  const independent = remember(first, 'RFC 42 route');
  const saved = first.store.captureMemory(first.activity, report.ref, 'RFC 43 route', {
    type: 'fact', scope: { kind: 'project', id: a, resolved: true }, appliesTo: [] }).record;
  const verified = first.store.verifyMemory(first.activity, saved.recordId, saved, 'pass', [report.ref]).record;
  first.store.activateMemory(first.activity, saved.recordId, verified);
  first.store.drainSearchProjection(first.activity);
  assert.deepEqual(search({ query: 'RFC 43 route' }).results.map(hit => hit.unitId), [saved.recordId]);
  remember(second, 'Local pending change');
  const dependent = search({ query: 'RFC 43 route' });
  assert.equal(dependent.coverage.reason, 'canonical-evidence-gap');
  assert.deepEqual(dependent.results, []);
  for (const [query, expected] of [['RFC 42 route', [independent]], ['RFC 99 route', []]] as const) {
    const page = search({ query });
    assert.equal(page.status, 'ready', query);
    assert.deepEqual(page.results.map(hit => hit.unitId), expected);
    assert.deepEqual(page.coverage.inspectedProjects, [a]);
    assert.deepEqual(page.coverage.unavailableReasons, { [b]: 'index-lag' });
  }
});

test('granted FTS discards a numeric near-match before replaying its project binding', t => {
  const { a, b, sandbox, first, second, remember, search } = discoveryPair(t);
  const binding = { ...first.binding, projectId: null, sessionId: randomUUID() };
  createSandboxSession(sandbox, binding);
  let writer = openProbe(sandbox, undefined, undefined, binding, undefined, true);
  try {
    const archived = writer.store.sessionSource(binding).path;
    const id = remember(writer, 'RFC 43 route');
    writer.store.confirmSessionProject(writer.activity, writer.archive.append(randomUUID(), '/bind ' + JSON.stringify({ projectId: a, root: null })), a, null);
    writer.close(); writer = openProbe(sandbox, undefined, undefined, binding, undefined, true);
    assert.equal(writer.store.resumeProjectCaptures(writer.activity, 'durable').jobs[0]?.record?.recordId, id);
    const independent = remember(first, 'RFC 42 route');
    first.store.drainSearchProjection(first.activity);
    assert.deepEqual(search({ query: 'RFC 43 route' }).results.map(hit => hit.unitId), [id]);
    remember(second, 'Pending B');
    renameSync(archived, archived + '.away');
    try {
      assert.equal(search({ query: 'RFC 43 route' }).coverage.reason, 'canonical-evidence-gap');
      for (const [query, expected] of [['RFC 42 route', [independent]], ['RFC 99 route', []]] as const) {
        const page = search({ query });
        assert.equal(page.status, 'ready', query);
        assert.deepEqual(page.results.map(hit => hit.unitId), expected);
        assert.deepEqual(page.coverage.unavailableReasons, { [b]: 'index-lag' });
      }
    } finally { renameSync(archived + '.away', archived); }
  } finally { writer.close(); }
});

test('a new task can use the recorded approved section but not the previous task’s full report', t => {
  const { a, b, projects, first, second, sandbox, remember } = discoveryPair(t);
  const section = 'Linden 椴';
  const report = new AnalysisArtifacts(first.store, first.activity, first.archive).saveReport({ eventId: randomUUID(),
    title: 'Tree survey', facts: `Fir\n${section}`, inferences: 'None', recommendations: 'None', unresolved: 'None', evidence: [] });
  const unit = first.store.publishSourceUnit(first.activity, approvedSourceUnit(first, { ref: report.ref, projectId: a,
    kind: 'report-section', offset: report.bodyOffset + Array.from(report.body.slice(0, report.body.indexOf(section))).length, length: Array.from(section).length }));
  first.store.drainSourceProjection(first.activity);
  const raw = first.archive.append(randomUUID(), `记住：${section}`);
  const job = first.store.queueOwnerCapture(first.activity, raw);
  const propose = first.store.claimCaptureJob(first.activity, job.jobId, evolutionBudget, 30000)!;
  first.store.captureProposedMemory(propose, { type: 'decision', content: section });
  const verify = first.store.claimCaptureJob(first.activity, job.jobId, evolutionBudget, 30000)!;
  assert.ok(first.store.searchCaptureSources(verify, 'Linden').results.some(hit => hit.unitId === unit.unitId));
  first.store.expandCaptureSource(verify, { ref: raw, offset: 0, limit: 4096 });
  assert.equal(first.store.expandCaptureSource(verify, { ref: report.ref, offset: unit.offset, limit: 4096 }).text, section);
  const qualified = first.store.completeCaptureVerification(verify, { result: 'pass', evidence: [raw, report.ref] }).record!;
  const promoted = first.store.promoteMemory(first.activity, qualified.recordId, qualified);
  assert.equal(promoted.status, 'activated');

  // Same report ref; this verification used it as a full document, not as the published unit.
  const saved = first.store.captureMemory(first.activity, first.archive.append(randomUUID(), 'Fir input'), 'Fir 杉 from the report', {
    type: 'fact', scope: { kind: 'project', id: a, resolved: true }, appliesTo: [] }).record;
  const verified = first.store.verifyMemory(first.activity, saved.recordId, saved, 'pass', [report.ref]).record;
  first.store.activateMemory(first.activity, saved.recordId, verified);
  first.store.drainSearchProjection(first.activity);
  const previous = first.store.readIntent(first.activity)!;
  first.store.transitionIntent(first.activity, previous.eventId, first.archive.append(randomUUID(), 'Done'), { status: 'completed', step: 'done' });
  remember(second, 'B pending');
  const binding = { ...first.binding, sessionId: randomUUID() };
  createSandboxSession(sandbox, binding);
  const reader = openProbe(sandbox, undefined, undefined, binding);
  try {
    const goal = 'Inspect the two projects';
    reader.store.transitionIntent(reader.activity, null, reader.archive.append(randomUUID(), goal), { status: 'active', step: 'analysis' }, goal);
    const { grantId } = reader.store.authorizeMemoryDiscovery(reader.activity, approveDiscovery(reader, projects, 8), projects, 8);
    for (const query of [{ query: 'Fir' }, { query: '杉', mode: 'single-han' as const }]) {
      const page = reader.store.searchMemories(reader.activity, { ...query, grantId });
      assert.equal(page.coverage.reason, 'canonical-evidence-gap');
      assert.deepEqual(page.results, []);
    }
    for (const query of [{ query: 'Linden' }, { query: '椴', mode: 'single-han' as const }]) {
      const page = reader.store.searchMemories(reader.activity, { ...query, grantId });
      assert.deepEqual(page.results.map(hit => hit.unitId), [qualified.recordId]);
      assert.deepEqual(page.coverage.unavailableReasons, { [b]: 'index-lag' });
      reader.store.assertRetrievedMemory(reader.activity, promoted.record, grantId, [a]);
    }
  } finally { reader.close(); }
});

for (const budget of ['results', 'bytes'] as const) test(`no tool cursor when recovered sources leave insufficient ${budget}`, t => {
  const maxBytes = budget === 'bytes' ? 13600 : 131072;
  const { sandbox, a, b, first, second, remember, grantId } = discoveryPair(t, budget === 'results' ? 3 : 12, { maxBytes });
  for (const text of ['河岸标识为榆', `备用榆 ${'x'.repeat(2000)}`, `后备榆 ${'y'.repeat(2000)}`]) remember(first, text);
  first.store.drainSearchProjection(first.activity);
  remember(second, 'Unrelated pending change');
  const run = new AgentRun(first.store, first.activity, { binding: first.binding, source: first.archive, discoveryGrantId: grantId },
    { provider: 'fixture', model: 'budget', route: 'fixture', authNamespace: 'synthetic' }, AGENT_BUDGET);
  try {
    run.receive(randomUUID(), 'Check the earlier label');
    const frozen = run.nextModel()!, attempt = run.startModel(frozen, frozen.payload);
    assert.ok(run.maySend(attempt.attemptId, frozen.payload));
    run.finishModel(attempt.attemptId, { text: '', stop: 'tools', calls: [{ id: 'find', name: 'memory.search',
      arguments: { query: '榆', mode: 'single-han' } }] });
    run.startTool('find');
    const result = run.coreToolResult('find')!;
    assert.equal(result.outcome, 'success', result.modelResult);
    const page = JSON.parse(result.modelResult);
    assert.equal(page.results.length, 2);
    assert.deepEqual(page.coverage.inspectedProjects, [a]);
    assert.deepEqual(page.coverage.unavailableReasons, { [b]: 'index-lag' });
    if (budget === 'bytes') {
      const db = new DatabaseSync(`${sandbox.root}/probe.sqlite`, { readOnly: true });
      try {
        const remaining = maxBytes - Number(db.prepare('SELECT used_bytes FROM memory_discovery_grants WHERE grant_id=?').get(grantId)!.used_bytes);
        // The third hit has the same serialized size as the second (same-length labels and padding).
        const sizes = page.results.map((hit: unknown) => Buffer.byteLength(JSON.stringify(hit)));
        assert.ok(maxBytes - sizes[0] - sizes[1] >= sizes[1] && remaining > 0 && remaining < sizes[1], JSON.stringify({ sizes, remaining }));
      } finally { db.close(); }
    }
    assert.equal(page.coverage.reason, 'task-budget-exhausted');
    assert.equal(page.nextCursor, null);
    run.finishTool('find', result.modelResult, result.outcome);
    assert.equal(JSON.parse(run.nextModel()!.payload).p2.at(-1).results[0].modelResult, result.modelResult);
  } finally { run.cancel(); }
});

test('forgotten projections isolate B only with a proven project identity', t => {
  const { a, b, projects, sandbox, first, second, remember, search } = discoveryPair(t);
  const local = remember(first, 'Olive 榄 first');
  remember(second, 'Olive 榄 second');
  const forgotten = remember(second, 'Previous B decision');
  for (const probe of [first, second]) probe.store.drainSearchProjection(probe.activity);
  second.store.forgetMemory(second.activity, forgotten, second.store.readMemory(second.activity, forgotten));
  for (const request of [{ query: 'Olive' }, { query: '榄', mode: 'single-han' as const }]) {
    const page = search(request);
    assert.deepEqual(page.coverage.inspectedProjects, [a]);
    assert.deepEqual(page.coverage.unavailableReasons, { [b]: 'index-lag' });
    assert.deepEqual(page.results.map(hit => hit.unitId), [local]);
  }
  const source = second.archive.append(randomUUID(), 'Shared source');
  const saved = second.store.captureMemory(second.activity, source, 'Shared former decision', {
    type: 'fact', scope: { kind: 'personal', id: second.binding.ownerId, resolved: true }, appliesTo: [] }).record;
  const verified = second.store.verifyMemory(second.activity, saved.recordId, saved, 'pass', [source]).record;
  const shared = second.store.activateMemory(second.activity, saved.recordId, verified).record;
  second.store.drainSearchProjection(second.activity);
  second.store.forgetMemory(second.activity, shared.recordId, shared);
  const db = new DatabaseSync(`${sandbox.root}/probe.sqlite`);
  try { db.prepare('UPDATE search_documents SET owner_id=? WHERE record_id=?').run(randomUUID(), shared.recordId); }
  finally { db.close(); }
  for (const request of [{ query: 'Olive' }, { query: '榄', mode: 'single-han' as const }]) {
    const page = search(request);
    assert.equal(page.status, 'dirty');
    assert.deepEqual(page.coverage.inspectedProjects, []);
    assert.deepEqual(page.coverage.unavailableProjects, projects);
    assert.deepEqual(page.results, []);
    assert.equal(page.nextCursor, null);
  }
  second.store.drainSearchProjection(second.activity);
  assert.deepEqual(search({ query: 'Olive' }).coverage.inspectedProjects, projects);
});

test('a shared index gap or an orphan projection blocks the whole discovery page despite local lag', t => {
  const { sandbox, projects, first, second, remember, search } = discoveryPair(t);
  const local = remember(first, 'Birch 榆 local');
  const source = second.archive.append(randomUUID(), 'Shared record');
  const saved = second.store.captureMemory(second.activity, source, 'Hazel 榛 shared', {
    type: 'fact', scope: { kind: 'personal', id: second.binding.ownerId, resolved: true }, appliesTo: [] }).record;
  const verified = second.store.verifyMemory(second.activity, saved.recordId, saved, 'pass', [source]).record;
  const shared = second.store.activateMemory(second.activity, saved.recordId, verified).record;
  const remote = remember(second, 'Birch 榆 remote');
  for (const probe of [first, second]) probe.store.drainSearchProjection(probe.activity);
  const db = new DatabaseSync(`${sandbox.root}/probe.sqlite`);
  try {
    const row = db.prepare('SELECT rowid,content FROM search_documents WHERE record_id=?').get(remote)!;
    const blocked = (reason: string) => {
      for (const request of [{ query: 'Birch' }, { query: '榆', mode: 'single-han' as const }]) {
        const page = search(request);
        assert.equal(page.status, 'dirty');
        assert.deepEqual(page.results, []);
        assert.deepEqual(page.coverage.inspectedProjects, []);
        assert.deepEqual(page.coverage.unavailableProjects, projects);
        assert.equal(page.coverage.reason, reason);
        assert.equal(page.nextCursor, null);
      }
    };
    db.prepare("INSERT INTO search_fts(search_fts,rowid,content) VALUES ('delete',?,?)").run(row.rowid!, row.content!);
    blocked('fts-integrity-gap');
    db.prepare('INSERT INTO search_fts(rowid,content) VALUES (?,?)').run(row.rowid!, row.content!);
    const content = db.prepare('SELECT content FROM search_documents WHERE record_id=?').get(shared.recordId)!.content!;
    const setSharedText = (value: string) => {
      db.prepare('UPDATE search_documents SET content=? WHERE record_id=?').run(value, shared.recordId);
      db.exec("INSERT INTO search_fts(search_fts) VALUES ('rebuild')");
    };
    setSharedText('irrelevant');
    blocked('index-lag');
    remember(second, 'Birch pending');
    blocked('index-lag');
    assert.equal(search({ query: 'Hazel' }).status, 'dirty');
    setSharedText(String(content));
    const revision = first.store.readMemory(first.activity, local).revisionId;
    db.prepare('UPDATE search_documents SET revision_id=? WHERE record_id=?').run(revision, remote);
    blocked('index-lag');
    db.prepare('UPDATE search_documents SET record_id=?,unit_id=? WHERE record_id=?').run(randomUUID(), randomUUID(), remote);
    blocked('index-lag');
  } finally { db.close(); }
});

test('cross-project discovery charges empty queries to a durable per-grant query limit', () => {
  const sandbox = createSandbox();
  let probe = openProbe(sandbox);
  try {
    const text = 'Approve bounded analysis';
    const input = probe.archive.append(randomUUID(), text);
    probe.store.transitionIntent(probe.activity, null, input, { status: 'active', step: 'analysis' }, text);
    const approval = approveDiscovery(probe, [sandbox.fixture.projectId], 1);
    const { grantId } = probe.store.authorizeMemoryDiscovery(probe.activity, approval, [sandbox.fixture.projectId], 1);
    for (let index = 0; index < 8; index++) {
      if (index === 4) { probe.close(); probe = openProbe(sandbox); }
      const page = probe.store.searchMemories(probe.activity, { query: `absent${index}word`, grantId });
      assert.equal(page.status, 'ready', String(index));
      assert.deepEqual(page.results, []);
    }
    const exhausted = probe.store.searchMemories(probe.activity, { query: 'absent', grantId });
    assert.equal(exhausted.status, 'unavailable');
    assert.equal(exhausted.coverage.reason, 'task-query-budget-exhausted');
    assert.deepEqual(exhausted.coverage.unavailableProjects, [sandbox.fixture.projectId]);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('one owner decision cannot mint fresh budget or revive discovery after task completion', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const source = probe.archive.append(randomUUID(), 'Atlas evidence');
    const captured = probe.store.captureMemory(probe.activity, source, 'Atlas route', {
      type: 'fact', scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true }, appliesTo: [],
    }).record;
    const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
    probe.store.activateMemory(probe.activity, verified.recordId, verified);
    probe.store.drainSearchProjection(probe.activity);
    const text = 'Authorize one Atlas result';
    const input = probe.archive.append(randomUUID(), text);
    probe.store.transitionIntent(probe.activity, null, input, { status: 'active', step: 'analysis' }, text);
    const approval = approveDiscovery(probe, [sandbox.fixture.projectId], 1);
    const grant = probe.store.authorizeMemoryDiscovery(probe.activity, approval, [sandbox.fixture.projectId], 1);
    assert.equal(probe.store.searchMemories(probe.activity, { query: 'Atlas', grantId: grant.grantId }).results.length, 1);
    assert.deepEqual(probe.store.authorizeMemoryDiscovery(probe.activity, approval, [sandbox.fixture.projectId], 1), grant);
    assert.equal(probe.store.searchMemories(probe.activity, { query: 'Atlas', grantId: grant.grantId }).coverage.reason, 'task-budget-exhausted');
    const secondApproval = approveDiscovery(probe, [sandbox.fixture.projectId], 1);
    assert.throws(() => probe.store.authorizeMemoryDiscovery(probe.activity, secondApproval, [sandbox.fixture.projectId], 1), /discovery-already-authorized/);
    const done = probe.archive.append(randomUUID(), 'Finish task');
    const active = probe.store.readIntent(probe.activity)!;
    const completed = probe.store.transitionIntent(probe.activity, active.eventId, done, { status: 'completed', step: 'done' });
    const restart = probe.archive.append(randomUUID(), 'Reactivate same intent');
    probe.store.transitionIntent(probe.activity, completed.eventId, restart, { status: 'active', step: 'resumed' });
    assert.throws(() => probe.store.authorizeMemoryDiscovery(probe.activity, approval, [sandbox.fixture.projectId], 1), /discovery-consent-required/);
    assert.throws(() => probe.store.authorizeMemoryDiscovery(probe.activity, secondApproval, [sandbox.fixture.projectId], 1), /discovery-consent-required/);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('an owner can revoke a grant while the intent is paused', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const text = 'Authorize bounded analysis';
    const input = probe.archive.append(randomUUID(), text);
    probe.store.transitionIntent(probe.activity, null, input, { status: 'active', step: 'analysis' }, text);
    const approval = approveDiscovery(probe, [sandbox.fixture.projectId], 1);
    const { grantId } = probe.store.authorizeMemoryDiscovery(probe.activity, approval, [sandbox.fixture.projectId], 1);
    const pauseInput = probe.archive.append(randomUUID(), 'Pause task');
    const current = probe.store.readIntent(probe.activity)!;
    const paused = probe.store.transitionIntent(probe.activity, current.eventId, pauseInput, { status: 'paused', step: 'waiting' });
    probe.store.revokeMemoryDiscovery(probe.activity, grantId);
    const resumeInput = probe.archive.append(randomUUID(), 'Resume task');
    probe.store.transitionIntent(probe.activity, paused.eventId, resumeInput, { status: 'active', step: 'analysis' });
    assert.throws(() => probe.store.searchMemories(probe.activity, { query: 'Atlas', grantId }), /discovery-not-authorized/);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('a cross-project grant cannot reveal a shared-scope record sourced from an ungranted project', () => {
  const sandbox = createSandbox();
  const other = { ...bindingOf(sandbox), projectId: randomUUID(), sessionId: randomUUID() };
  createSandboxSession(sandbox, other);
  const first = openProbe(sandbox);
  const second = openProbe(sandbox, undefined, undefined, other);
  try {
    const source = second.archive.append(randomUUID(), 'private source evidence');
    const captured = second.store.captureMemory(second.activity, source, 'Atlas global note', {
      type: 'fact', scope: { kind: 'personal', id: other.ownerId, resolved: true }, appliesTo: [],
    }).record;
    const verified = second.store.verifyMemory(second.activity, captured.recordId, captured, 'pass', [source]).record;
    second.store.activateMemory(second.activity, verified.recordId, verified);
    second.store.drainSearchProjection(second.activity);
    const text = 'Analyze only this registered project';
    const input = first.archive.append(randomUUID(), text);
    first.store.transitionIntent(first.activity, null, input, { status: 'active', step: 'analysis' }, text);
    const consent = approveDiscovery(first, [sandbox.fixture.projectId], 2);
    const { grantId } = first.store.authorizeMemoryDiscovery(first.activity, consent, [sandbox.fixture.projectId], 2);
    const page = first.store.searchMemories(first.activity, { query: 'Atlas', grantId });
    assert.equal(page.status, 'ready');
    assert.deepEqual(page.results, []);
    assert.equal(JSON.stringify(page).includes(other.projectId), false);
    assert.equal(JSON.stringify(page).includes('global note'), false);
  } finally { second.close(); first.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('malformed applies-to conditions fail at capture instead of granting normal applicability', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const source = probe.archive.append(randomUUID(), 'restriction evidence');
    for (const condition of ['agent:cli:restricted', 'unknown:cli', 'platform:', 'agent:cli restricted']) {
      assert.throws(() => probe.store.captureMemory(probe.activity, source, 'Restricted route', {
        type: 'fact', scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true }, appliesTo: [condition],
      }), /invalid-memory-scope/, condition);
    }
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('X03/X04: cross-project applies-to uses the target environment, not the querying host', () => {
  const sandbox = createSandbox();
  const other = { ...bindingOf(sandbox), projectId: randomUUID(), sessionId: randomUUID() };
  createSandboxSession(sandbox, other);
  const first = openProbe(sandbox);
  const second = openProbe(sandbox, undefined, undefined, other);
  const unknownBinding = { ...bindingOf(sandbox), sessionId: randomUUID(), branchId: randomUUID() };
  const wrongBinding = { ...bindingOf(sandbox), sessionId: randomUUID(), branchId: randomUUID() };
  createSandboxSession(sandbox, unknownBinding);
  createSandboxSession(sandbox, wrongBinding);
  const unknownHost = openProbe(sandbox, undefined, undefined, unknownBinding);
  const wrongHost = openProbe(sandbox, undefined, undefined, wrongBinding);
  try {
    const platform = process.platform === 'linux' ? 'win32' : 'linux';
    const source = second.archive.append(randomUUID(), 'target environment evidence');
    const record = second.store.captureMemory(second.activity, source, 'Linux socket mode', {
      type: 'fact', scope: { kind: 'project', id: other.projectId, resolved: true }, appliesTo: [`platform:${platform}`],
    }).record;
    const verified = second.store.verifyMemory(second.activity, record.recordId, record, 'pass', [source]).record;
    second.store.activateMemory(second.activity, record.recordId, verified);
    second.store.drainSearchProjection(second.activity);
    const text = 'Explicitly read the registered target project';
    const input = first.archive.append(randomUUID(), text);
    first.store.transitionIntent(first.activity, null, input, { status: 'active', step: 'analysis' }, text);
    const knownTarget = { [other.projectId]: { platform, agent: 'cli' } };
    const knownConsent = approveDiscovery(first, [other.projectId], 8, knownTarget);
    const knownGrant = first.store.authorizeMemoryDiscovery(first.activity, knownConsent, [other.projectId], 8, knownTarget);
    assert.throws(() => first.store.authorizeMemoryDiscovery(first.activity, knownConsent, [other.projectId], 8,
      { [other.projectId]: { platform: process.platform } }), /discovery-consent-required/);
    const known = first.store.searchMemories(first.activity, { query: 'socket', grantId: knownGrant.grantId });
    assert.equal(known.status, 'ready');
    const knownHit = known.results[0];
    assert.equal(knownHit?.kind, 'memory');
    if (knownHit?.kind === 'memory') assert.equal(knownHit.applicability, 'applicable');
    const unknownText = 'Analyze with unknown target';
    const unknownInput = unknownHost.archive.append(randomUUID(), unknownText);
    unknownHost.store.transitionIntent(unknownHost.activity, null, unknownInput, { status: 'active', step: 'analysis' }, unknownText);
    const unknownApproval = approveDiscovery(unknownHost, [other.projectId], 8);
    const unknownGrant = unknownHost.store.authorizeMemoryDiscovery(unknownHost.activity, unknownApproval, [other.projectId], 8);
    const unknown = unknownHost.store.searchMemories(unknownHost.activity, { query: 'socket', grantId: unknownGrant.grantId });
    const unknownHit = unknown.results[0];
    assert.equal(unknownHit?.kind, 'memory');
    if (unknownHit?.kind === 'memory') {
      assert.equal(unknownHit.applicability, 'needs-verification');
      assert.equal(unknownHit.exposureMode, 'reference_only');
    }
    const wrongTarget = { [other.projectId]: { platform: process.platform } };
    const wrongText = 'Analyze wrong target';
    const wrongInput = wrongHost.archive.append(randomUUID(), wrongText);
    wrongHost.store.transitionIntent(wrongHost.activity, null, wrongInput, { status: 'active', step: 'analysis' }, wrongText);
    const wrongConsent = approveDiscovery(wrongHost, [other.projectId], 8, wrongTarget);
    const wrongGrant = wrongHost.store.authorizeMemoryDiscovery(wrongHost.activity, wrongConsent, [other.projectId], 8, wrongTarget);
    assert.equal(wrongHost.store.searchMemories(wrongHost.activity, { query: 'socket', grantId: wrongGrant.grantId }).results.length, 0);
    assert.throws(() => unknownHost.store.searchMemories(unknownHost.activity, {
      query: 'socket', grantId: unknownGrant.grantId, target: { platform },
    }), /invalid-search-target/);
  } finally { wrongHost.close(); unknownHost.close(); second.close(); first.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('expired memory is only an annotated status, never an injected fact', t => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const source = probe.archive.append(randomUUID(), 'expiry evidence');
    const validUntil = new Date(Date.now() + 60_000).toISOString();
    const captured = probe.store.captureMemory(probe.activity, source, 'Atlas lease expires', {
      type: 'fact', scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true }, appliesTo: [], validUntil,
    }).record;
    const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
    probe.store.activateMemory(probe.activity, verified.recordId, verified);
    probe.store.drainSearchProjection(probe.activity);
    t.mock.method(Date, 'now', () => Date.parse(validUntil) + 1);
    const page = probe.store.searchMemories(probe.activity, { query: 'lease' });
    assert.equal(page.status, 'ready');
    assert.equal(page.results[0]?.kind, 'status');
    assert.equal(page.results[0]?.reason, 'expired');
    assert.deepEqual(probe.store.listEligibleMemories(probe.activity), []);
    assert.equal('record' in page.results[0]!, false);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('cross-project conflict statuses retain both source project labels', () => {
  const sandbox = createSandbox();
  const other = { ...bindingOf(sandbox), projectId: randomUUID(), sessionId: randomUUID() };
  createSandboxSession(sandbox, other);
  const first = openProbe(sandbox);
  const second = openProbe(sandbox, undefined, undefined, other);
  try {
    for (const [probe, projectId] of [[first, sandbox.fixture.projectId], [second, other.projectId]] as const) {
      const records = ['enabled', 'disabled'].map(value => {
        const source = probe.archive.append(randomUUID(), `Evidence: Atlas ${value} ${projectId}`);
        const captured = probe.store.captureMemory(probe.activity, source, `Atlas ${value}`, {
          type: 'fact', scope: { kind: 'personal', id: other.ownerId, resolved: true }, appliesTo: [],
        }).record;
        const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
        return probe.store.activateMemory(probe.activity, verified.recordId, verified).record;
      });
      probe.store.conflictMemory(probe.activity, records[0]!.recordId, records[0]!, records[1]!.recordId, records[1]!);
      probe.store.drainSearchProjection(probe.activity);
    }
    const text = 'Approve cross-project conflict inspection';
    const input = first.archive.append(randomUUID(), text);
    first.store.transitionIntent(first.activity, null, input, { status: 'active', step: 'analysis' }, text);
    const consent = approveDiscovery(first, [sandbox.fixture.projectId, other.projectId], 4);
    const { grantId } = first.store.authorizeMemoryDiscovery(first.activity, consent, [sandbox.fixture.projectId, other.projectId], 4);
    const page = first.store.searchMemories(first.activity, { query: 'Atlas', grantId });
    assert.equal(page.status, 'ready');
    assert.deepEqual(new Set(page.results.map(item => item.projectId)), new Set([sandbox.fixture.projectId, other.projectId]));
    assert.ok(page.results.every(item => item.kind === 'status' && item.reason === 'conflicted'));
    assert.equal(JSON.stringify(page.results).includes('Atlas enabled'), false);
  } finally { second.close(); first.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

test('X08: a conflicted claim emits one bounded status without either fact body', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const records = ['Atlas index enabled', 'Atlas index disabled'].map(content => {
      const source = probe.archive.append(randomUUID(), `Evidence: ${content}`);
      const captured = probe.store.captureMemory(probe.activity, source, content, {
        type: 'fact', scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true }, appliesTo: [],
      }).record;
      const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
      return probe.store.activateMemory(probe.activity, verified.recordId, verified).record;
    });
    probe.store.drainSearchProjection(probe.activity);
    const conflict = probe.store.conflictMemory(probe.activity, records[0]!.recordId, records[0]!, records[1]!.recordId, records[1]!);
    probe.store.drainSearchProjection(probe.activity);
    const page = probe.store.searchMemories(probe.activity, { query: 'Atlas' });
    assert.equal(page.status, 'ready');
    assert.equal(page.results.length, 1);
    assert.equal(page.results[0]?.kind, 'status');
    assert.equal(page.results[0]?.conflictSetId, conflict.conflictSetId);
    assert.equal(JSON.stringify(page.results[0]).includes('Atlas index'), false);
    assert.equal('record' in page.results[0]!, false);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});

for (const pending of [1, 33]) test(`memory.search reads through only one bounded local batch (${pending} activations)`, t => {
  const sandbox = createSandbox(), probe = openProbe(sandbox);
  const db = new DatabaseSync(`${sandbox.root}/probe.sqlite`, { readOnly: true });
  t.after(() => { db.close(); probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); });
  const { store, activity, binding, archive } = probe;
  for (let n = 0; n < pending; n++) {
    store.rememberMemory(activity, { input: archive.append(randomUUID(), `记住决定：Atlas marker ${n}`, 'user'), hostInfo: 'durable' });
  }
  assert.equal(store.searchMemories(activity, { query: 'Atlas' }).status, 'dirty');
  const run = new AgentRun(store, activity, { binding, source: archive },
    { provider: 'fixture', model: 'lookup', route: 'fixture', authNamespace: 'synthetic' }, AGENT_BUDGET);
  run.receive(randomUUID(), 'Check the earlier marker');
  const request = run.nextModel()!, attempt = run.startModel(request, request.payload);
  assert.ok(run.maySend(attempt.attemptId, request.payload));
  run.finishModel(attempt.attemptId, { text: '', stop: 'tools', calls: [{ id: 'lookup', name: 'memory.search',
    arguments: { query: 'Atlas' } }] });
  run.startTool('lookup');
  const result = run.coreToolResult('lookup')!;
  assert.equal(result.outcome, 'success', result.modelResult);
  const page = JSON.parse(result.modelResult);
  if (pending === 1) {
    assert.equal(page.status, 'ready');
    assert.equal(page.results.length, 1);
    assert.match(page.results[0].record.content, /Atlas marker 0/);
    assert.equal(store.drainSearchProjection(activity).length, 0);
  } else {
    assert.deepEqual([page.status, page.coverage.reason, page.results], ['dirty', 'index-lag', []]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM search_projection_jobs').get()!.n, 0);
  }
});

test('X06/X07: pending projection is not an authoritative empty answer, and rebuild restores results', () => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox);
  try {
    const source = probe.archive.append(randomUUID(), 'synthetic index evidence');
    const options = { type: 'fact' as const, scope: { kind: 'project' as const, id: sandbox.fixture.projectId, resolved: true }, appliesTo: [] };
    const captured = probe.store.captureMemory(probe.activity, source, 'Atlas index', options).record;
    const verified = probe.store.verifyMemory(probe.activity, captured.recordId, captured, 'pass', [source]).record;
    probe.store.activateMemory(probe.activity, verified.recordId, verified);
    const pending = probe.store.searchMemories(probe.activity, { query: 'Atlas' });
    assert.equal(pending.status, 'dirty');
    assert.deepEqual(pending.results, []);
    assert.deepEqual(pending.coverage.inspectedProjects, []);
    assert.deepEqual(pending.coverage.unavailableProjects, [sandbox.fixture.projectId]);
    probe.store.rebuildSearchProjection(probe.activity);
    const rebuilt = probe.store.searchMemories(probe.activity, { query: 'Atlas' });
    assert.equal(rebuilt.status, 'ready');
    assert.equal(rebuilt.results[0]?.unitId, captured.recordId);
  } finally { probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});
