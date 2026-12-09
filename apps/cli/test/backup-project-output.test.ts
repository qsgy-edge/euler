import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ProbeStore, sha256 } from '@euler/core';
import { createSandbox, resourcesOf, bindingOf } from '../src/sandbox.ts';
import { runBackupCli } from './support/backup-cli.ts';

for (const mode of ['read', 'granted-read']) test(`recovered request status keeps delivery and scopes file text: ${mode}`, { skip: process.platform !== 'win32' }, () => {
  const sandbox = createSandbox(), root = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-status-')));
  try {
    const body = 'Synthetic receipt for recovered status.';
    writeFileSync(join(root, 'result.md'), body);
    const child = spawnSync(process.execPath, ['apps/cli/test/support/backup-file-worker.ts', sandbox.root, root, 'approved', body, mode], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    const { runId } = JSON.parse(child.stdout);
    const cli = (command: string, ...args: string[]) => {
      const result = runBackupCli(sandbox.root, command, args);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      return result.events.find(e => e.event === (command === 'backup' ? 'backup-result' : command));
    };
    const before = cli('request-status', '--request', runId);
    const saved = cli('backup').snapshot;
    cli('restore-snapshot', '--snapshot', saved.id);
    const status = cli('request-status', '--request', runId);
    assert.equal(status.recovery.outcome, 'recovered_with_gap');
    assert.deepEqual(status.attempts, before.attempts);
    const agent = cli('agent-status', '--request', runId);
    assert.equal(agent.status.terminal, 'completed');
    const tool = agent.status.tools.find((t: { name: string }) => t.name === 'file.read').result;
    assert.equal(tool.executionState, 'started');
    assert.equal(tool.outcome, 'success');
    assert.equal(tool.file.byteLength, Buffer.byteLength(body));
    const original = before.events.find((e: { payload: string }) => JSON.parse(e.payload).event?.result?.file);
    const displayed = status.events.find((e: { eventId: string }) => e.eventId === original.eventId);
    assert.equal(displayed.hash, sha256(displayed.payload));
    assert.equal(tool.file.text, mode === 'read' ? body : undefined);
    assert.equal(JSON.stringify(status).includes(body), mode === 'read');
    assert.equal(JSON.stringify(agent).includes(body), mode === 'read');
    if (mode === 'read') assert.deepEqual(displayed, original);
    else assert.equal(displayed.storedHash, original.hash);
    // A diagnostics-only Core without an archive reader can still report the settled request.
    const store = new ProbeStore(resourcesOf(sandbox), sandbox.storeId, bindingOf(sandbox));
    try {
      const activity = store.register();
      assert.equal(store.agentStatus(activity, runId).tools[0]!.result!.file!.text, undefined);
      assert.deepEqual(store.requestStatus(activity, runId).attempts, status.attempts);
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(sandbox.root, { recursive: true, force: true }); }
});

for (const when of ['before','after']) test(`a project output created ${when} the snapshot stays owned after recovery and original cleanup`, { skip: process.platform !== 'win32' }, () => {
  const sandbox = createSandbox(), root = realpathSync.native(mkdtempSync(join(tmpdir(),'euler-t20-output-')));
  const cli = (command: string,...args: string[]) => {
    const result = runBackupCli(sandbox.root,command,args);
    assert.equal(result.status,0,result.stdout+result.stderr);
    return result.events;
  };
  const createOutput = () => {
    const writer = spawnSync(process.execPath,['apps/cli/test/support/backup-file-worker.ts',sandbox.root,root],{encoding:'utf8'});
    assert.equal(writer.status,0,writer.stdout+writer.stderr);
    return JSON.parse(writer.stdout).controlledFiles[0];
  };
  try {
    let original;
    if (when === 'before') original = createOutput();
    const saved = cli('backup').find(event=>event.event==='backup-result').snapshot;
    if (when === 'after') original = createOutput();
    else writeFileSync(join(root,'result.md'),'later modified bytes in the same physical file');
    assert.equal(saved.files.filter((file: {role:string})=>file.role==='project-output').length,when==='before'?1:0);
    const restored = cli('restore-snapshot','--snapshot',saved.id).find(event=>event.event==='snapshot-restored');
    const store = new ProbeStore(resourcesOf(sandbox),sandbox.storeId,bindingOf(sandbox));
    try {
      assert.deepEqual(store.maintenanceStatus().controlledFiles,[original]);
      const coordinator = randomUUID(); store.beginMaintenance(coordinator); assert.equal(store.acquireMaintenance(coordinator).acquired,true);
      store.discardRecoveryOriginal(coordinator,store.recoveryCleanupManifest(coordinator,restored.receipt.operationId));
      assert.deepEqual(store.maintenanceStatus().controlledFiles,[original]);
      store.releaseMaintenance(coordinator);
    } finally { store.close(); }
    assert.equal(readFileSync(join(root,'result.md'),'utf8'),'EULER-T20 controlled project output');
    const migration = spawnSync(process.execPath,['apps/cli/test/support/backup-worker.ts',sandbox.root,'migration-checkpoint'],{encoding:'utf8'});
    assert.equal(migration.status,0,migration.stdout+migration.stderr);
    const checkpoint = JSON.parse(migration.stdout).snapshot;
    assert.equal(checkpoint.files.filter((file: {role:string})=>file.role==='project-output').length,1);
  } finally { rmSync(sandbox.root,{recursive:true,force:true}); rmSync(root,{recursive:true,force:true}); }
});
