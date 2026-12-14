import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { runBackupCli } from './support/backup-cli.ts';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createSandbox } from '../src/sandbox.ts';
import { sha256 } from '@euler/core';

function cli(root: string, command: string, ...args: string[]) {
  return runBackupCli(root, command, args);
}

for (const [kind, snapshotId] of [['malformed','not-a-uuid'],['unknown','00000000-0000-4000-8000-000000000099']])
test(`${kind} snapshot selection does not close a healthy sandbox`, () => {
  const sandbox = createSandbox();
  try {
    const original = readFileSync(join(sandbox.root,'session.jsonl'));
    const rejected = cli(sandbox.root,'restore-snapshot','--snapshot',snapshotId!);
    assert.equal(rejected.status,1);
    assert.deepEqual(readFileSync(join(sandbox.root,'session.jsonl')),original);
    const next = cli(sandbox.root,'run');
    assert.equal(next.status,0,JSON.stringify(next.events));
  } finally { rmSync(sandbox.root,{recursive:true,force:true}); }
});

test('restore rejects inconsistent snapshot data hashes before closing admission or replacing files', t => {
  const sandbox = createSandbox();
  t.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const saved = cli(sandbox.root, 'backup').events.find(event => event.event === 'backup-result').snapshot;
  const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
  try {
    db.function('euler_store_writer', () => 1);
    db.prepare('UPDATE store_snapshots SET data_hash=? WHERE snapshot_id=?').run('0'.repeat(64), saved.id);
  } finally { db.close(); }
  const rejected = cli(sandbox.root, 'restore-snapshot', '--snapshot', saved.id);
  assert.equal(rejected.status, 1);
  assert.equal(rejected.events.find(event => event.event === 'error').reason, 'snapshot-store-mismatch');
  const after = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
  try {
    assert.equal(after.prepare('SELECT 1 FROM store_restores').get(), undefined);
    assert.equal(after.prepare('SELECT state FROM owner_fences').get()?.state, 'open');
  } finally { after.close(); }
});

test('backup rejects a missing constraint; a verified snapshot can still repair the store', t => {
  const sandbox = createSandbox();
  t.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const saved = cli(sandbox.root, 'backup').events.find(event => event.event === 'backup-result').snapshot;
  const db = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
  try { db.exec('DROP INDEX session_pending'); } finally { db.close(); }
  const rejected = cli(sandbox.root, 'backup');
  assert.equal(rejected.events.find(event => event.event === 'error')?.reason, 'store-schema-constraints-mismatch');
  const recovered = cli(sandbox.root, 'restore-snapshot', '--snapshot', saved.id);
  assert.equal(recovered.status, 0, recovered.stdout);
});

for (const [target, alteration, reason] of [
  ['store', 'PRAGMA user_version=39', 'unsupported-probe-schema'],
  ['snapshot', 'PRAGMA user_version=39', 'unsupported-probe-schema'],
  ['snapshot', 'DROP TRIGGER immutable_request_events_update', 'store-schema-constraints-mismatch'],
  ['snapshot', 'DROP INDEX session_pending; CREATE INDEX session_pending ON pending_operations(session_id)', 'store-schema-constraints-mismatch'],
] as const) test(`restore rejects ${target} after ${alteration} without changing the original`, t => {
  const sandbox = createSandbox();
  t.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const saved = cli(sandbox.root, 'backup').events.find(event => event.event === 'backup-result').snapshot;
  const live = join(sandbox.root, 'probe.sqlite'), image = join(saved.directory.path, 'store.sqlite');
  const file = target === 'store' ? live : image;
  const old = new DatabaseSync(file);
  try { old.exec(alteration); } finally { old.close(); }
  if (target === 'snapshot') {
    // Keep the inventory valid so refusal must come from the schema check.
    const content = readFileSync(image);
    saved.database.hash = sha256(content);
    saved.database.bytes = content.length;
    const bytes = JSON.stringify(saved);
    writeFileSync(join(saved.directory.path, 'manifest.json'), bytes + '\n');
    const db = new DatabaseSync(live);
    try {
      db.function('euler_store_writer', () => 1);
      db.prepare('UPDATE store_snapshots SET manifest=?, digest=? WHERE snapshot_id=?').run(bytes, sha256(bytes), saved.id);
    } finally { db.close(); }
  }
  const original = readFileSync(file);
  const rejected = cli(sandbox.root, 'restore-snapshot', '--snapshot', saved.id);
  assert.equal(rejected.events.find(event => event.event === 'error')?.reason, reason);
  assert.equal(rejected.status, 1);
  assert.deepEqual(readFileSync(file), original);
  const after = new DatabaseSync(live, { readOnly: true });
  try {
    assert.equal(after.prepare('SELECT 1 FROM store_restores').get(), undefined);
    assert.equal(after.prepare('SELECT state FROM owner_fences').get()?.state, 'open');
  } finally { after.close(); }
  const run = cli(sandbox.root, 'run');
  assert.equal(run.status, target === 'store' ? 1 : 0);
  if (target === 'store') assert.equal(run.events.find(event => event.event === 'error').reason, 'unsupported-probe-schema');
});

