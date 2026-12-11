import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import firstTurn from '../../../fixtures/first-turn.json' with { type: 'json' };
import { createShadowSources, freezeShadowSources } from '../src/shadow-source.ts';
import { createShadowLayout } from '../src/shadow-stage.ts';

function source(t: TestContext, scenario: 'normal' | 'truncated' = 'normal') {
  const layout = createShadowLayout();
  t.after(() => rmSync(layout.root, { recursive: true, force: true }));
  createShadowSources(layout.source, scenario);
  return layout.source;
}

const decision = 'Decision: use Juniper as the label for the synthetic release checklist.';

test('freeze reads a synthetic SQLite catalog in place and recovers the exact registered decision', t => {
  const dir = source(t);
  const path = join(dir, 'catalog.sqlite');
  const before = readFileSync(path);
  const db = new DatabaseSync(path, { readOnly: true });
  let count;
  try { count = db.prepare('SELECT count(*) AS n FROM memories').get()!.n; }
  finally { db.close(); }
  const snapshot = freezeShadowSources(dir);
  assert.equal(snapshot.catalog.counts.memories, count);
  assert.deepEqual(snapshot.entries.filter(e => e.text.includes('Juniper')).map(e => e.text), [decision]);
  assert.deepEqual(readFileSync(path), before);
});

test('read-only freeze in another process does not require layout issuance', t => {
  const dir = source(t);
  const module = new URL(import.meta.url.endsWith('.ts') ? '../src/shadow-source.ts' : '../src/shadow-source.js', import.meta.url);
  const digest = execFileSync(process.execPath, ['--input-type=module', '-e',
    `import { freezeShadowSources } from ${JSON.stringify(module.href)}; console.log(freezeShadowSources(process.argv[1]).snapshotDigest);`, dir], { encoding: 'utf8' });
  assert.equal(digest.trim(), freezeShadowSources(dir).snapshotDigest);
});

