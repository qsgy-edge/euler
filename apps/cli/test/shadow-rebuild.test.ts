import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { sha256 } from '@euler/core';
import { createShadowLayout, prepareShadow, reopenShadow } from '../src/shadow-stage.ts';
import { openProbe } from '../src/probe.ts';

import { createShadowSources,freezeShadowSources } from '../src/shadow-source.ts';
import { rebuildShadow } from '../src/shadow-rebuild.ts';

test('a fresh selected raw decision is independently verified, activated, indexed and reused on replay', async () => {
  const layout = createShadowLayout();
  try {
    createShadowSources(layout.source); const frozen = freezeShadowSources(layout.source);
    prepareShadow(layout,frozen.snapshotDigest,frozen.mappingPolicyDigest);
    const first = await rebuildShadow(layout,frozen), second = await rebuildShadow(layout,frozen);
    assert.deepEqual(first.jobs,second.jobs);
    const active = second.jobs.find(job => job.record?.lifecycle === 'active');
    assert.ok(active?.record && active.record.verification === 'verified' && active.record.content.includes('Juniper'));
    assert.ok(second.search.results.some(hit => hit.unitId === active.record!.recordId));
  } finally { rmSync(layout.root,{recursive:true,force:true}); }
});

test('17 matching raw sources do not turn a truncated verifier page into PASS', async () => {
  const layout = createShadowLayout();
  try {
    createShadowSources(layout.source,'truncated'); const frozen = freezeShadowSources(layout.source);
    assert.equal(frozen.entries.length,17);
    prepareShadow(layout,frozen.snapshotDigest,frozen.mappingPolicyDigest);
    const result = await rebuildShadow(layout,frozen);
    assert.deepEqual(result.searchPages.map(({rawEvents,returned,truncated})=>({rawEvents,returned,truncated})),[{rawEvents:17,returned:16,truncated:true}]);
    const probe = openProbe(reopenShadow(layout,frozen.snapshotDigest,frozen.mappingPolicyDigest),undefined,undefined,undefined,undefined,true);
    try {
      assert.deepEqual(probe.store.searchMemories(probe.activity,{query:'sample',byteBudget:8192}).results,[]);
      assert.ok(result.jobs.every(job=>job.record?.lifecycle !== 'active' && job.record?.verification !== 'verified'));
    } finally { probe.close(); }
    assert.equal(result.jobs[0]?.reason,'source-coverage-gap');
    assert.notEqual(result.jobs[0]?.record?.verification,'verified');
    assert.deepEqual(result.search.results,[]);
  } finally { rmSync(layout.root,{recursive:true,force:true}); }
});

test('one original maps to the same durable capture job after close; a different envelope cannot reuse it', () => {
  const layout = createShadowLayout(), snapshotDigest = sha256('snapshot'), mappingPolicyDigest = sha256('policy');
  try {
    const sandbox = prepareShadow(layout,snapshotDigest,mappingPolicyDigest);
    let probe = openProbe(sandbox,undefined,undefined,undefined,undefined,true);
    const envelope = { snapshotDigest,mappingPolicyDigest, originalSourceIdentity:'test:alternate-session:message', origin:'session',
      locator:'row:1', rawHash:sha256('row'), mappingReason:'manifest-owner', ownerId:probe.binding.ownerId,projectId:probe.binding.projectId!, eventId:randomUUID(), contentHash:sha256('Use Juniper.') };
    try {
      const ack = probe.archive.append(envelope.eventId,'Use Juniper.');
      const job = probe.store.queueRebuildCapture(probe.activity,envelope,ack);
      probe.close(); probe = openProbe(sandbox,undefined,undefined,undefined,undefined,true);
      assert.deepEqual(probe.store.queueRebuildCapture(probe.activity,envelope,ack), job);
      assert.throws(() => probe.store.queueRebuildCapture(probe.activity,{...envelope, rawHash:sha256('another row')},ack),/shadow-envelope-conflict/);
      assert.equal(probe.store.listCaptureJobs(probe.activity,16).length,1);
    } finally { probe.close(); }
  } finally { rmSync(layout.root,{recursive:true,force:true}); }
});
