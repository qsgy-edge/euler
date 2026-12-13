import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { sha256 } from '@euler/core';
import test from 'node:test';
import { openProbe } from '../src/probe.ts';
import { createSandbox, resourcesOf } from '../src/sandbox.ts';
import { approvedSourceUnit } from './support/source-publication.ts';

test('tokenizer upgrade verifies the replacement before switching either lane of the shared FTS', t => {
  const sandbox = createSandbox(), probe = openProbe(sandbox);
  const { store, activity, archive } = probe;
  const db = new DatabaseSync(resourcesOf(sandbox).store.path);
  const exec = DatabaseSync.prototype.exec;
  t.after(() => { DatabaseSync.prototype.exec = exec; db.close(); probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); });
  const projectId = sandbox.fixture.projectId, text = 'Atlas 榆桥方案';
  const ref = archive.append(randomUUID(), text);
  const unit = store.publishSourceUnit(activity, approvedSourceUnit(probe, {
    ref, projectId, kind: 'source', offset: 0, length: text.length,
  }));
  const captured = store.captureMemory(activity, ref, text, {
    type: 'fact', scope: { kind: 'project', id: projectId, resolved: true }, appliesTo: [],
  }).record;
  const verified = store.verifyMemory(activity, captured.recordId, captured, 'pass', [ref]).record;
  store.activateMemory(activity, verified.recordId, verified);
  store.drainSearchProjection(activity);
  store.drainSourceProjection(activity);
  db.exec(`UPDATE search_documents SET tokenizer_version='latin-cjk@2',content='legacy 榆桥方案';
    DROP TABLE search_fts;
    CREATE VIRTUAL TABLE search_fts USING fts5(content,content='search_documents',content_rowid='rowid',tokenize='ascii');
    INSERT INTO search_fts(search_fts) VALUES ('rebuild');`);
  const search = () => store.searchMemories(activity, { query: '榆桥' });
  const sources = () => store.searchSources(activity, { query: '榆桥' });
  assert.equal(search().status, 'dirty');
  assert.equal(sources().status, 'dirty');
  const postings = (word: string) => db.prepare('SELECT rowid FROM search_fts WHERE search_fts MATCH ?').all(word).length;
  assert.equal(postings('legacy'), 2);
  assert.equal(postings('榆桥'), 0);
  // Delete the staged postings between backfill and the rank=1 external-content check.
  DatabaseSync.prototype.exec = function (sql) {
    if (sql.includes('integrity-check') && this.prepare("SELECT 1 FROM sqlite_schema WHERE name='search_fts_next'").get())
      exec.call(this, "INSERT INTO search_fts_next(search_fts_next) VALUES ('delete-all')");
    exec.call(this, sql);
  };
  assert.throws(() => store.rebuildSearchProjection(activity), /malformed|corrupt/i);
  DatabaseSync.prototype.exec = exec;
  assert.equal(postings('legacy'), 2);
  assert.equal(search().status, 'dirty');
  store.rebuildSearchProjection(activity);
  assert.deepEqual(search().results.map(hit => hit.unitId), [captured.recordId]);
  assert.equal(sources().status, 'dirty');
  store.rebuildSourceProjection(activity);
  assert.deepEqual(sources().results.map(hit => hit.unitId), [unit.unitId]);
  assert.deepEqual(search().results.map(hit => hit.unitId), [captured.recordId]);
  assert.equal(postings('legacy'), 0);
  assert.equal(postings('榆桥'), 2);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name LIKE 'search_fts_next%'").get(), undefined);
});

test('batch errors release the shared lease; ordinary draining does not rescan the full shared FTS', t => {
  const sandbox = createSandbox(), probe = openProbe(sandbox);
  const { activity, archive, store } = probe;
  const exec = DatabaseSync.prototype.exec;
  t.after(() => { DatabaseSync.prototype.exec = exec; probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); });
  const text = 'Atlas', ref = archive.append(randomUUID(), text);
  store.publishSourceUnit(activity, approvedSourceUnit(probe, {
    ref, projectId: sandbox.fixture.projectId, kind: 'source', offset: 0, length: text.length,
  }));
  const prepare = DatabaseSync.prototype.prepare;
  try {
    DatabaseSync.prototype.prepare = function (sql) {
      if (sql.includes('LEFT JOIN search_projection_jobs')) throw new Error('worker-interrupted');
      return prepare.call(this, sql);
    };
    assert.throws(() => store.drainSearchProjection(activity), /worker-interrupted/);
  } finally { DatabaseSync.prototype.prepare = prepare; }
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  DatabaseSync.prototype.exec = function (sql) {
    if (sql.includes('integrity-check')) t.mock.timers.tick(31000);
    exec.call(this, sql);
  };
  assert.equal(store.drainSourceProjection(activity, 1), 1);
  assert.equal(store.searchSources(activity, { query: text }).status, 'ready');
});

