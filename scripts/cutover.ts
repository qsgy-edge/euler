import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { check, fileIdentity, sameFile, sha256 } from '@euler/core';
import { bindingOf, createSandboxSession, fixture } from '../apps/cli/src/sandbox.ts';
import { createShadowLayout, inspectShadowLayout, prepareShadow, withSyntheticHost, writeShadowEvidence } from '../apps/cli/src/shadow-stage.ts';
import { createShadowSources, freezeShadowSources } from '../apps/cli/src/shadow-source.ts';
import { rebuildShadow } from '../apps/cli/src/shadow-rebuild.ts';
import { firstRequestGate } from '../apps/cli/src/shadow-pair.ts';
import { consumePreparation, sealPreparation } from './shadow-receipt.ts';

import { observeStore, sendCanary } from './cutover-request.ts';

const digest = (value: unknown) => sha256(JSON.stringify(value));
const ddl = `CREATE TABLE owner (id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL,
  name TEXT NOT NULL, epoch INTEGER NOT NULL, phase TEXT NOT NULL) STRICT;
CREATE TABLE events (seq INTEGER PRIMARY KEY, body TEXT NOT NULL) STRICT;
CREATE TRIGGER event_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'immutable'); END;
CREATE TRIGGER event_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'immutable'); END;
CREATE TABLE legacy (attempt INTEGER PRIMARY KEY, status TEXT NOT NULL CHECK(status IN ('unknown-sent','isolated'))) STRICT;
CREATE TABLE lifecycle (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL) STRICT;
CREATE TRIGGER no_update BEFORE UPDATE ON lifecycle BEGIN SELECT RAISE(ABORT,'immutable'); END;
CREATE TRIGGER no_delete BEFORE DELETE ON lifecycle BEGIN SELECT RAISE(ABORT,'immutable'); END;
CREATE TRIGGER no_replace BEFORE INSERT ON lifecycle WHEN EXISTS(SELECT 1 FROM lifecycle) BEGIN SELECT RAISE(ABORT,'immutable'); END;`;

