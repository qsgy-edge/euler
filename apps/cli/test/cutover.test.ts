import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { boot, prepareCutover } from '../../../scripts/cutover.ts';

async function prepareTestSite(t:TestContext) {
  const site = await prepareCutover();
  t.after(() => rmSync(site.layout.root,{recursive:true,force:true,maxRetries:5}));
  return site;
}

test('one synthetic owner survives restart even with stale MC startup settings', async t => {
  const site = await prepareTestSite(t);
  assert.equal(boot(site,'inspect',undefined,{configured:'euler',resident:[]}).owner,'mc');
  const committed = boot(site,'commit');
  assert.equal(committed.owner,'euler');
  assert.equal(committed.epoch,2);
  assert.equal(committed.lifecycle?.sessionId,site.binding.sessionId);
  assert.equal(boot(site,'inspect').owner,'euler');
  assert.throws(() => boot(site,'commit'), /already-committed/);
  assert.throws(() => boot(site,'cancel'), /already-committed/);
});

test('quiesce closes the old transport and excludes a second hook; cancellation drains before restart', async t => {
  const site = await prepareTestSite(t);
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
  const site = await prepareTestSite(t);
  assert.throws(() => boot(site,'send'),/not-committed/);
  boot(site,'commit');
  assert.throws(() => boot(site,'send', p => { if (p === 'received') throw Error('lost'); }),/lost/);
  assert.throws(() => boot(site,'send'),/paused/);
  const observed = boot(site,'repair');
  assert.equal(observed.epoch,3);
  assert.deepEqual(observed.requests.map(r => r.outcome),['unknown-sent','received']);
  assert.equal(new Set(observed.requests.map(r => r.assembly_id)).size,2);
  assert.equal(boot(site,'send').requests.length,3);
  const resident:string[] = [];
  assert.throws(() => boot(site,'send',p => {
    if (p === 'started') resident.push('mc');
  },{configured:'mc',resident}),/dual-hook/);
  assert.equal(readFileSync(join(site.layout.evidence,'receiver.jsonl'),'utf8').trim().split('\n').length,3);
});

test('changed gate, dual hooks, rollback, gap and damaged lifecycle never authorize dispatch', async t => {
  const site = await prepareTestSite(t);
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
  assert.deepEqual(rows.map(r => r.point),['quiesce','exit','before','during','after','hook','opened','assembly','started','received','finished']);
});

test('commit rechecks the exact isolated set inside CAS', async t => {
  const site = await prepareTestSite(t);
  boot(site,'old-request');
  assert.throws(() => boot(site,'commit',p => {
    if (p !== 'before') return;
    const db = new DatabaseSync(join(site.layout.root,'cutover.sqlite'));
    try { db.exec("UPDATE legacy SET status='unknown-sent'"); } finally { db.close(); }
  }),/legacy-in-flight/);
  assert.equal(boot(site,'cancel').owner,'mc');
});

test('rollback after SQLite COMMIT cannot restore legacy admission without its independent fence', async t => {
  const site = await prepareTestSite(t);
  const path = join(site.layout.root,'cutover.sqlite'), before = readFileSync(path);
  boot(site,'commit');
  assert.ok(readFileSync(join(site.layout.root,'fence.sqlite')).length);
  writeFileSync(path,before);
  assert.throws(() => boot(site,'cancel'),/owner-unknown/);
});

test('late model completion remains paused until explicit synthetic recovery', async t => {
  const site = await prepareTestSite(t);
  boot(site,'commit');
  const clock = t.mock.method(performance,'now');
  try {
    assert.throws(() => boot(site,'send',p => {
      if (p === 'received') clock.mock.mockImplementation(() => 1e12);
    }),/completion-gap/);
  } finally { clock.mock.restore(); }
  assert.equal(boot(site,'inspect').requests[0]?.outcome,'unknown-sent');
  assert.equal(boot(site,'repair').requests.at(-1)?.outcome,'received');
});

test('offline verifier rejects changed receiver bytes and relabelled crash evidence', async t => {
  const { runCase } = await import('../../../scripts/evidence-cutover.ts');
  const { verifyCase } = await import('../../../scripts/cutover-verifier.ts');
  const result = await runCase('received',true);
  t.after(() => rmSync(result.site.layout.root,{recursive:true,force:true,maxRetries:5}));
  assert.throws(() => verifyCase({...result,point:'started'}));
  writeFileSync(join(result.site.layout.evidence,'receiver.jsonl'),'');
  assert.throws(() => verifyCase(result));
});

test('replacing an admitted attempt at quiesce cannot change the isolated set across restarts', async t => {
  const site = await prepareTestSite(t);
  boot(site,'old-request');
  assert.throws(() => boot(site,'commit',point => {
    if (point !== 'quiesce') return;
    const db = new DatabaseSync(join(site.layout.root,'cutover.sqlite'));
    try { db.exec('UPDATE legacy SET attempt=2'); } finally { db.close(); }
  }),/legacy-set-gap/);
  assert.throws(() => boot(site,'cancel'),/legacy-set-gap/);
});

test('cancellation snapshot must preserve admitted identities even before inventory sealing', async t => {
  const { runCase } = await import('../../../scripts/evidence-cutover.ts');
  const { inventory, verifyCase } = await import('../../../scripts/cutover-verifier.ts');
  const result = await runCase('during',true);
  t.after(() => rmSync(result.site.layout.root,{recursive:true,force:true,maxRetries:5}));
  const db = new DatabaseSync(join(result.site.layout.evidence,'cancelled.sqlite'));
  try { db.exec('UPDATE legacy SET attempt=2'); } finally { db.close(); }
  assert.throws(() => verifyCase({...result,files:inventory(result.site)}));
});

test('offline verification rejects a repair event with a stale epoch even after resealing', async t => {
  const { runCase } = await import('../../../scripts/evidence-cutover.ts');
  const { inventory, verifyCase } = await import('../../../scripts/cutover-verifier.ts');
  const result = await runCase('hook',true);
  t.after(() => rmSync(result.site.layout.root,{recursive:true,force:true,maxRetries:5}));
  const db = new DatabaseSync(join(result.site.layout.evidence,'after-cutover.sqlite'));
  try {
    db.exec('DROP TRIGGER event_update');
    assert.equal(db.prepare("UPDATE events SET body=json_set(body,'$.epoch',2) WHERE json_extract(body,'$.kind')='repair'").run().changes,1);
  } finally { db.close(); }
  assert.throws(() => verifyCase({...result,files:inventory(result.site)}));
});