test('backup and restore preserve a supported UTF-8 BOM on the archive header', t => {
  const sandbox = createSandbox();
  t.after(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const path = join(sandbox.root, 'session.jsonl');
  const original = Buffer.concat([Buffer.from('\uFEFF'), readFileSync(path)]);
  writeFileSync(path, original);
  const backup = cli(sandbox.root, 'backup');
  assert.equal(backup.status, 0, backup.stdout + backup.stderr);
  const snapshot = backup.events.find(event => event.event === 'backup-result').snapshot;
  const restored = cli(sandbox.root, 'restore-snapshot', '--snapshot', snapshot.id);
  assert.equal(restored.status, 0, restored.stdout + restored.stderr);
  assert.deepEqual(readFileSync(path), original);
});

test('invalid selection preserves a pending recovery and its admission block', () => {
  const sandbox = createSandbox();
  try {
    const saved = cli(sandbox.root,'backup').events.find(event=>event.event==='backup-result').snapshot;
    const killed = spawnSync(process.execPath,['apps/cli/test/support/backup-worker.ts',sandbox.root,'restore-crash','preparation'],{encoding:'utf8'});
    assert.ok(killed.signal === 'SIGKILL' || killed.status !== 0); assert.doesNotMatch(killed.stderr,/Error:|ERR_/);
    assert.equal(JSON.parse(killed.stdout).point,'preparation');
    const rejected = cli(sandbox.root,'restore-snapshot','--snapshot','00000000-0000-4000-8000-000000000099');
    assert.equal(rejected.status,1);
    assert.equal(rejected.events.find(event=>event.event==='error').reason,'snapshot-recovery-in-progress');
    const blocked = cli(sandbox.root,'run');
    assert.equal(blocked.status,1);
    assert.equal(blocked.events.find(event=>event.event==='error').reason,'admission-closed');
    const resumed = cli(sandbox.root,'restore-snapshot','--snapshot',saved.id);
    assert.equal(resumed.status,0,JSON.stringify(resumed.events));
  } finally { rmSync(sandbox.root,{recursive:true,force:true}); }
});

test('missing current owner control cannot be replaced by an older open snapshot', () => {
  const sandbox = createSandbox();
  try {
    const saved = cli(sandbox.root,'backup').events.find(event => event.event === 'backup-result').snapshot;
    const db = new DatabaseSync(join(sandbox.root,'probe.sqlite'));
    try { db.function('euler_store_writer',()=>1); db.exec('PRAGMA foreign_keys=OFF; DELETE FROM owner_fences'); }
    finally { db.close(); }
    const original = readFileSync(join(sandbox.root,'session.jsonl'));
    const restored = cli(sandbox.root,'restore-snapshot','--snapshot',saved.id);
    assert.equal(restored.status,1);
    assert.equal(restored.events.find(event => event.event === 'error').reason,'store-binding-mismatch');
    assert.deepEqual(readFileSync(join(sandbox.root,'session.jsonl')),original);
  } finally { rmSync(sandbox.root,{recursive:true,force:true}); }
});

test('restoring a verified snapshot preserves the damaged original and blocks every old stream', () => {
  const sandbox = createSandbox();
  try {
    const run = cli(sandbox.root, 'run');
    assert.equal(run.status, 0, run.stderr);
    const before = new DatabaseSync(join(sandbox.root, 'probe.sqlite'), { readOnly: true });
    let oldRun: string;
    try { oldRun = String(before.prepare('SELECT run_id FROM request_runs LIMIT 1').get()!.run_id); }
    finally { before.close(); }
    const saved = cli(sandbox.root, 'backup');
    assert.equal(saved.status, 0, JSON.stringify(saved.events));
    const snapshot = saved.events.find(event => event.event === 'backup-result').snapshot;
    const changed = new DatabaseSync(join(sandbox.root, 'probe.sqlite'));
    try {
      changed.exec('DROP TRIGGER immutable_request_events_update');
      changed.exec("UPDATE request_events SET hash='broken' WHERE seq=1");
    } finally { changed.close(); }
    const rejectedBackup = cli(sandbox.root, 'backup');
    assert.equal(rejectedBackup.status, 1);
    assert.equal(rejectedBackup.events.find(event => event.event === 'error').reason, 'ledger-evidence-gap');
    const blocked = cli(sandbox.root, 'run');
    assert.equal(blocked.status, 1);
    assert.equal(blocked.events.find(event => event.event === 'error').reason, 'store-integrity-failed');
    const recovered = cli(sandbox.root, 'restore-snapshot', '--snapshot', snapshot.id);
    assert.equal(recovered.status, 0, JSON.stringify(recovered.events));
    const receipt = recovered.events.find(event => event.event === 'snapshot-restored');
    assert.equal(receipt.receipt.schema, 'store/recovered-from-snapshot@v1');
    assert.ok(readFileSync(join(receipt.original.path, 'store.sqlite')).length > 0);
    const status = cli(sandbox.root, 'request-status', '--request', oldRun).events.find(event => event.event === 'request-status');
    assert.deepEqual(status.recovery, receipt.receipt);
    assert.match(status.warning, /snapshot/);
    const sealed = cli(sandbox.root, 'request-seal', '--request', oldRun);
    assert.equal(sealed.status, 0, sealed.stdout + sealed.stderr);
    const old = cli(sandbox.root, 'request-resume', '--request', oldRun, '--accept-duplicate-risk');
    assert.equal(old.status, 1);
    assert.equal(old.events.find(event => event.event === 'error').reason, 'recovered-stream-blocked');
    const next = cli(sandbox.root, 'recovery-new-session');
    assert.equal(next.status, 0, JSON.stringify(next.events));
    assert.equal(next.events.find(event => event.event === 'recovery-new-session').receipt.outcome, 'received');
  } finally { rmSync(sandbox.root, { recursive: true, force: true }); }
});
