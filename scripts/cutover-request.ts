import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AgentRun, DEFAULT_BUDGET, check, probeSchemaDigest, sha256, sourceEventId } from '@euler/core';
import { openProbe } from '../apps/cli/src/probe.ts';
import type { Sandbox } from '../apps/cli/src/sandbox.ts';
import type { Checkpoint, Site } from './cutover.ts';

export function observeStore(site:Site, appId:string) {
  const db = new DatabaseSync(join(site.layout.stage,'store.sqlite3'),{readOnly:true});
  try {
    const {sessionId,branchId,projectId,ownerId,hostId} = site.binding;
    check(db.prepare(`SELECT 1 FROM schema_meta m JOIN sessions s USING(store_id)
      WHERE m.store_id=? AND app_id=? AND ddl_hash=? AND schema_version=(SELECT user_version FROM pragma_user_version)
      AND session_id=? AND branch_id=? AND project_id=? AND owner_id=? AND host_id=?`)
      .get(site.storeId,appId,probeSchemaDigest,sessionId,branchId,projectId!,ownerId,hostId),'store-identity');
    check(!db.prepare('SELECT 1 FROM store_recovery_events').get(),'recovery-gap');
    return db.prepare(`SELECT r.run_id,a.assembly_id,a.payload_hash,a.state,t.attempt_id,t.outcome
      FROM request_runs r LEFT JOIN request_assemblies a USING(run_id) LEFT JOIN request_attempts t USING(assembly_id,run_id)
      WHERE r.owner_kind='session' AND r.owner_id=? ORDER BY r.rowid,a.rowid`).all(sessionId);
  } finally { db.close(); }
}

export function sendCanary(site:Site, sandbox:Sandbox, epoch:number, receipt:string, relatedRunId:string|null,
  record:(kind:string,data?:object)=>void, checkpoint:(point:Checkpoint)=>void, requireHook:()=>void) {
  const probe = openProbe(sandbox,DEFAULT_BUDGET,undefined,site.binding,undefined,true);
  try {
    if (relatedRunId) probe.store.sealRequestRun(probe.activity,relatedRunId);
    const run = new AgentRun(probe.store,probe.activity,{binding:site.binding,source:probe.archive,
      encode: request => JSON.stringify({...request,syntheticCutover:{receipt,epoch}})},
      {provider:'synthetic',model:'cutover-v1',route:'local-receiver',authNamespace:'none'},DEFAULT_BUDGET,
      relatedRunId ? {recovery:{relatedRunId,acceptDuplicateRisk:true}} : {});
    checkpoint('opened');
    run.receive(sourceEventId(receipt,String(epoch),run.runId),`New synthetic request ${run.runId}. Reply OK.`);
    const packet = run.nextModel();
    check(packet,'assembly-blocked');
    const assembly = {runId:run.runId,assemblyId:packet.assemblyId,payloadHash:packet.payloadHash};
    record('assembly',assembly);
    checkpoint('assembly');
    const {attemptId} = run.startModel(packet,packet.payload);
    record('started',{...assembly,attemptId});
    checkpoint('started');
    requireHook();
    check(run.maySend(attemptId,packet.payload),'send-blocked');
    const bytes = Buffer.from(packet.payload);
    appendFileSync(join(site.layout.evidence,'receiver.jsonl'),JSON.stringify({attemptId,payloadHash:sha256(bytes),payload:bytes.toString()})+'\n',{flush:true});
    checkpoint('received');
    run.finishModel(attemptId,{text:'OK',calls:[],stop:'end'});
    const result = observeStore(site,sandbox.appId).at(-1);
    check(result?.attempt_id === attemptId && result.outcome === 'received' && result.state === 'finished','completion-gap');
    record('finished',{...assembly,attemptId});
    checkpoint('finished');
  } finally { probe.close(); }
}
