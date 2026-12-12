import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { fileIdentity, sha256 } from '@euler/core';
import { inspectShadowLayout } from '../apps/cli/src/shadow-stage.ts';
import type { Site, Checkpoint } from './cutover.ts';

const artifacts = ['startup.json','cancel.json','exit.json','stdout','stderr','receipt.json','gate.json','snapshot.json','before.jsonl','receiver.jsonl',
  ...['before','after'].flatMap(stage => ['cutover','fence','store'].map(name => `${stage}-${name}.sqlite`))];
export function inventory(site:Site) {
  inspectShadowLayout(site.layout);
  const cancelled = JSON.parse(readFileSync(join(site.layout.evidence,'cancel.json'),'utf8')).cancellation;
  const names = cancelled ? [...artifacts,'cancelled.sqlite'] : artifacts;
  return names.map(name => {
    const path = join(site.layout.evidence,name);
    fileIdentity(path);
    return {name,hash:sha256(readFileSync(path))};
  });
}
const digest = (value:unknown) => sha256(JSON.stringify(value));

/** Rebuild both observations from closed SQLite backups and independent transport bytes, without booting the host. */
export function verifyCase(input:{site:Site;point:Checkpoint;files:ReturnType<typeof inventory>}) {
  const {site,point} = input;
  assert.deepEqual(inventory(site),input.files);
  const read = (name:string) => readFileSync(join(site.layout.evidence,name),'utf8');
  const exit = JSON.parse(read('exit.json'));
  assert.equal(exit.stage,point);
  assert.equal(exit.signal,'SIGKILL');
  assert.ok(Number.isSafeInteger(exit.pid) && exit.pid > 0);
  const {binding,receiptDigest,gateDigest,storeId} = site;
  const preparation = JSON.parse(read('receipt.json'));
  assert.equal(digest(preparation),receiptDigest);
  assert.equal(preparation.storeId,storeId);
  assert.equal(digest(JSON.parse(read('gate.json'))),gateDigest);
  const anchor = digest({binding,receiptDigest,gateDigest,storeId});
  const committed = !['quiesce','exit','before','during'].includes(point);
  const startup = JSON.parse(read('startup.json'));
  assert.deepEqual(startup.startup,{configured:'mc',resident:[]});
  // Each case admits exactly the first legacy request in a fresh database.
  const admittedDigest = digest([{attempt:1}]);
  function verifyLegacy(db:DatabaseSync, schema:'main'|'cutover', status:string) {
    const rows = db.prepare(`SELECT attempt,status FROM ${schema}.legacy ORDER BY attempt`).all();
    assert.equal(digest(rows.map(({attempt})=>({attempt}))),admittedDigest);
    assert.equal(rows[0]?.status,status);
  }
  const {cancellation,rejection} = JSON.parse(read('cancel.json'));
  assert.equal(rejection,'already-committed');
  if (committed) assert.equal(cancellation,null);
  else {
    const db = new DatabaseSync(pathToFileURL(join(site.layout.evidence,'cancelled.sqlite')).href+'?immutable=1',{readOnly:true});
    try {
      const row = db.prepare('SELECT * FROM owner').get()!;
      assert.deepEqual([row.name,row.epoch,row.phase,row.binding],['mc',1,'open',anchor]);
      assert.deepEqual([cancellation.owner,cancellation.epoch,cancellation.phase,cancellation.lifecycle],['mc',1,'open',null]);
      assert.equal(db.prepare('SELECT 1 FROM lifecycle').get(),undefined);
      verifyLegacy(db,'main','isolated');
      assert.equal(cancellation.pending.isolatedDigest,admittedDigest);
    } finally { db.close(); }
  }
  const paused = ['hook','opened','assembly','started','received'].includes(point);
  const delivered = Number(['received','finished'].includes(point));
  function observe(stage:'before'|'after') {
    const after = stage === 'after', euler = after || committed;
    const db = new DatabaseSync(':memory:');
    try {
      for (const name of ['cutover','fence','store']) {
        const url = pathToFileURL(join(site.layout.evidence,`${stage}-${name}.sqlite`));
        db.prepare(`ATTACH DATABASE ? AS ${name}`).run(url.href+'?immutable=1');
      }
      const owner = db.prepare('SELECT * FROM cutover.owner').get()!;
      assert.equal(owner.binding,anchor);
      if (!after) assert.deepEqual([startup.owner,startup.epoch,startup.phase],[owner.name,owner.epoch,owner.phase]);
      assert.equal(owner.name,euler ? 'euler':'mc');
      assert.equal(owner.epoch,after && paused ? 3 : euler ? 2 : 1);
      assert.equal(owner.phase,euler ? 'active' : point === 'quiesce' ? 'closed':'detached');
      verifyLegacy(db,'cutover',after || point !== 'quiesce' ? 'isolated':'unknown-sent');
      assert.equal(db.prepare('SELECT admitted FROM fence.fence').get()?.admitted,admittedDigest);
      const event = db.prepare('SELECT body FROM cutover.lifecycle').get();
      assert.equal(!!event,euler);
      const lifecycle = event ? JSON.parse(String(event.body)) : null;
      if (euler) {
        assert.equal(lifecycle.anchorDigest,anchor);
        assert.equal(lifecycle.sessionId,binding.sessionId);
        assert.equal(lifecycle.storeId,storeId);
        assert.equal(lifecycle.isolatedDigest,admittedDigest);
      }
      assert.equal(db.prepare('SELECT digest FROM fence.fence').get()?.digest,euler ? digest(lifecycle):anchor);
      assert.equal(db.prepare('SELECT store_id FROM store.schema_meta').get()?.store_id,storeId);
      const requests = db.prepare(`SELECT r.run_id,r.related_run_id,a.assembly_id,a.payload_hash,a.state,t.attempt_id,t.outcome
        FROM store.request_runs r LEFT JOIN store.request_assemblies a USING(run_id) LEFT JOIN store.request_attempts t USING(assembly_id,run_id)
        WHERE r.owner_kind='session' AND r.owner_id=? ORDER BY r.rowid,a.rowid`).all(binding.sessionId);
      const events = db.prepare('SELECT body FROM cutover.events ORDER BY seq').all().map(r=>JSON.parse(String(r.body)));
      const sequence = ['registering','hook','assembly','started','finished'];
      const boundary = point === 'hook' ? 1 : point === 'opened' ? 2 : point === 'received' ? 4 : sequence.indexOf(point)+1;
      const prefix = sequence.slice(0,boundary);
      assert.deepEqual(events.map(e=>e.kind),after ? [...prefix,...(paused?['pause','repair']:[]),...sequence] : prefix);
      let epoch = 2;
      for (const e of events) {
        if (e.kind === 'repair') epoch++;
        assert.equal(e.epoch,epoch);
        assert.equal(e.receipt,digest(lifecycle));
        if (!['assembly','started','finished'].includes(e.kind)) continue;
        const row = requests.find(r=>r.assembly_id === e.assemblyId);
        assert.equal(row?.payload_hash,e.payloadHash);
        assert.equal(row?.run_id,e.runId);
        if (e.kind !== 'assembly') assert.equal(row?.attempt_id,e.attemptId);
      }
      if (euler) {
        assert.equal(lifecycle.oldEpoch,1);
        assert.equal(lifecycle.newEpoch,2);
        assert.equal(epoch,owner.epoch);
      }
      const packets = read(after?'receiver.jsonl':'before.jsonl').split('\n').filter(Boolean).map(line=>JSON.parse(line));
      assert.equal(packets.length,delivered+Number(after));
      assert.equal(new Set(packets.map(p=>p.attemptId)).size,packets.length);
      for (const packet of packets) {
        const row = requests.find(r=>r.attempt_id === packet.attemptId)!;
        assert.equal(row.payload_hash,sha256(packet.payload));
        assert.equal(packet.payloadHash,row.payload_hash);
        const meta = JSON.parse(packet.payload).syntheticCutover;
        assert.equal(meta.receipt,digest(lifecycle));
        assert.ok(events.some(e=>e.kind === 'started' && e.attemptId === row.attempt_id && e.assemblyId === row.assembly_id && e.epoch === meta.epoch));
      }
      return {owner:owner.name,epoch:owner.epoch,lifecycle,requests,events,deliveries:packets.map(p=>p.attemptId)};
    } finally { db.close(); }
  }
  const before = observe('before'), after = observe('after');
  assert.equal(before.requests.length,Number(['opened','assembly','started','received','finished'].includes(point)));
  if (point === 'opened') {
    const row = before.requests[0]!;
    assert.deepEqual([row.assembly_id,row.attempt_id,row.outcome],[null,null,null]);
  } else if (before.requests.length) {
    const row = before.requests[0]!;
    assert.deepEqual([row.state,row.outcome],point === 'assembly' ? ['not-dispatched',null] :
      point === 'finished' ? ['finished','received'] : ['unknown-sent','unknown-sent']);
  }
  assert.equal(after.requests.length,before.requests.length+1);
  assert.equal(after.requests.at(-1)?.related_run_id,paused && before.requests.length ? before.requests[0]!.run_id : null);
  assert.equal(after.requests.at(-1)?.outcome,'received');
  assert.equal(after.deliveries.at(-1),after.requests.at(-1)?.attempt_id);
  if (delivered) assert.equal(before.deliveries[0],before.requests[0]?.attempt_id);
  assert.deepEqual(after.requests.slice(0,-1),before.requests);
  assert.deepEqual(after.deliveries.slice(0,-1),before.deliveries);
  return {before,after,exit};
}
