import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import fs, { appendFileSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { openProbe } from '../src/probe.ts';
import { createShadowLayout, prepareShadow, writeShadowEvidence } from '../src/shadow-stage.ts';
import { createShadowSources,freezeShadowSources } from '../src/shadow-source.ts';
import { rebuildShadow } from '../src/shadow-rebuild.ts';
import { sha256 } from '@euler/core';
import { consumePreparation, sealPreparation, tableInventory, verifyPreparation } from '../../../scripts/shadow-receipt.ts';

for (const field of ['ordinal', 'digest', 'expanded_hash', 'job source', 'range project', 'source byte length', 'archive binding', 'missing trailing newline', 'duplicate archive event', 'non-canonical archive line', 'archive size limit', 'lane', 'original_source_identity', 'source_project_id', 'scope_id'] as const)
  test(`shadow sealing independently rejects a mismatched ${field}`, async () => {
    const layout = createShadowLayout();
    try {
      createShadowSources(layout.source); const source = freezeShadowSources(layout.source);
      prepareShadow(layout, source.snapshotDigest, source.mappingPolicyDigest);
      await rebuildShadow(layout, source);
      const db = new DatabaseSync(join(layout.stage, 'store.sqlite3'));
      try {
        db.function('euler_store_writer', () => 1);
        if (field === 'archive binding' || field === 'missing trailing newline' || field === 'duplicate archive event' || field === 'non-canonical archive line' || field === 'archive size limit') {
          const path = join(layout.stage, 'session.jsonl');
          const content = readFileSync(path, 'utf8');
          if (field === 'missing trailing newline') {
            writeFileSync(path, content.slice(0, -1));
          } else if (field === 'archive size limit') {
            const pad = ' '.repeat(1_048_577 - Buffer.byteLength(content)) + '\n';
            appendFileSync(path, pad);
          } else {
            const [first, ...lines] = content.slice(0, -1).split('\n');
            if (field === 'archive binding') {
              const header = JSON.parse(first!);
              header.binding.branchId = randomUUID();
              writeFileSync(path, [JSON.stringify(header), ...lines].join('\n') + '\n');
            } else if (field === 'duplicate archive event') {
              const firstEvent = JSON.parse(lines[0]!);
              const dup = JSON.stringify({ ...firstEvent, text: firstEvent.text + ' (dup)' });
              writeFileSync(path, [first!, dup, ...lines].join('\n') + '\n');
            } else {
              const firstEvent = JSON.parse(lines[0]!);
              const reordered = JSON.stringify({ eventId: firstEvent.eventId, schema: firstEvent.schema, role: firstEvent.role, text: firstEvent.text });
              writeFileSync(path, [first!, reordered, ...lines.slice(1)].join('\n') + '\n');
            }
          }
        } else if (field === 'job source') {
          db.exec("DROP TRIGGER immutable_capture_job_sources_update; UPDATE capture_job_sources SET digest='broken'");
        } else if (field === 'range project' || field === 'source byte length') {
          const job = db.prepare(`SELECT job_id,payload FROM capture_jobs j WHERE NOT EXISTS
            (SELECT 1 FROM capture_work_sources w WHERE w.job_id=j.job_id) ORDER BY j.rowid LIMIT 1`).get()!;
          const data = JSON.parse(String(job.payload));
          db.exec('DROP TRIGGER immutable_capture_jobs_update');
          if (field === 'range project') {
            const ref = data.range[1];
            ref.binding.projectId = randomUUID();
            const json = JSON.stringify(ref);
            const digest = sha256(JSON.stringify([job.job_id,1,ref.binding.sessionId,ref.eventId,json]));
            db.exec('DROP TRIGGER immutable_capture_job_sources_update');
            assert.equal(db.prepare('UPDATE capture_job_sources SET ref_json=?,digest=? WHERE job_id=? AND ordinal=1')
              .run(json, digest, job.job_id!).changes, 1);
          } else data.source.byteLength++;
          const payload = JSON.stringify(data);
          db.prepare('UPDATE capture_jobs SET payload=?,payload_hash=? WHERE job_id=?').run(payload, sha256(payload), job.job_id!);
        } else if (field === 'original_source_identity' || field === 'source_project_id') {
          db.exec(`DROP TRIGGER immutable_capture_jobs_update; UPDATE capture_jobs SET ${field}=NULL`);
        } else if (field === 'scope_id') {
          db.exec(`DROP TRIGGER immutable_capture_jobs_update;
            UPDATE capture_jobs SET scope_kind='session',scope_id=source_owner,scope_resolved=0`);
        } else if (field === 'lane') {
          db.exec('DROP TRIGGER immutable_capture_jobs_update');
          for (const job of db.prepare('SELECT job_id,payload FROM capture_jobs').all()) {
            const payload = JSON.stringify({ ...JSON.parse(String(job.payload)), lane: 'normal-capture' });
            db.prepare('UPDATE capture_jobs SET payload=?,payload_hash=? WHERE job_id=?').run(payload, sha256(payload), job.job_id!);
          }
        } else {
          const value = field === 'ordinal' ? 'ordinal+100' : "'broken'";
          assert.ok(db.prepare(`UPDATE capture_work_sources SET ${field}=${value} WHERE expanded=1`).run().changes);
        }
      } finally { db.close(); }
      assert.throws(() => sealPreparation(layout, source), ['scope_id', 'source byte length', 'archive binding', 'missing trailing newline', 'duplicate archive event', 'non-canonical archive line', 'archive size limit'].includes(field)
        ? /shadow-original-ack-mismatch/
        : /shadow-(verifier-scope|range-mismatch|import-binding)/);
    } finally { rmSync(layout.root, { recursive: true, force: true }); }
  });

test('T26 reads the same closed DB and exact archive carriers; relabelled or stale receipts do not grant eligibility', async () => {
  const layout = createShadowLayout();
  try {
    createShadowSources(layout.source); const source = freezeShadowSources(layout.source);
    const sandbox = prepareShadow(layout,source.snapshotDigest,source.mappingPolicyDigest); await rebuildShadow(layout,source);
    const probe = openProbe(sandbox);
    try {
      assert.throws(() => sealPreparation(layout,source), /shadow-preparation-busy/);
      assert.throws(() => tableInventory(layout,source), /shadow-preparation-busy/);
    } finally { probe.close(); }
    const receipt = sealPreparation(layout,source);
    verifyPreparation(layout,receipt);
    writeShadowEvidence(layout,'snapshot.json',source);
    const handoff = consumePreparation(layout,receipt,sha256(JSON.stringify(receipt)));
    assert.equal(handoff.ownerToken,null); assert.deepEqual(handoff.rejected,source.rejected);
    const omitted = {...receipt,rejected:[],eligible:[]};
    assert.throws(()=>consumePreparation(layout,omitted,sha256(JSON.stringify(omitted))),/shadow-handoff-mismatch/);
    assert.equal(receipt.synthetic,true); assert.equal(receipt.eligible.length,1);
    assert.throws(() => verifyPreparation(layout,{...receipt,synthetic:false}),/shadow-/);
    assert.throws(() => verifyPreparation(layout,{...receipt,liveOwner:true}),/shadow-/);
    const archive=join(layout.stage,'session.jsonl'), bytes=readFileSync(archive);
    writeFileSync(archive,Buffer.concat([bytes,Buffer.from(' \n')]));
    assert.throws(() => verifyPreparation(layout,receipt),/shadow-/);
    writeFileSync(archive,bytes);
    const db = new DatabaseSync(join(layout.stage,'store.sqlite3'));
    try { db.exec('PRAGMA user_version=0'); } finally { db.close(); }
    assert.throws(() => sealPreparation(layout,source),/shadow-schema-identity/);
  } finally { rmSync(layout.root,{recursive:true,force:true}); }
});

test('seal and T26 consume read only selected original byte intervals and bind their file identities', async t => {
  const layout = createShadowLayout();
  t.after(() => rmSync(layout.root,{recursive:true,force:true}));
  createShadowSources(layout.source);
  const source = freezeShadowSources(layout.source);
  prepareShadow(layout,source.snapshotDigest,source.mappingPolicyDigest);
  await rebuildShadow(layout,source);
  writeShadowEvidence(layout,'snapshot.json',source);
  const original = join(layout.source,'primary/session.jsonl');
  const bytes = readFileSync(original);
  const selected = [
    ...source.entries.map(e => join(layout.source, e.locator)),
    ...source.rejected.filter(r => r.observedHash && r.locator).map(r => join(layout.source, r.locator!)),
  ];
  const fds = new Map<number,string>(), reads: string[] = [];
  let consuming = false;
  const {openSync:open, readSync:read, readFileSync:readFile} = fs;
  const opened = t.mock.method(fs,'openSync',(path: string, flags: string) => {
    if (consuming) assert.notEqual(path,join(layout.source,'.synthetic-shadow'),'consume must not rerun freeze');
    const fd = open(path,flags); fds.set(fd,String(path)); return fd;
  });
  const ranged = t.mock.method(fs,'readSync',(fd: number, buf: Buffer, offset: number, length: number, position: number) => {
    const path = fds.get(fd);
    if (path?.startsWith(layout.source) && path.endsWith('.jsonl')) {
      const locator = `${path}#bytes=${position}:${length}`;
      assert.ok(selected.includes(locator),`unexpected original range: ${locator}`); reads.push(locator);
    }
    return read(fd,buf,offset,length,position);
  });
  const whole = t.mock.method(fs,'readFileSync',(...args: Parameters<typeof readFile>) => {
    assert.ok(!String(args[0]).startsWith(layout.source) || !String(args[0]).endsWith('.jsonl'),'whole original carrier read');
    return readFile(...args);
  });
  syncBuiltinESMExports();
  try {
    const receipt = sealPreparation(layout,source);
    assert.deepEqual(new Set(reads),new Set(selected));
    const consume = () => consumePreparation(layout,receipt,sha256(JSON.stringify(receipt)));
    appendFileSync(original,'unselected tail');
    reads.length = 0; consuming = true;
    consume();
    assert.deepEqual(new Set(reads), new Set(selected));
    assert.equal(reads.length, selected.length);
    writeFileSync(original,bytes.toString().replace('Juniper','Spruces'));
    assert.throws(consume,/shadow-original-range-mismatch/);
    renameSync(original,original+'.held');
    writeFileSync(original,bytes);
    reads.length = 0;
    assert.throws(consume,/shadow-original-identity/);
    assert.equal(reads.length,0);
  } finally { whole.mock.restore(); ranged.mock.restore(); opened.mock.restore(); syncBuiltinESMExports(); }
});
