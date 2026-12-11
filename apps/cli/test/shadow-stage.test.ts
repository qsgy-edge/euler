import assert from 'node:assert/strict';
import test from 'node:test';
import fs, { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { restrictShadowWrites } from '../../../packages/core/src/store/shadow-writes.ts';
import { initializePreparation } from '../src/sandbox.ts';
import { openProbe } from '../src/probe.ts';
import { createShadowLayout, openQuiescentDatabase, prepareShadow, reopenShadow } from '../src/shadow-stage.ts';

const snapshot = '1'.repeat(64), policy = '2'.repeat(64);
test('an untrusted artifact parent is rejected before any directory creation', t => {
  const parent = dirname(fileURLToPath(new URL('../../../artifacts', import.meta.url)));
  const real = fs.realpathSync;
  const mkdir = t.mock.method(fs,'mkdirSync',() => { throw new Error('premature mkdir'); });
  t.mock.method(fs,'realpathSync',(path: string) => path === parent ? parent + '-alias' : real(path));
  syncBuiltinESMExports();
  try {
    assert.throws(() => createShadowLayout(true), /shadow-unsafe-identity/);
    assert.equal(mkdir.mock.callCount(), 0);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});
test('the first preparation write and schema/header mutations require explicit authority', () => {
  const layout = createShadowLayout(), db = new DatabaseSync(':memory:');
  try {
    assert.throws(()=>initializePreparation({...layout,stage:layout.evidence},`euler-t25-${snapshot}`),/shadow-unauthorized-location/);
    assert.deepEqual(readdirSync(layout.evidence),[]);
    restrictShadowWrites(db);
    assert.throws(()=>db.exec('PRAGMA user_version=1'),/authorized/);
    assert.throws(()=>db.exec('CREATE TABLE forbidden(n)'),/authorized/);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version,0);
  } finally { db.close(); rmSync(layout.root,{recursive:true,force:true}); }
});
test('a file symlink in place of the preparation cannot open its target', t => {
  const layout = createShadowLayout();
  try {
    prepareShadow(layout,snapshot,policy);
    const path = join(layout.stage,'store.sqlite3'), target = join(layout.mc,'legacy-control'), before = readFileSync(target);
    unlinkSync(path);
    try { symlinkSync(target,path,'file'); }
    catch(error) { if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return t.skip('file symlink privilege unavailable'); throw error; }
    assert.throws(()=>reopenShadow(layout,snapshot,policy),/identity/); assert.deepEqual(readFileSync(target),before);
  } finally { rmSync(layout.root,{recursive:true,force:true}); }
});
test('reopen rejects a replaced parent, junction, sidecar alias, and evidence-root substitution before registration', () => {
  const layout = createShadowLayout();
  try {
    const sandbox = prepareShadow(layout,snapshot,policy), saved = join(layout.root,'saved');
    const live = openProbe(sandbox,undefined,undefined,undefined,undefined,true);
    try { assert.throws(() => openQuiescentDatabase(sandbox, () => true), /shadow-preparation-busy/); }
    finally { live.close(); }
    assert.equal(openQuiescentDatabase(sandbox, db => db.prepare('PRAGMA quick_check').get()?.quick_check), 'ok');
    const open = () => openProbe(sandbox,undefined,undefined,undefined,undefined,true).close();
    renameSync(layout.stage,saved); mkdirSync(layout.stage); assert.throws(open,/identity/); rmSync(layout.stage,{recursive:true});
    symlinkSync(saved,layout.stage, process.platform === 'win32' ? 'junction' : 'dir'); assert.throws(open,/identity/);
    unlinkSync(layout.stage); renameSync(saved,layout.stage);
    linkSync(join(layout.live,'request-cache'), join(layout.stage,'store.sqlite3-wal')); assert.throws(open,/identity/); unlinkSync(join(layout.stage,'store.sqlite3-wal'));
    assert.throws(() => reopenShadow({...layout,evidence:layout.live},snapshot,policy),/shadow-unauthorized/);
    writeFileSync(join(layout.stage,'other.sqlite'),''); assert.throws(open,/shadow-undeclared/);
  } finally { rmSync(layout.root,{recursive:true,force:true}); }
});
test('create and reopen refuse a prepared DB aliased to synthetic live before SQLite writes', () => {
  for (const phase of ['create', 'reopen']) {
    const layout = createShadowLayout();
    try {
      const db = join(layout.stage, 'store.sqlite3'), live = join(layout.live, 'request-cache');
      if (phase === 'reopen') { prepareShadow(layout, snapshot, policy); unlinkSync(db); }
      const before = readFileSync(live);
      linkSync(live, db);
      assert.throws(() => phase === 'create' ? prepareShadow(layout, snapshot, policy) : reopenShadow(layout, snapshot, policy), /shadow-|unsafe-file-identity/);
      assert.deepEqual(readFileSync(live), before);
    } finally { rmSync(layout.root, { recursive: true, force: true }); }
  }
});