test('a late worker cannot overwrite a newer head or consume the successor’s outbox', t => {
  const sandbox = createSandbox();
  const first = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  const second = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  const exec = DatabaseSync.prototype.exec;
  t.after(() => { DatabaseSync.prototype.exec = exec; second.close(); first.close(); rmSync(sandbox.root, { recursive: true, force: true }); });
  const ref = first.archive.append(randomUUID(), 'Original evidence');
  const captured = first.store.captureMemory(first.activity, ref, 'Atlas old', {
    type: 'fact', scope: { kind: 'project', id: sandbox.fixture.projectId, resolved: true }, appliesTo: [],
  }).record;
  const verified = first.store.verifyMemory(first.activity, captured.recordId, captured, 'pass', [ref]).record;
  const active = first.store.activateMemory(first.activity, verified.recordId, verified).record;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  DatabaseSync.prototype.exec = function (sql) {
    exec.call(this, sql);
    if (sql !== 'COMMIT') return;
    DatabaseSync.prototype.exec = exec;
    const evidence = second.archive.append(randomUUID(), 'Revised evidence');
    second.store.reviseMemory(second.activity, active.recordId, active, evidence, 'Atlas new', [evidence]);
    t.mock.timers.tick(1000);
    assert.equal(second.store.drainSearchProjection(second.activity).length, 4);
  };
  assert.throws(() => first.store.drainSearchProjection(first.activity, 1, 1000), /projection-lease-stale/);
  assert.equal(second.store.drainSearchProjection(second.activity).length, 0);
  assert.deepEqual(second.store.searchMemories(second.activity, { query: 'old' }).results, []);
  assert.deepEqual(second.store.searchMemories(second.activity, { query: 'new' }).results.map(r => r.unitId), [active.recordId]);
});

for (const lane of ['memory', 'source']) for (const point of ['claim', 'upsert', 'watermark'])
test(`${lane} search takes over an expired lease after a crash at ${point}`, t => {
  const sandbox = createSandbox();
  const probe = openProbe(sandbox, undefined, undefined, undefined, undefined, true);
  const { store, activity, archive } = probe;
  const db = new DatabaseSync(resourcesOf(sandbox).store.path, { readOnly: true });
  t.after(() => { db.close(); probe.close(); rmSync(sandbox.root, { recursive: true, force: true }); });
  const text = 'Atlas 榆桥', projectId = sandbox.fixture.projectId;
  const ref = archive.append(randomUUID(), text);
  let unitId: string;
  if (lane === 'memory') {
    const captured = store.captureMemory(activity, ref, text, {
      type: 'fact', scope: { kind: 'project', id: projectId, resolved: true }, appliesTo: [],
    }).record;
    const verified = store.verifyMemory(activity, captured.recordId, captured, 'pass', [ref]).record;
    store.activateMemory(activity, verified.recordId, verified);
    unitId = captured.recordId;
  } else {
    const input = approvedSourceUnit(probe,
      { ref, projectId, kind: 'source', offset: 0, length: text.length });
    unitId = store.publishSourceUnit(activity, input).unitId;
  }
  const worker = spawnSync(process.execPath, ['apps/cli/test/support/projection-worker.ts', sandbox.root, lane, point], { encoding: 'utf8' });
  assert.equal(worker.error, undefined);
  assert.doesNotMatch(worker.stderr, /Error:|ERR_/);
  if (process.platform === 'win32') assert.equal(worker.status, 1);
  else assert.equal(worker.signal, 'SIGKILL');
  assert.ok(worker.stdout.trim(), worker.stderr);
  const proof = JSON.parse(worker.stdout);
  assert.deepEqual(proof, { lane, point, pid: worker.pid, activity: proof.activity });
  const lease = db.prepare('SELECT projection_until FROM owner_activities WHERE id=? AND pid=?').get(proof.activity, proof.pid);
  assert.ok(lease && Number(lease.projection_until) > 0);
  const until = Number(lease.projection_until);
  t.mock.timers.enable({ apis: ['Date'], now: until - 1 });
  const search = () => lane === 'memory' ? store.searchMemories(activity, { query: '榆桥' }) : store.searchSources(activity, { query: '榆桥' });
  const drain = () => lane === 'memory' ? store.drainSearchProjection(activity).length : store.drainSourceProjection(activity);
  assert.equal(search().status, 'dirty');
  assert.deepEqual(search().results, []);
  assert.throws(drain, /projection-lease-busy/);
  t.mock.timers.setTime(until);
  assert.equal(drain(), lane === 'memory' ? 3 : 1);
  assert.equal(drain(), 0);
  assert.equal(search().status, 'ready');
  assert.deepEqual(search().results.map(hit => hit.unitId), [unitId]);
  const canonical = lane === 'memory'
    ? 'SELECT h.record_id,h.revision_id,e.seq,r.content_hash FROM memory_heads h JOIN memory_revisions r USING(revision_id) JOIN memory_events e ON e.event_id=h.head_event_id'
    : 'SELECT unit_id,unit_id,version,content_hash FROM source_units';
  const projected = 'SELECT unit_id,revision_id,projection_generation,content_hash FROM search_documents';
  const compare = () => {
    assert.deepEqual(db.prepare(`${canonical} EXCEPT ${projected}`).all(), []);
    assert.deepEqual(db.prepare(`${projected} EXCEPT ${canonical}`).all(), []);
    return sha256(JSON.stringify(search().results));
  };
  const before = compare();
  if (lane === 'memory') store.rebuildSearchProjection(activity);
  else store.rebuildSourceProjection(activity);
  assert.equal(compare(), before);
});