export async function prepareCutover() {
  const layout = createShadowLayout();
  try {
    createShadowSources(layout.source);
    const snapshot = freezeShadowSources(layout.source);
    writeShadowEvidence(layout,'snapshot.json',snapshot);
    const sandbox = prepareShadow(layout,snapshot.snapshotDigest,snapshot.mappingPolicyDigest);
    await rebuildShadow(layout,snapshot);
    const pairsDir = join(layout.evidence,'pairs');
    mkdirSync(pairsDir);
    const gate = firstRequestGate(sandbox,pairsDir,snapshot.snapshotDigest);
    const binding = {...bindingOf(sandbox),sessionId:randomUUID(),branchId:randomUUID()};
    createSandboxSession(sandbox,binding);
    const receipt = sealPreparation(layout,snapshot);
    const anchor = {binding,receiptDigest:digest(receipt),gateDigest:digest(gate),storeId:sandbox.storeId};
    writeShadowEvidence(layout,'receipt.json',receipt);
    writeShadowEvidence(layout,'gate.json',gate);
    writeFileSync(join(layout.evidence,'receiver.jsonl'),'',{flag:'wx',mode:0o600});
    const path = join(layout.root,'cutover.sqlite');
    writeFileSync(path,'',{flag:'wx',mode:0o600});
    const db = new DatabaseSync(path);
    try {
      db.exec(ddl);
      db.prepare("INSERT INTO owner VALUES(1,?,'mc',1,'open')").run(digest(anchor));
    } finally { db.close(); }
    return {layout,...anchor,identity:fileIdentity(path)};
  } catch (error) { rmSync(layout.root,{recursive:true,force:true}); throw error; }
}
export type Site = Awaited<ReturnType<typeof prepareCutover>>;
type Command = 'inspect' | 'commit' | 'cancel' | 'old-request' | 'send' | 'repair';
type Startup = {configured:'mc'|'euler'; resident:string[]};
export function boot(site:Site, command:Command, checkpoint:(point:string)=>void = () => {},
  startup:Startup = {configured:'mc',resident:[]}) {
  const {layout,binding,receiptDigest,gateDigest,storeId} = site;
  inspectShadowLayout(layout);
  const path = join(layout.root,'cutover.sqlite');
  const witness = join(layout.root,'committed');
  const receipt = JSON.parse(readFileSync(join(layout.evidence,'receipt.json'),'utf8')) as ReturnType<typeof sealPreparation>;
  check(digest(receipt) === receiptDigest && receipt.storeId === storeId && receipt.scope.id === fixture.projectId
    && binding.projectId === receipt.scope.id && receipt.synthetic,'cutover-binding');
  const anchor = digest({binding,receiptDigest,gateDigest,storeId});
  return withSyntheticHost(layout,receipt.snapshotDigest,receipt.mappingPolicyDigest,sandbox => {
    sameFile(path,site.identity);
    check(sandbox.storeId === storeId,'cutover-store');
    sameFile(join(layout.stage,'store.sqlite3'),receipt.database.identity);
    const db = new DatabaseSync(path);
    try {
      db.exec('PRAGMA synchronous=FULL');
      function read() {
        sameFile(path,site.identity);
        sameFile(join(layout.stage,'store.sqlite3'),receipt.database.identity);
        const requests = observeStore(site,sandbox.appId);
        const oldDispatches = Number(db.prepare('SELECT count(*) n FROM legacy').get()!.n);
        const isolated = Number(db.prepare("SELECT count(*) n FROM legacy WHERE status='isolated'").get()!.n);
        const lifecycle = {synthetic:true,anchor,storeId,...binding,oldOwner:'mc',newOwner:'euler',oldEpoch:1,newEpoch:2,
          oldHook:'synthetic-mc',newHook:'synthetic-euler',quiesce:'admission-closed/isolated/detached',isolated};
        const row = db.prepare('SELECT * FROM owner WHERE id=1').get();
        const event = db.prepare('SELECT body FROM lifecycle').get();
        check(row?.binding === anchor,'owner-unknown');
        if (row.name === 'euler') {
          const events = db.prepare('SELECT body FROM events ORDER BY seq').all().map(r=>JSON.parse(String(r.body)));
          let epoch = 2;
          for (const e of events) {
            if (e.kind === 'repair') epoch++;
            check(e.receipt === digest(lifecycle) && e.epoch === epoch,'event-gap');
          }
          check(isolated === oldDispatches && row.epoch === epoch && row.phase === 'active' && event?.body === JSON.stringify(lifecycle),'owner-unknown');
          if (lstatSync(witness,{throwIfNoEntry:false})) {
            fileIdentity(witness);
            check(readFileSync(witness,'utf8') === digest(lifecycle),'owner-unknown');
          } else {
            // A committed transaction is authoritative even if the worker died before publishing the rollback veto.
            writeFileSync(witness,digest(lifecycle),{flag:'wx',mode:0o600,flush:true});
          }
          return {configured:startup.configured,owner:'euler',epoch,lifecycle,oldDispatches,phase:row.phase,requests,events};
        }
        check(!lstatSync(witness,{throwIfNoEntry:false}),'owner-unknown');
        check(row.name === 'mc' && row.epoch === 1 && !event && ['open','closed','detached'].includes(String(row.phase)),'owner-unknown');
        check(!requests.length && !db.prepare('SELECT 1 FROM events').get(),'owner-unknown');
        return {configured:startup.configured,owner:'mc',epoch:1,lifecycle:null,oldDispatches,phase:row.phase,pending:lifecycle,requests,events:[]};
      }
      const current = read();
      // The exclusive host lock spans registration, the last dispatch check and transport.
      const hooks = startup.resident;
      check(hooks.length === 0,'dual-hook');
      if (current.lifecycle) {
        if (command === 'inspect') return current;
        check(command === 'send' || command === 'repair','already-committed');
        const last = current.events.at(-1);
        const paused = last && last.kind !== 'finished';
        const receiptId = digest(current.lifecycle);
        let epoch = current.epoch;
        function record(kind:string,data:object={}) {
          db.prepare('INSERT INTO events(body) VALUES(?)').run(JSON.stringify({receipt:receiptId,epoch,kind,...data}));
        }
        if (command === 'repair') {
          check(paused,'not-paused');
          record('pause');
          db.exec('BEGIN IMMEDIATE; UPDATE owner SET epoch=epoch+1');
          epoch++;
          record('repair');
          db.exec('COMMIT');
        } else check(!paused,'paused');
        try {
          record('registering');
          checkpoint('hook');
          check(!hooks.length,'dual-hook');
          hooks.push('euler');
          record('hook');
          const previous = current.requests.at(-1);
          const related = command === 'repair' && previous && previous.outcome !== 'received' ? String(previous.run_id) : null;
          sendCanary(site,sandbox,epoch,receiptId,related,record,checkpoint,() => {
            const active = read();
            check(hooks.length === 1 && hooks[0] === 'euler','dual-hook');
            check(active.lifecycle && active.epoch === epoch && active.events.at(-1)?.kind === 'started','hook-blocked');
          });
          return read();
        } catch (error) {
          record('failure',{reason:String(error)});
          record('pause');
          throw error;
        } finally { if (hooks[0] === 'euler') hooks.shift(); }
      }
      check(command !== 'send' && command !== 'repair','not-committed');
      function qualify() {
        consumePreparation(layout,receipt,receiptDigest);
        check(digest(JSON.parse(readFileSync(join(layout.evidence,'gate.json'),'utf8'))) === gateDigest,'synthetic-gate');
        check(!hooks.length,'dual-hook');
      }
      qualify();
      if (command === 'inspect') return current;
      if (command === 'old-request') {
        check(current.phase === 'open','admission-closed');
        db.exec("INSERT INTO legacy(status) VALUES('unknown-sent')");
        return read();
      }
      db.exec("UPDATE owner SET phase='closed'");
      checkpoint('quiesce');
      db.exec("UPDATE legacy SET status='isolated' WHERE status='unknown-sent'");
      if (command === 'cancel') {
        db.exec("UPDATE owner SET phase='open'");
        return read();
      }
      db.exec("UPDATE owner SET phase='detached'");
      const lifecycle = read().pending;
      check(lifecycle?.isolated === current.oldDispatches,'legacy-in-flight');
      checkpoint('exit');
      checkpoint('before');
      qualify();
      check(!read().lifecycle,'owner-unknown');
      db.exec('BEGIN IMMEDIATE');
      const changed = db.prepare(`UPDATE owner SET name='euler',epoch=2,phase='active'
        WHERE id=1 AND name='mc' AND epoch=1 AND phase='detached' AND binding=?`).run(anchor);
      check(changed.changes === 1,'cutover-cas');
      checkpoint('during');
      db.prepare('INSERT INTO lifecycle VALUES(1,?)').run(JSON.stringify(lifecycle));
      db.exec('COMMIT');
      const committed = read();
      checkpoint('after');
      return committed;
    } finally { db.close(); }
  });
}
