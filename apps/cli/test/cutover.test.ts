import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import test from 'node:test';
import { boot, prepareCutover } from '../../../scripts/cutover.ts';

test('one synthetic owner survives restart even with stale MC startup settings', async t => {
  const site = await prepareCutover();
  t.after(() => rmSync(site.layout.root,{recursive:true,force:true}));
  assert.equal(boot(site,'inspect').owner,'mc');
  const committed = boot(site,'commit');
  assert.equal(committed.owner,'euler');
  assert.equal(committed.epoch,2);
  assert.equal(committed.lifecycle?.sessionId,site.binding.sessionId);
  assert.equal(boot(site,'inspect').owner,'euler');
  assert.throws(() => boot(site,'commit'), /already-committed/);
  assert.throws(() => boot(site,'cancel'), /already-committed/);
});

test('quiesce closes the old transport and excludes a second hook; cancellation drains before restart', async t => {
  const site = await prepareCutover();
  t.after(() => rmSync(site.layout.root,{recursive:true,force:true}));
  assert.equal(boot(site,'old-request').oldDispatches,1);
  assert.throws(() => boot(site,'commit', point => {
    if (point !== 'quiesce') return;
    assert.throws(() => boot(site,'old-request'),/busy/);
    throw Error('interrupted');
  }),/interrupted/);
  assert.throws(() => boot(site,'old-request'),/admission/);
  assert.equal(boot(site,'cancel').owner,'mc');
  assert.equal(boot(site,'old-request').oldDispatches,2);
  assert.equal(boot(site,'commit').lifecycle?.isolated,2);
  assert.throws(() => boot(site,'old-request'),/already-committed/);
});

test('Euler records real barriers, quarantines unknown delivery and repairs with a fresh epoch', async t => {
  const site = await prepareCutover();
  t.after(() => rmSync(site.layout.root,{recursive:true,force:true}));
  assert.throws(() => boot(site,'send'),/not-committed/);
  boot(site,'commit');
  assert.throws(() => boot(site,'send', p => { if (p === 'received') throw Error('lost'); }),/lost/);
  assert.throws(() => boot(site,'send'),/paused/);
  const observed = boot(site,'repair');
  assert.equal(observed.epoch,3);
  assert.deepEqual(observed.requests.map(r => r.outcome),['unknown-sent','received']);
  assert.equal(new Set(observed.requests.map(r => r.assembly_id)).size,2);
  assert.equal(boot(site,'send').requests.length,3);
});

test('changed gate, dual hooks, rollback, gap and damaged lifecycle never authorize dispatch', async t => {
  const site = await prepareCutover();
  t.after(() => rmSync(site.layout.root,{recursive:true,force:true}));
  const gate = join(site.layout.evidence,'gate.json'), bytes = readFileSync(gate);
  assert.throws(() => boot(site,'commit', p => {
    if (p === 'before') writeFileSync(gate,'{}');
  }),/synthetic-gate/);
  writeFileSync(gate,bytes);
  const path = join(site.layout.root,'cutover.sqlite'), before = readFileSync(path);
  boot(site,'commit');
  assert.throws(() => boot(site,'send',undefined,{configured:'mc',resident:['mc']}),/dual-hook/);
  const committed = readFileSync(path);
  writeFileSync(path,before);
  assert.throws(() => boot(site,'cancel'),/owner-unknown/);
  for (const sql of ["DROP TRIGGER no_delete; DELETE FROM lifecycle", "DROP TRIGGER no_update; UPDATE lifecycle SET body='{}'", "UPDATE owner SET epoch=1"]) {
    writeFileSync(path,committed);
    const db = new DatabaseSync(path);
    try { db.exec(sql); } finally { db.close(); }
    assert.throws(() => boot(site,'inspect'),/owner-unknown/);
  }
  writeFileSync(path,committed);
  const store = new DatabaseSync(join(site.layout.stage,'store.sqlite3'));
  store.function('euler_store_writer',() => 1);
  try { store.exec("INSERT INTO store_recovery_events VALUES('gap','{}','bad',NULL)"); } finally { store.close(); }
  assert.throws(() => boot(site,'send'),/recovery-gap/);
  assert.equal(readFileSync(join(site.layout.evidence,'receiver.jsonl'),'utf8'),'');
});

test('actual process death preserves the single commit boundary and receiver count', async () => {
  const { runMatrix } = await import('../../../scripts/evidence-cutover.ts');
  const rows = await runMatrix();
  assert.deepEqual(rows.map(r => r.point),['quiesce','exit','before','during','after','hook','assembly','started','received','finished']);
});
