import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { sha256 } from '@euler/core';
import { join } from 'node:path';
import test from 'node:test';
import { createSandbox } from '../src/sandbox.ts';
import { openProbe } from '../src/probe.ts';
import { runShadowPairs, verifyShadowPairs } from '../src/shadow-pair.ts';
import { createShadowLayout, prepareShadow } from '../src/shadow-stage.ts';
import { createShadowSources, freezeShadowSources } from '../src/shadow-source.ts';
import { rebuildShadow } from '../src/shadow-rebuild.ts';

const snapshot = 'a'.repeat(64);
test('shadow pairs refuse a reused evidence directory and never manufacture a missing verified decision', t => {
  const layout = createShadowLayout(), sandbox = prepareShadow(layout, snapshot, sha256('policy'));
  t.after(() => rmSync(layout.root, { recursive: true, force: true }));
  const ordinary = createSandbox();
  t.after(() => rmSync(ordinary.root, { recursive: true, force: true }));
  assert.throws(() => runShadowPairs(ordinary, layout.evidence, snapshot), /shadow-preparation-required/);
  const dir = layout.evidence;
  assert.throws(() => runShadowPairs(sandbox, dir, snapshot), /shadow-decision-evidence-gap/);
  writeFileSync(join(dir, 'existing'), 'preserve');
  assert.throws(() => runShadowPairs(sandbox, dir, snapshot), /shadow-evidence-not-empty/);
});

test('a rebuilt preparation cannot be relabelled with a different source snapshot', async t => {
  const layout = createShadowLayout();
  t.after(() => rmSync(layout.root, { recursive: true, force: true }));
  createShadowSources(layout.source);
  const frozen = freezeShadowSources(layout.source);
  const sandbox = prepareShadow(layout, frozen.snapshotDigest, frozen.mappingPolicyDigest);
  await rebuildShadow(layout, frozen);
  assert.throws(() => runShadowPairs(sandbox, layout.evidence, snapshot), /shadow-rebuild-snapshot/);
  assert.equal(existsSync(join(layout.evidence, 'project')), false);
});

test('same-input synthetic pairs separate retrieval, freezing and receiving, including P0 and exact recovery', async t => {
  const layout = createShadowLayout();
  t.after(() => rmSync(layout.root, { recursive: true, force: true }));
  createShadowSources(layout.source);
  const frozen = freezeShadowSources(layout.source), snapshot = frozen.snapshotDigest;
  const sandbox = prepareShadow(layout, snapshot, frozen.mappingPolicyDigest), dir = layout.evidence;
  await rebuildShadow(layout, frozen);
  const result = runShadowPairs(sandbox, dir, snapshot);
  const pair = (name: string) => result.pairs.find(p => p.scenario === name)!;
  assert.deepEqual(new Set(result.pairs.map(p => p.classification)), new Set(['equivalent','improvement','expected difference','legacy defect','regression','inconclusive']));
  for (const p of result.pairs) {
    assert.notEqual(p.control.runId, p.treatment.runId);
    for (const arm of [p.control, p.treatment]) {
      assert.equal(sha256(readFileSync(join(dir, arm.raw.locator))), arm.raw.sha256);
      assert.notEqual(p.control.receiver.locator, p.treatment.receiver.locator);
    }
    if (p.classification === 'inconclusive') assert.notEqual(p.verdict, 'PASS');
  }
  assert.equal(pair('first').classification, 'expected difference');
  assert.equal(pair('tight').budget.contextLimit, 4096);
  assert.equal(pair('tight').treatment.receivedRequests, 0);
  assert.equal(pair('first').budget.contextLimit, 32000);
  assert.equal(pair('tight').treatment.assemblyStage, 'stopped-before-freeze');
  assert.equal(pair('first').treatment.status, 'not-invoked');
  assert.equal(pair('first').treatment.delivery, 'not-frozen');
  assert.equal(pair('first').treatment.firstAutomatic, false);
  assert.equal(pair('first').control.firstAutomatic, true);
  assert.equal(pair('legacy').control.firstAutomatic, true);
  assert.equal(pair('improve').control.firstAutomatic, false);
  assert.deepEqual(pair('first').treatment.selected[0]!.recordIds, []);
  assert.equal(pair('first').control.selected[0]!.legacyTextHash, sha256(pair('history').treatment.answer!));
  assert.ok(pair('expand').treatment.selected.some(s => s.recordIds.includes(pair('expand').treatment.goldRecordId)));
  assert.equal(pair('no-search-fault').verdict, 'FAIL');
  const brokenRule = pair('rule-drop-fault');
  assert.equal(brokenRule.treatment.correct, true);
  assert.deepEqual(brokenRule.treatment.hardGates, ['missing-project-rule']);
  assert.equal(brokenRule.verdict, 'FAIL');
  assert.equal(pair('empty').treatment.status, 'invoked-empty');
  assert.equal(pair('empty').treatment.delivery, 'actually-delivered');
  assert.equal(pair('cancel').treatment.status, 'returned-not-frozen');
  assert.equal(pair('freeze').treatment.status, 'frozen-not-proven-sent');
  assert.equal(pair('expand').treatment.status, 'actually-delivered');
  assert.equal(pair('expand').treatment.retrieval, 'returned');
  assert.equal(pair('legacy').specClassification, 'MC legacy defect');
  assert.equal(new Set(result.pairs.map(p => p.pairId)).size, result.pairs.length);
  assert.equal(pair('improve').treatment.candidateTokens, 'unsupported');
  assert.equal(pair('improve').treatment.candidateCost, 'unknown');
  assert.equal(pair('expand').treatment.sourceExpanded, true);
  assert.equal(pair('first').treatment.p0RuleReceived, true);
  const ambiguous = pair('ambiguous');
  assert.equal(ambiguous.classification, 'equivalent');
  assert.equal(ambiguous.treatment.retrieval, 'not-invoked');
  assert.doesNotMatch(ambiguous.treatment.answer!, /Juniper/);
  const liveWriter = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  try { assert.throws(() => verifyShadowPairs(sandbox, dir, result, snapshot), /shadow-preparation-busy/); }
  finally { liveWriter.close(); }
  const dbHash = sha256(readFileSync(join(sandbox.root, 'store.sqlite3')));
  verifyShadowPairs(sandbox, dir, JSON.parse(JSON.stringify(result)), snapshot);
  assert.equal(sha256(readFileSync(join(sandbox.root, 'store.sqlite3'))), dbHash);
  assert.equal(existsSync(join(sandbox.root, 'store.sqlite3-shm')), false);
  writeFileSync(join(sandbox.root, 'store.sqlite3-wal'), 'uncheckpointed test bytes');
  assert.throws(() => verifyShadowPairs(sandbox, dir, result, snapshot), /shadow-uncheckpointed/);
  rmSync(join(sandbox.root, 'store.sqlite3-wal'));
  const swapped = structuredClone(result);
  swapped.pairs[0]!.control = swapped.pairs[1]!.control;
  assert.throws(() => verifyShadowPairs(sandbox, dir, swapped, snapshot));
  assert.throws(() => verifyShadowPairs(sandbox, dir, { pairs: result.pairs.slice(1) }, snapshot));
  const arm = pair('expand').treatment;
  writeFileSync(join(dir, arm.receiver.locator), '');
  assert.throws(() => verifyShadowPairs(sandbox, dir, result, snapshot));
});
