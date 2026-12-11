import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { readFileSync,rmSync,writeFileSync } from 'node:fs';
import { runShadowEvidence,verifyShadowReport } from '../../../scripts/evidence-shadow.ts';
import { runShadowFaults, runShadowKillPoint, verifyFaultReceipts } from '../../../scripts/shadow-faults.ts';

test('SIGKILL after durable job enqueue but before report reuses the same job without duplicating canonical events', async () => {
  const item = await runShadowKillPoint('job');
  assert.equal(item.exit?.signal, 'SIGKILL');
  assert.equal(item.exit?.checkpoint, 'job');
  assert.equal(item.before?.report, null);
  assert.ok(item.before?.jobs.length);
  assert.ok(item.before.jobs.every(j => item.after?.jobs.some(row => row.job_id === j.job_id && row.source_event_id === j.source_event_id)));
  assert.equal(item.assertions.noDuplicateJobs, true);
  assert.equal(item.assertions.noDuplicateCanonicalEvents, true);
  assert.equal(item.pass, true, JSON.stringify(item));
});

test('shadow fault evidence inspects every killed store, completed rerun and fail-closed control', async t => {
  const product = await runShadowEvidence(false);
  t.after(()=>rmSync(product.root,{recursive:true,force:true}));
  const dir = join(product.root,'evidence'), layout = JSON.parse(readFileSync(join(dir,'layout.json'),'utf8'));
  const report = JSON.parse(readFileSync(product.report,'utf8'));
  for (const altered of [{...report,synthetic:false},{...report,realMCControlBaseline:true},{...report,pairs:report.pairs.slice(1)},
    {...report,receipt:{...report.receipt,digest:'0'.repeat(64)}}]) {
    writeFileSync(product.report,JSON.stringify(altered));
    assert.throws(()=>verifyShadowReport(layout),/shadow-/);
  }
  writeFileSync(product.report,JSON.stringify(report));
  for (const sidecar of ['initial-tables.json', 'canonical-before-replay.json']) {
    const path = join(dir, sidecar), saved = readFileSync(path);
    writeFileSync(path, Buffer.concat([saved, Buffer.from(' ')]));
    assert.throws(() => verifyShadowReport(layout), /shadow-sidecar-mismatch/);
    writeFileSync(path, saved);
  }
  const evidence:Awaited<ReturnType<typeof runShadowFaults>> = JSON.parse(readFileSync(join(dir,'faults.json'),'utf8'));
  const roundTrip = JSON.parse(JSON.stringify(evidence));
  assert.deepEqual(roundTrip.cases.map((item: { point: string }) => item.point), evidence.cases.map(item => item.point));
  verifyFaultReceipts(roundTrip);
  assert.throws(()=>verifyFaultReceipts({...roundTrip,cases:[]}),/shadow-fault-inventory/);
  const downgradedKill = structuredClone(roundTrip);
  downgradedKill.cases.find((item: { point: string }) => item.point === 'job')!.disposition = 'safe-stop';
  assert.throws(() => verifyFaultReceipts(downgradedKill), /shadow-recovery-incomplete/);
  const falsePassTruncated = structuredClone(roundTrip);
  falsePassTruncated.cases.find((item: { point: string }) => item.point === 'verifier-truncated')!.after.heads.push({ lifecycle: 'active', verification: 'verified' });
  assert.throws(() => verifyFaultReceipts(falsePassTruncated), /shadow-control-receipt/);
  const mutatedLiveAlias = structuredClone(roundTrip);
  mutatedLiveAlias.cases.find((item: { point: string }) => item.point === 'same-file-alias')!.details.afterHash = '0'.repeat(64);
  assert.throws(() => verifyFaultReceipts(mutatedLiveAlias), /shadow-control-receipt/);
  const lostSourceCorrupt = structuredClone(roundTrip);
  lostSourceCorrupt.cases.find((item: { point: string }) => item.point === 'corrupt-preparation')!.details.sourceIntact = false;
  assert.throws(() => verifyFaultReceipts(lostSourceCorrupt), /shadow-control-receipt/);
  for (const point of ['started', 'assembly'] as const) {
    const missingRetry = structuredClone(roundTrip);
    missingRetry.cases.find((item: { point: string }) => item.point === point)!.retriedAt = null;
    assert.throws(() => verifyFaultReceipts(missingRetry), /shadow-retry-timing/);
    const earlyRetry = structuredClone(roundTrip);
    const entry = earlyRetry.cases.find((item: { point: string }) => item.point === point)!;
    entry.retriedAt = Math.max(...entry.before.work.map((w: { lease_until: number }) => Number(w.lease_until))) - 1;
    assert.throws(() => verifyFaultReceipts(earlyRetry), /shadow-retry-timing/);
    const missingFirstReopen = structuredClone(roundTrip);
    missingFirstReopen.cases.find((item: { point: string }) => item.point === point)!.afterFirstReopen = null;
    assert.throws(() => verifyFaultReceipts(missingFirstReopen), /shadow-retry-timing/);
  }
  const expected = ['verifier-truncated','snapshot','source-ack','job','candidate','verification','activation','projection','assembly','started','report',
    'bad-snapshot','bad-scope','same-key-different-content','corrupt-preparation','same-file-alias','unauthorized-location','normal-rerun'];
  assert.deepEqual(evidence.cases.map(c => c.point).sort(), expected.sort());
  for (const item of evidence.cases) await t.test(item.point, () => {
    assert.equal(item.pass, true, JSON.stringify({ error: item.error, observed: item.before, assertions: item.assertions }));
    if ('rejection' in item) {
      if (item.point === 'normal-rerun') {
        assert.deepEqual(item.before?.canonical, item.after?.canonical);
        assert.deepEqual(item.before?.jobs, item.after?.jobs);
      } else assert.ok(item.rejection);
      if (item.point === 'corrupt-preparation') {
        assert.notEqual(item.details.newStore, item.details.previousStore);
        assert.equal(item.details.sourceIntact, true);
        assert.equal(item.details.protectedIntact, true);
      }
      return;
    }
    assert.equal(item.exit?.signal, 'SIGKILL');
    assert.equal(item.exit?.checkpoint, item.point);
    assert.equal(item.assertions.durableBoundary, true);
    if (item.point === 'assembly' || item.point === 'started') {
      assert.ok(item.retriedAt && item.before && item.before.work.every(w => item.retriedAt! >= Number(w.lease_until)));
    }
    if (item.point === 'started') {
      assert.equal(item.disposition, 'safe-stop');
      assert.ok(item.before && item.before.attempts.some(a => a.outcome === 'unknown-sent'));
      assert.deepEqual(item.before.attempts, item.after?.attempts);
      assert.equal(item.before.receiver, item.after?.receiver);
    } else if (item.disposition === 'safe-stop') {
      assert.equal(item.point, 'assembly');
      assert.equal(item.assertions.undispatchedAtDeadline, true);
    } else assert.equal(item.assertions.matchesUninterruptedRebuild, true);
  });
  assert.equal(evidence.pass, true);
});