test('manifest selection preserves distinct origins, reads only registered byte ranges, and is repeatable', t => {
  const dir = source(t);
  const first = freezeShadowSources(dir);
  const shared = first.entries.filter(e => e.text === 'Record each synthetic checklist result on its own line.');
  assert.deepEqual(shared.map(e => e.origin), ['pi-session:primary', 'pi-session:secondary']);
  assert.equal(new Set(first.entries.map(e => e.originalSourceIdentity)).size, first.entries.length);
  assert.equal(new Set(first.entries.map(e => e.eventId)).size, first.entries.length);
  for (const e of first.entries) {
    assert.match(e.eventId, /^[a-f0-9]{8}-[a-f0-9]{4}-[0-9a-f]{4}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    assert.equal(e.ownerId, firstTurn.ownerId); assert.equal(e.projectId, firstTurn.projectId);
    assert.equal(e.mappingReason, 'explicit-owner-manifest');
    const [, file, start, size] = /^(.*)#bytes=(\d+):(\d+)$/.exec(e.locator)!;
    const raw = readFileSync(join(dir, file!)).subarray(Number(start), Number(start) + Number(size));
    assert.equal(createHash('sha256').update(raw).digest('hex'), e.rawHash);
    assert.equal(JSON.parse(raw.toString()).message.text, e.text);
  }
  for (const e of first.entries) assert.doesNotMatch(e.text, /unregistered|legacy|summary|private note/i);
  assert.equal(first.entries.length, 3);
  // Neither an unrelated same-name carrier nor an unregistered tail belongs to the snapshot.
  rmSync(join(dir, 'unselected/session.jsonl'));
  appendFileSync(join(dir, 'secondary/session.jsonl'), Buffer.alloc(2 ** 20, 0xff));
  const again = freezeShadowSources(dir);
  assert.equal(again.snapshotDigest, first.snapshotDigest);
  assert.deepEqual(again.entries, first.entries);
  assert.equal(first.mappingPolicyDigest, createHash('sha256').update(JSON.stringify(first.mappingPolicy)).digest('hex'));
});

test('legacy status is not evidence; absent evidence, ambiguous scopes and duplicates receive explicit dispositions', t => {
  const snapshot = freezeShadowSources(source(t));
  assert.deepEqual(snapshot.rejected.map(r => [r.originalSourceIdentity, r.reason]), [
    ['pi-session:primary:missing-record', 'source-missing'],
    ['pi-session:primary:no-hash', 'missing-hash'],
    ['pi-session:primary:bad-hash', 'hash-mismatch'],
    ['pi-session:primary:no-owner', 'missing-owner'],
    ['pi-session:secondary:wrong-owner', 'owner-mismatch'],
    ...['cwd', 'path', 'prefix', 'ecosystem', 'universe'].map(id => [`pi-session:secondary:${id}`, 'unmapped-scope']),
    ['pi-session:primary:decision', 'duplicate'],
  ]);
  const badHash = snapshot.rejected.find(r => r.reason === 'hash-mismatch')!;
  assert.equal(badHash.disposition, 'quarantine');
  assert.match(badHash.expectedHash ?? '', /^[0-9a-f]{64}$/);
  assert.match(badHash.observedHash ?? '', /^[0-9a-f]{64}$/);
  assert.notEqual(badHash.expectedHash, badHash.observedHash);
  assert.equal(snapshot.rejected[0]?.disposition, 'evidence-gap');
  assert.equal(snapshot.rejected.find(r => r.originalSourceIdentity.endsWith(':ecosystem'))?.disposition, 'quarantine');
  assert.ok(!JSON.stringify(snapshot).includes('never rebuild this as a fact'));
  assert.deepEqual(snapshot.catalog.referenceOnlyTables, ['memories', 'user_memories', 'notes', 'summaries']);
  assert.deepEqual(snapshot.catalog.counts, { memories: 1, user_memories: 1, notes: 1, summaries: 1, source_fixture: 1, source_manifest: 15 });
  assert.equal(snapshot.catalog.schemaHead, 1);
  assert.equal(snapshot.catalog.hostId, firstTurn.hostId);
  assert.match(snapshot.catalog.digest, /^[0-9a-f]{64}$/);
  assert.ok(Number.isFinite(Date.parse(snapshot.observedAt)));
});

test('changed JSONL bytes are quarantined with both hashes, and missing carrier evidence is never repaired', t => {
  const dir = source(t);
  const initial = freezeShadowSources(dir);
  const original = initial.entries.find(e => e.text === decision)!;
  const carrier = join(dir, 'primary/session.jsonl');
  const altered = readFileSync(carrier, 'utf8').replace('Juniper', 'Spruces');
  writeFileSync(carrier, altered);
  rmSync(join(dir, 'secondary/session.jsonl'));
  const actual = freezeShadowSources(dir);
  assert.notEqual(actual.snapshotDigest, initial.snapshotDigest);
  assert.deepEqual(actual.entries.map(e => e.originalSourceIdentity), ['pi-session:primary:format']);
  const mismatch = actual.rejected.find(r => r.originalSourceIdentity === original.originalSourceIdentity && r.reason === 'hash-mismatch')!;
  assert.equal(mismatch.expectedHash, original.rawHash);
  assert.equal(mismatch.observedHash, createHash('sha256').update(altered.split('\n')[0]!).digest('hex'));
  assert.equal(mismatch.locator, original.locator);
  assert.equal(mismatch.disposition, 'quarantine');
  assert.ok(actual.rejected.some(r => r.originalSourceIdentity === 'pi-session:secondary:format' && r.reason === 'source-unavailable'));
  assert.equal(readFileSync(carrier, 'utf8'), altered);
});

test('seed rejects an unissued empty directory before the first write', t => {
  const dir = mkdtempSync(join(tmpdir(), 'euler-t25-synthetic-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => createShadowSources(dir), /shadow-/);
  assert.deepEqual(readdirSync(dir), []);
});

test('seed refuses a populated root, and freeze refuses a changed catalog or SQLite sidecar', t => {
  const dir = source(t);
  const path = join(dir, 'catalog.sqlite');
  assert.throws(() => createShadowSources(dir), /empty synthetic source directory/);
  writeFileSync(path + '-wal', 'synthetic unexpected sidecar');
  assert.throws(() => freezeShadowSources(dir), /sidecar/);
  rmSync(path + '-wal');
  const db = new DatabaseSync(path);
  try { db.exec("UPDATE source_manifest SET project='unexpected'"); } finally { db.close(); }
  assert.throws(() => freezeShadowSources(dir), /catalog seal mismatch/);
});

test('registered truncated fixture freezes exactly 17 distinct short raw decisions across two carriers', t => {
  const normal = freezeShadowSources(source(t));
  const truncated = freezeShadowSources(source(t, 'truncated'));
  assert.equal(truncated.entries.length, 17);
  assert.equal(new Set(truncated.entries.map(e => e.text)).size, 17);
  assert.equal(new Set(truncated.entries.map(e => e.originalSourceIdentity)).size, 17);
  assert.equal(new Set(truncated.entries.map(e => e.eventId)).size, 17);
  assert.equal(new Set(truncated.entries.map(e => e.origin)).size, 2);
  assert.ok(truncated.entries.every(e => e.text.startsWith('Decision: ') && Buffer.byteLength(e.text) <= 48));
  assert.equal(normal.catalog.scenario, 'normal'); assert.equal(truncated.catalog.scenario, 'truncated');
  assert.notEqual(normal.catalog.fixtureDigest, truncated.catalog.fixtureDigest);
  assert.notEqual(normal.snapshotDigest, truncated.snapshotDigest);
  assert.equal(normal.mappingPolicyDigest, truncated.mappingPolicyDigest);
});

test('only accepted JSONL locators cause reads, exactly once per selected byte interval', t => {
  const dir = source(t);
  const paths = new Map<number, string>();
  const reads: string[] = [];
  const { openSync: open, readSync: read } = fs;
  const opened = t.mock.method(fs, 'openSync', (path: string, flags: string) => {
    const fd = open(path, flags);
    paths.set(fd, path);
    return fd;
  });
  const measured = t.mock.method(fs, 'readSync', (fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
    const path = paths.get(fd);
    if (path?.endsWith('.jsonl')) reads.push(`${path}#bytes=${position}:${length}`);
    return read(fd, buffer, offset, length, position);
  });
  syncBuiltinESMExports();
  try {
    const { entries, rejected } = freezeShadowSources(dir);
    const verifiedLocators = [...entries.map(e => e.locator), ...rejected.filter(r => r.observedHash && r.locator).map(r => r.locator!)];
    assert.deepEqual(reads, verifiedLocators.map(locator => join(dir, locator)));
    const filenames = opened.mock.calls.map(c => String(c.arguments[0])).filter(p => p.endsWith('.jsonl'));
    assert.deepEqual(filenames, reads.map(r => r.split('#')[0]));
  } finally { opened.mock.restore(); measured.mock.restore(); syncBuiltinESMExports(); }
});
