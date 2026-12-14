import { basename, join } from 'node:path';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { check, fileIdentity, probeSchemaDigest, sameFile, sha256, uuid } from '@euler/core';
import type { SourceAck } from '@euler/core';
import { inspectShadowLayout, openQuiescentDatabase, reopenShadow, withQuiescentShadow } from '../apps/cli/src/shadow-stage.ts';
import type { ShadowLayout } from '../apps/cli/src/shadow-stage.ts';
import { freezeShadowSources, inspectShadowOriginals } from '../apps/cli/src/shadow-source.ts';
import { bindingOf, fixture } from '../apps/cli/src/sandbox.ts';

type Snapshot = ReturnType<typeof freezeShadowSources>;
const same = (a: unknown,b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function artifact(path: string) {
  const identity = fileIdentity(path); const bytes = readFileSync(path); sameFile(path,identity);
  return { locator:basename(path),identity,sha256:sha256(bytes),byteLength:bytes.length };
}
export function tableInventory(layout: ShadowLayout,snapshot: Snapshot) {
  return withQuiescentShadow(layout, () => {
    reopenShadow(layout,snapshot.snapshotDigest,snapshot.mappingPolicyDigest);
    return openQuiescentDatabase(layout, db => {
      return Object.fromEntries(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(({name}) => {
        check(typeof name === 'string' && /^[a-z_]+$/.test(name), 'shadow-table-identity');
        // Include FTS backing tables and SQLite's sequence, not merely logical record counts.
        const rows = db.prepare(`SELECT * FROM "${name}"`).all().map(row=>JSON.stringify(row)).sort();
        return [name,{rows:rows.length,hash:sha256(JSON.stringify(rows))}];
      })) as Record<string,{rows:number;hash:string}>;
    }, true);
  });
}
export function sealPreparation(layout: ShadowLayout,snapshot: Snapshot) {
  inspectShadowLayout(layout);
  const fresh = freezeShadowSources(layout.source);
  check(fresh.snapshotDigest === snapshot.snapshotDigest && same(fresh.entries,snapshot.entries) && same(fresh.rejected,snapshot.rejected), 'shadow-snapshot-changed');
  return inspectPreparation(layout,fresh);
}
type SealedOriginals = ReturnType<typeof inspectShadowOriginals>;
function inspectPreparation(layout: ShadowLayout,fresh: Snapshot,originals?: SealedOriginals) {
  return withQuiescentShadow(layout,() => inspectQuiescentPreparation(layout,fresh,originals));
}
function inspectQuiescentPreparation(layout: ShadowLayout,fresh: Snapshot,originals?: SealedOriginals) {
  const sandbox = reopenShadow(layout,fresh.snapshotDigest,fresh.mappingPolicyDigest);
  return openQuiescentDatabase(layout, db => {
    const schema = db.prepare('SELECT store_id,schema_version,ddl_hash,app_id FROM schema_meta').get();
    check(schema?.store_id === sandbox.storeId && schema.schema_version === db.prepare('PRAGMA user_version').get()?.user_version
      && schema.ddl_hash === probeSchemaDigest && schema.app_id === sandbox.appId, 'shadow-schema-identity');
    check(db.prepare('PRAGMA quick_check').get()?.quick_check === 'ok' && !db.prepare('PRAGMA foreign_key_check').get(), 'shadow-store-integrity');
    const sessions = db.prepare('SELECT * FROM sessions ORDER BY session_id').all();
    const carriers = sessions.map(s => {
      check(typeof s.session_id === 'string' && /^[a-f0-9-]{36}$/.test(s.session_id) && s.owner_id === fixture.ownerId && s.project_id === fixture.projectId && s.host_id === fixture.hostId,'shadow-session-scope');
      const path = join(layout.stage,s.session_id === fixture.sessionId ? 'session.jsonl' : `session-${s.session_id}.jsonl`);
      check(s.source_path === path,'shadow-carrier-location'); sameFile(path,{dev:String(s.source_dev),ino:String(s.source_ino)});
      check(statSync(path).size <= 1_048_576, 'shadow-original-ack-mismatch');
      return {sessionId:s.session_id,...artifact(path)};
    });
    check(carriers.length === readdirSync(layout.stage).filter(name=>/^session(?:-|\.)/.test(name)).length,'shadow-unregistered-carrier');
    const rawBytes = readFileSync(join(layout.stage,'session.jsonl'));
    check(rawBytes.length <= 1_048_576 && rawBytes.at(-1) === 10, 'shadow-original-ack-mismatch');
    const [first, ...rawArchive] = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes).slice(0, -1).split('\n');
    const header = JSON.parse(first!);
    check(header.schema === 'cli-session@1' && isDeepStrictEqual(header.binding, bindingOf(sandbox)), 'shadow-original-ack-mismatch');
    const raw = new Map<string, { role: string; text: string; projectId: string | null; hash: string; byteLength: number }>();
    for (const line of rawArchive) {
      if (/^ +$/.test(line)) continue;
      check(line.length > 0, 'shadow-original-ack-mismatch');
      const event = JSON.parse(line);
      uuid(event.eventId);
      check(event.schema === 'cli-input@1' && ['user', 'assistant', 'tool'].includes(event.role)
        && typeof event.text === 'string' && event.text.length > 0 && Buffer.byteLength(event.text) <= 65536,
        'shadow-original-ack-mismatch');
      const projectId = event.projectId === undefined ? header.binding.projectId : event.projectId;
      if (projectId !== null) uuid(projectId);
      check(line === JSON.stringify({ schema: event.schema, eventId: event.eventId, role: event.role, text: event.text,
        ...(event.projectId === undefined ? {} : { projectId }) }) && !raw.has(event.eventId),
        'shadow-original-ack-mismatch');
      raw.set(event.eventId, { role: event.role, text: event.text, projectId, hash: sha256(line), byteLength: Buffer.byteLength(line) });
    }
    const expectedRefs = new Map(fresh.entries.map(entry => {
      const original = raw.get(entry.eventId);
      check(original && original.role === 'user' && original.projectId === entry.projectId
        && original.text === entry.text && entry.contentHash === sha256(entry.text),
        'shadow-original-ack-mismatch');
      const ack: SourceAck = {
        schema: 'cli-source-ack@1', status: 'durable',
        binding: { ownerId: entry.ownerId, hostId: fixture.hostId, projectId: entry.projectId, sessionId: fixture.sessionId, branchId: fixture.branchId },
        eventId: entry.eventId, locator: `cli-jsonl@1/${fixture.sessionId}/${entry.eventId}`,
        hash: original.hash, byteLength: original.byteLength, contentHash: entry.contentHash,
      };
      return [entry.eventId, JSON.stringify(ack)] as const;
    }));
    const allJobs = db.prepare("SELECT j.*,w.stage,w.reason,w.record_id AS captured,w.run_id FROM capture_jobs j LEFT JOIN capture_work w USING(job_id) WHERE j.lane='synthetic-fresh-rebuild' ORDER BY j.rowid").all();
    check(allJobs.length === fresh.entries.length && db.prepare('SELECT count(*) AS n FROM capture_jobs').get()?.n === allJobs.length,'shadow-source-job-count');
    const jobs = fresh.entries.map(entry => {
      const row = allJobs.find(j=>j.source_event_id === entry.eventId);
      check(row && row.stage === 'complete' && sha256(String(row.payload)) === row.payload_hash,'shadow-job-not-complete');
      const data = JSON.parse(String(row.payload)); const envelope = data.rebuild;
      check(JSON.stringify(data.source) === expectedRefs.get(entry.eventId)
        && data.scope.kind === 'project' && data.scope.id === entry.projectId && data.scope.resolved === true
        && row.scope_kind === 'project' && row.scope_id === entry.projectId && row.scope_resolved === 1
        && row.source_owner === fixture.sessionId, 'shadow-original-ack-mismatch');
      check(row.lane === data.lane && row.original_source_identity === entry.originalSourceIdentity
        && row.source_project_id === entry.projectId && envelope.originalSourceIdentity === entry.originalSourceIdentity && envelope.rawHash === entry.rawHash && envelope.locator === entry.locator
        && envelope.origin === entry.origin && envelope.contentHash === entry.contentHash && envelope.eventId === entry.eventId
        && envelope.ownerId === entry.ownerId && envelope.projectId === entry.projectId && envelope.mappingReason === entry.mappingReason
        && envelope.snapshotDigest === fresh.snapshotDigest && envelope.mappingPolicyDigest === fresh.mappingPolicyDigest
        && sha256(JSON.stringify(envelope)) === data.envelopeDigest, 'shadow-import-binding');
      const range = [entry,...fresh.entries.filter(other => other !== entry)];
      const inputs = db.prepare('SELECT * FROM capture_job_sources WHERE job_id=? ORDER BY ordinal').all(row.job_id!);
      check(inputs.length === range.length && Array.isArray(data.range) && data.range.length === range.length && range.every((e,i) => {
        const input = inputs[i]!, expected = expectedRefs.get(e.eventId);
        return JSON.stringify(data.range[i]) === expected && input.ref_json === expected
          && input.ordinal === i && input.source_owner === fixture.sessionId && input.source_event_id === e.eventId
          && input.digest === sha256(JSON.stringify([row.job_id,i,fixture.sessionId,e.eventId,input.ref_json]));
      }), 'shadow-range-mismatch');
      const workSources = db.prepare('SELECT * FROM capture_work_sources WHERE job_id=? ORDER BY ordinal').all(row.job_id!);
      const search: string[] = [], expanded: string[] = [];
      for (const [ordinal, source] of workSources.entries()) {
        const ref = JSON.parse(String(source.ref_json)) as SourceAck;
        const entry = range.find(e => e.eventId === ref.eventId);
        check(entry && source.ref_json === expectedRefs.get(entry.eventId), 'shadow-verifier-scope');
        const points = Array.from(entry.text);
        const digest = sha256(JSON.stringify([row.job_id,ordinal,fixture.sessionId,ref.eventId,null,0,points.length,source.ref_json]));
        check(source.ordinal === ordinal && source.source_owner === fixture.sessionId && source.source_event_id === ref.eventId
          && source.unit_id === null && source.start_offset === 0 && source.end_offset === points.length
          && source.digest === digest, 'shadow-verifier-scope');
        search.push(ref.eventId);
        if (source.expanded === 1) {
          const offset = source.expanded_offset, limit = source.expanded_limit;
          check(typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 && offset < points.length
            && typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0 && limit <= 4096, 'shadow-verifier-scope');
          const excerptHash = sha256(points.slice(offset,offset+limit).join(''));
          check(source.expanded_hash === sha256(JSON.stringify(['expanded',digest,offset,limit,excerptHash])), 'shadow-verifier-scope');
          expanded.push(ref.eventId);
        } else check(source.expanded === 0 && source.expanded_offset === null && source.expanded_limit === null
          && source.expanded_hash === null, 'shadow-verifier-scope');
      }
      return {jobId:String(row.job_id),eventId:entry.eventId,envelopeDigest:String(data.envelopeDigest),recordId:row.captured,
        search,expanded,runId:row.run_id,reason:row.reason};
    });
    const eligible = db.prepare("SELECT h.record_id,h.revision_id,h.head_event_id,h.verification,h.scope_id,h.verification_run_id,r.content,r.source_event_id FROM memory_heads h JOIN memory_revisions r USING(revision_id) WHERE h.lifecycle='active' ORDER BY h.record_id").all().map(h => {
      const entry = fresh.entries.find(e=>e.eventId === h.source_event_id), job = jobs.find(j=>j.recordId === h.record_id);
      check(entry && job && entry.text === h.content && job.expanded.includes(entry.eventId) && h.scope_id === entry.projectId && h.verification === 'verified','shadow-unqualified-active');
      const verdict = db.prepare('SELECT verifier,result FROM verification_runs WHERE run_id=? AND record_id=?').get(h.verification_run_id!,h.record_id!);
      check(verdict?.verifier === 'independent-verifier@1' && verdict.result === 'pass','shadow-verifier-gap');
      const events = db.prepare('SELECT kind,after_snapshot,batch_id,event_id FROM memory_events WHERE record_id=? ORDER BY seq').all(h.record_id!);
      check(same(events.map(e=>e.kind),['capture','verify','activate']) && JSON.parse(String(events[0]!.after_snapshot)).verification === 'unverified'
        && events.at(-1)!.event_id === h.head_event_id,'shadow-transition-gap');
      const batchId = events.at(-1)!.batch_id;
      check(db.prepare('SELECT 1 FROM activation_batches WHERE batch_id=? AND scope_id=?').get(batchId!,entry.projectId)
        && db.prepare("SELECT 1 FROM projection_jobs p JOIN search_projection_jobs q USING(job_id) WHERE p.event_id=? AND q.status='done'").get(h.head_event_id!)
        && db.prepare("SELECT 1 FROM search_documents WHERE record_id=? AND revision_id=? AND project_id=? AND lifecycle='active' AND verification='verified' AND exposure_mode='normal'").get(h.record_id!,h.revision_id!,entry.projectId),'shadow-projection-gap');
      return {recordId:h.record_id,revisionId:h.revision_id,headEventId:h.head_event_id,verifierRunId:h.verification_run_id,batchId,source:entry.originalSourceIdentity};
    });
    check(eligible.length === 1 && jobs.filter(j=>j.recordId !== null).length === eligible.length, 'shadow-fixture-eligibility');
    return {schema:'t25-synthetic-shadow@1',synthetic:true,liveOwner:false,appId:sandbox.appId,storeId:sandbox.storeId,stage:layout.stage,
      hostId:fixture.hostId,ownerId:fixture.ownerId,scope:{kind:'project',id:fixture.projectId},snapshotDigest:fresh.snapshotDigest,mappingPolicyDigest:fresh.mappingPolicyDigest,
      database:{...artifact(join(layout.stage,'store.sqlite3')),schemaVersion:schema.schema_version,ddlHash:schema.ddl_hash},carriers,
      originals:inspectShadowOriginals(layout.source,fresh,originals),
      catalog:artifact(join(layout.source,'catalog.sqlite')),
      jobs,eligible,rejected:fresh.rejected,protected:layout.protected,requiresReextraction:false,liveHook:false};
  }, true);
}
export function verifyPreparation(layout: ShadowLayout, receipt: unknown) {
  const current = sealPreparation(layout,freezeShadowSources(layout.source));
  check(isDeepStrictEqual(current,receipt),'shadow-handoff-mismatch');
}
/** T26 consumption of a previously verified receipt: read the same objects, never run extraction or a writable Store. */
export function consumePreparation(layout: ShadowLayout, verified: ReturnType<typeof sealPreparation>, verifiedDigest: string) {
  check(verified.synthetic === true && !verified.liveHook && !verified.liveOwner && sha256(JSON.stringify(verified)) === verifiedDigest,'shadow-handoff-mismatch');
  inspectShadowLayout(layout);
  const snapshotPath = join(layout.evidence,'snapshot.json'); fileIdentity(snapshotPath);
  const frozen = JSON.parse(readFileSync(snapshotPath,'utf8')) as Snapshot;
  check(frozen.snapshotDigest === verified.snapshotDigest && sha256(JSON.stringify(frozen.mappingPolicy)) === frozen.mappingPolicyDigest
    && frozen.mappingPolicyDigest === verified.mappingPolicyDigest && sha256(JSON.stringify({catalog:frozen.catalog,mappingPolicyDigest:frozen.mappingPolicyDigest,
      manifest:frozen.manifest,entries:frozen.entries,rejected:frozen.rejected})) === verified.snapshotDigest,'shadow-frozen-source-mismatch');
  check(isDeepStrictEqual(inspectPreparation(layout,frozen,verified.originals),verified),'shadow-handoff-mismatch');
  return {schema:verified.schema,synthetic:true,storeId:verified.storeId,scope:verified.scope,eligible:verified.eligible,rejected:verified.rejected,ownerToken:null,liveHook:false};
}
