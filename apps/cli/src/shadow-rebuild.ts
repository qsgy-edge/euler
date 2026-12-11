import { check, DEFAULT_BUDGET, sha256 } from '@euler/core';
import type { CaptureJob, ModelReply, NeutralRequest, SourceAck, SourceExcerpt } from '@euler/core';
import type { CaptureSourcePage } from '../../../packages/core/src/store/probe-store.ts';
import { drainCaptures } from './capture.ts';
import { openProbe } from './probe.ts';
import { reopenShadow } from './shadow-stage.ts';
import type { ShadowLayout } from './shadow-stage.ts';
import { freezeShadowSources } from './shadow-source.ts';

const route = { provider:'synthetic',model:'t25-capture-v1',route:'local-counting',authNamespace:'synthetic',capability:'standard' as const };
const budget = { ...DEFAULT_BUDGET,contextLimit:32000,maxModelAttempts:12,maxTotalTokens:180000,maxToolCalls:12 };
const done = (value: unknown): ModelReply => ({ text:JSON.stringify(value),calls:[],stop:'end' });
const gap = (reason: string) => done({ result:'evidence-gap',evidence:[],reason });

// This deterministic test model receives only the same neutral request a transport would receive.
function respond(request: NeutralRequest, selected: ReadonlyMap<string,string>): ModelReply {
  const input = JSON.parse(request.p3.messages[0]!.content);
  if (request.p3.intent.step === 'proposer') {
    const first = input[0];
    return done(first?.role === 'user' && /^Decision: /.test(first.text) ? { type:'decision',content:first.text } : null);
  }
  if (request.p3.intent.step !== 'verifier') return gap('comparison-not-observed');
  const claim: string = input.claim.content;
  const results = request.p2.flatMap(turn => turn.results);
  if (!results.length) return { text:'',calls:[{id:'search',name:'source.search',arguments:{query:'Decision:'}}],stop:'tools' };
  const page: CaptureSourcePage = JSON.parse(results[0]!.modelResult);
  if (page.status !== 'ready' || page.truncated || page.coverage.rawEvents !== selected.size
    || !page.results?.length || page.results.some(hit => selected.get(hit.ref.eventId) !== hit.ref.contentHash)) return gap('source-coverage-gap');
  const expanded = results.slice(1).map(item => JSON.parse(item.modelResult) as SourceExcerpt);
  const next = page.results[expanded.length];
  if (next) return { text:'',calls:[{id:`expand-${expanded.length}`,name:'source.expand',arguments:{eventId:next.ref.eventId,offset:next.offset,limit:4096}}],stop:'tools' };
  if (expanded.length !== page.results.length || expanded.some((item,i) => !item.ref || item.truncated || item.offset !== 0
    || item.ref.hash !== page.results[i]!.ref.hash || selected.get(item.ref.eventId) !== sha256(item.text) || item.text !== claim)) return gap('unconfirmed-decision');
  return done({result:'pass',evidence:expanded.map(item => item.ref)});
}

export async function rebuildShadow(layout: ShadowLayout, snapshot: ReturnType<typeof freezeShadowSources>, checkpoint?: (stage:string)=>void) {
  const sandbox = reopenShadow(layout,snapshot.snapshotDigest,snapshot.mappingPolicyDigest);
  const current = freezeShadowSources(layout.source);
  check(current.snapshotDigest === snapshot.snapshotDigest && current.mappingPolicyDigest === snapshot.mappingPolicyDigest
    && JSON.stringify(current.entries) === JSON.stringify(snapshot.entries), 'shadow-frozen-source-mismatch');
  const probe = openProbe(sandbox,undefined,undefined,undefined,undefined,true);
  try {
    const refs: SourceAck[] = current.entries.map(entry => {
      const ref = probe.archive.append(entry.eventId,entry.text); checkpoint?.('source-ack'); return ref;
    });
    const selected = new Map(refs.map(ref => [ref.eventId,ref.contentHash]));
    const jobs: CaptureJob[] = [];
    const searchPages: {jobId:string;rawEvents:number;returned:number;truncated:boolean;hash:string}[] = [];
    for (const [i,entry] of current.entries.entries()) {
      const ref = refs[i]!;
      const job = probe.store.queueRebuildCapture(probe.activity,{ ...entry,snapshotDigest:current.snapshotDigest,
        contentHash:sha256(entry.text),mappingPolicyDigest:current.mappingPolicyDigest },ref,[ref,...refs.filter(other => other !== ref)]);
      checkpoint?.('job');
      if (job.stage === 'complete') { jobs.push(job); continue; }
      const [result] = await drainCaptures(probe,{batch:1,jobId:job.jobId,budget,deadlineMs:4000,
        config:{proposer:[route],verifier:[route]},adapterVersion:'capture-counting@1',host:{
          recoverInfo() {
            if (checkpoint && probe.store.readCaptureJob(probe.activity,job.jobId).record?.verification === 'unverified') checkpoint('candidate');
            return true;
          },
          async *stream(request,_signal,authorize) {
            checkpoint?.('assembly'); const attempt = authorize(request.payload); checkpoint?.('started');
            probe.transport.send(request.payload,attempt);
            const body:NeutralRequest = JSON.parse(request.payload);
            for (const item of body.p2.flatMap(turn=>turn.results).filter(item=>item.callId === 'search')) {
              const page:CaptureSourcePage = JSON.parse(item.modelResult), hash = sha256(item.modelResult);
              if (!searchPages.some(p=>p.jobId === job.jobId && p.hash === hash)) searchPages.push({jobId:job.jobId,rawEvents:page.coverage.rawEvents,returned:page.results.length,truncated:page.truncated,hash});
            }
            yield {kind:'complete',reply:respond(body,selected)};
          },
        }});
      check(result, 'shadow-job-unavailable'); jobs.push(result);
      // Verification, automatic promotion and response settlement share the Core transaction.
      if (result.record?.verification === 'verified') checkpoint?.('verification');
      if (result.record?.lifecycle === 'active') checkpoint?.('activation');
      if (result.stage !== 'complete') break; // never run past an unreconciled send/lease
    }
    while (probe.store.drainSearchProjection(probe.activity).length) { /* bounded batches until current */ }
    checkpoint?.('projection');
    return { jobs,searchPages,search:probe.store.searchMemories(probe.activity,{query:'Juniper',byteBudget:4096}) };
  } finally { probe.close(); }
}
