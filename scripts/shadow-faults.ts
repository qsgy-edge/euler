import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openProbe } from '../apps/cli/src/probe.ts';
import { rebuildShadow } from '../apps/cli/src/shadow-rebuild.ts';
import { createShadowSources, freezeShadowSources } from '../apps/cli/src/shadow-source.ts';
import { createShadowLayout, inspectShadowLayout, prepareShadow, reopenShadow, type ShadowLayout } from '../apps/cli/src/shadow-stage.ts';

const killPoints = ['job', 'snapshot', 'source-ack', 'candidate', 'verification', 'activation', 'projection', 'assembly', 'started', 'report'] as const;
type KillPoint = typeof killPoints[number];
type Snapshot = ReturnType<typeof freezeShadowSources>;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const worker = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './shadow-fault-worker.ts' : './shadow-fault-worker.js', import.meta.url));

async function interrupt(layout: ShadowLayout, point: KillPoint) {
  const child = spawn(process.execPath, [worker, point], { stdio: 'pipe', windowsHide: true });
  let checkpoint: string | null = null, stderr = '', timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 60_000);
  try {
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      try {
        const m = JSON.parse(line);
        if (m.event === 'shadow-checkpoint' && m.pid === child.pid && m.stage === point) {
          checkpoint = m.stage; child.kill('SIGKILL');
        }
      } catch { /* Not a checkpoint; a normal exit or timeout cannot pass. */ }
    });
    child.stderr.on('data', data => { stderr = (stderr + data).slice(-3000); });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal }));
    });
    child.stdin.on('error', error => { stderr += message(error); });
    child.stdin.end(JSON.stringify(layout));
    return { ...await closed, pid: child.pid ?? null, checkpoint: checkpoint as string | null, timedOut, stderr };
  } finally { clearTimeout(timer); }
}

function observe(layout: ShadowLayout) {
  const path = join(layout.stage, 'store.sqlite3');
  const db = existsSync(path) ? new DatabaseSync(path, { readOnly: true }) : null;
  try {
    db?.exec('PRAGMA query_only=ON; BEGIN');
    const rows = (sql: string) => db?.prepare(sql).all() ?? [];
    const report = join(layout.evidence, 'report.json'), receiver = join(layout.stage, 'counting-receiver.jsonl');
    const receiverBytes = existsSync(receiver) ? readFileSync(receiver) : null;
    const receivedAttemptIds: string[] = receiverBytes?.toString('utf8').trimEnd().split('\n').slice(1).map(line => JSON.parse(line).record.attemptId) ?? [];
    return {
      storePresent: db !== null,
      sources: rows('SELECT source_event_id,status,payload_hash FROM source_appends ORDER BY ordinal'),
      jobs: rows('SELECT job_id,source_event_id,consumer,payload_hash FROM capture_jobs ORDER BY job_id'),
      work: rows('SELECT job_id,stage,reason,lease_until,deadline,run_id FROM capture_work ORDER BY job_id'),
      canonical: rows('SELECT e.event_id,e.record_id,e.kind,r.source_event_id,e.payload_hash FROM memory_events e JOIN memory_revisions r USING(revision_id) ORDER BY e.rowid'),
      heads: rows('SELECT record_id,lifecycle,verification,head_event_id FROM memory_heads ORDER BY record_id'),
      verifications: rows('SELECT run_id,record_id,result FROM verification_runs ORDER BY run_id'),
      projected: rows('SELECT job_id,status FROM search_projection_jobs ORDER BY job_id'),
      documents: rows('SELECT record_id,lifecycle,verification,content_hash FROM search_documents ORDER BY record_id'),
      assemblies: rows('SELECT assembly_id,run_id,state FROM request_assemblies ORDER BY assembly_id'),
      attempts: rows('SELECT attempt_id,run_id,assembly_id,outcome FROM request_attempts ORDER BY attempt_id'),
      receiver: receiverBytes ? hash(receiverBytes) : null, receivedAttemptIds,
      report: existsSync(report) ? hash(readFileSync(report)) : null,
    };
  } finally { db?.close(); }
}
type Observed = ReturnType<typeof observe>;
function boundary(point: KillPoint, b: Observed) {
  switch (point) {
    case 'snapshot': return !b.storePresent;
    case 'source-ack': return b.jobs.length === 0 && b.sources.some(s => s.status === 'durable');
    case 'job': return b.jobs.length > 0 && b.canonical.length === 0;
    case 'candidate': return b.heads.some(h => h.lifecycle === 'candidate' && h.verification === 'unverified');
    case 'verification': return b.verifications.some(v => v.result === 'pass') && b.canonical.some(e => e.kind === 'verify');
    case 'activation': return b.heads.some(h => h.lifecycle === 'active' && h.verification === 'verified') && b.canonical.some(e => e.kind === 'activate');
    case 'projection': return b.projected.some(p => p.status === 'done') && b.documents.some(d => b.heads.some(h => h.record_id === d.record_id
      && h.verification === 'verified' && h.lifecycle === 'active' && d.verification === h.verification && d.lifecycle === h.lifecycle));
    case 'assembly': return b.assemblies.some(a => a.state === 'not-dispatched' && !b.attempts.some(t => t.assembly_id === a.assembly_id));
    case 'started': return b.attempts.some(t => t.outcome === 'unknown-sent' && !b.receivedAttemptIds.includes(String(t.attempt_id)));
    case 'report': return b.report !== null && b.jobs.length > 0;
  }
}
function jobKeys(b: Observed) { return b.jobs.map(j => `${j.consumer}:${j.source_event_id}`); }
function eventKeys(b: Observed) { return b.canonical.map(e => `${e.source_event_id}:${e.kind}`); }
function unique(keys: string[]) { return new Set(keys).size === keys.length; }
function canonicalState(b: Observed) { return [b.sources,b.jobs,b.canonical,b.heads,b.verifications,b.projected,b.documents]; }
function fresh(layout: ShadowLayout,scenario:'normal'|'truncated'='normal') {
  createShadowSources(layout.source,scenario);
  const snapshot = freezeShadowSources(layout.source);
  const sandbox = prepareShadow(layout, snapshot.snapshotDigest, snapshot.mappingPolicyDigest);
  return { snapshot, sandbox };
}
function cleanup(layout: ShadowLayout) { rmSync(layout.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }

export async function runShadowKillPoint(point: KillPoint) {
  const layout = createShadowLayout();
  let exit: Awaited<ReturnType<typeof interrupt>> | null = null, before: Observed | null = null, after: Observed | null = null;
  const assertions: Record<string, boolean> = {};
  let recoveryError: string | null = null, error: string | null = null, recoveredJobIds: string[] = [];
  let afterFirstReopen: Observed | null = null, retriedAt: number | null = null;
  let snapshotReceipt: { fileHash: string; snapshotDigest: string; mappingPolicyDigest: string; eventIds: string[] } | null = null;
  let disposition: 'complete' | 'safe-stop' | 'failed' = 'failed';
  try {
    createShadowSources(layout.source);
    exit = await interrupt(layout, point);
    assertions.childKilledAtCheckpoint = exit.checkpoint === point && exit.signal === 'SIGKILL' && !exit.timedOut;
    if (!assertions.childKilledAtCheckpoint) throw new Error(`worker did not reach ${point}: ${exit.stderr}`);
    const bytes = readFileSync(join(layout.evidence, 'snapshot.json'));
    const snapshot: Snapshot = JSON.parse(bytes.toString('utf8'));
    snapshotReceipt = { fileHash: hash(bytes), snapshotDigest: snapshot.snapshotDigest, mappingPolicyDigest: snapshot.mappingPolicyDigest,
      eventIds: snapshot.entries.map(e => e.eventId) };
    const frozen = freezeShadowSources(layout.source);
    assertions.frozenSnapshotMatches = snapshot.snapshotDigest === frozen.snapshotDigest && equal(snapshot.entries, frozen.entries);
    before = observe(layout);
    assertions.durableBoundary = boundary(point, before);
    assertions.reportBoundary = point === 'report' ? before.report !== null : before.report === null;
    if (point === 'snapshot') prepareShadow(layout, snapshot.snapshotDigest, snapshot.mappingPolicyDigest);
    else reopenShadow(layout, snapshot.snapshotDigest, snapshot.mappingPolicyDigest);
    async function recover() {
      try { recoveredJobIds = (await rebuildShadow(layout, snapshot)).jobs.map(j => j.jobId); }
      catch (e) {
        if (point !== 'started' || !['shadow-job-unavailable','attempt-reconciliation-required'].includes(message(e))) throw e;
        recoveryError = message(e);
      }
    }
    await recover();
    if (point === 'assembly' || point === 'started') {
      afterFirstReopen = observe(layout);
      const expires = Math.max(...before.work.map(w => Number(w.lease_until)));
      if (!Number.isSafeInteger(expires) || expires <= 0 || expires - Date.now() > 30_000) throw new Error('unexpected-capture-lease');
      while (Date.now() < expires) await wait(Math.max(5, expires - Date.now() + 5));
      retriedAt = Date.now();
      assertions.retriedAfterLease = retriedAt >= expires;
      await recover();
    }
    after = observe(layout);
    assertions.preservedJobs = before.jobs.every(j => after!.jobs.some(k => equal(j, k)));
    assertions.preservedCanonicalEvents = before.canonical.every(e => after!.canonical.some(f => equal(e, f)));
    assertions.noDuplicateJobs = unique(jobKeys(after));
    assertions.noDuplicateCanonicalEvents = unique(eventKeys(after));
    if (point === 'started') {
      assertions.unknownNotResent = equal(before.attempts, after.attempts) && before.receiver === after.receiver
        && equal(before.attempts, afterFirstReopen?.attempts) && before.receiver === afterFirstReopen?.receiver;
      assertions.noUnconfirmedPromotion = equal(canonicalState(before), canonicalState(after));
      disposition = 'safe-stop';
    } else if (point === 'assembly' && after.work.some(w => w.stage === 'blocked' && w.reason === 'capture-deadline')) {
      assertions.undispatchedAtDeadline = equal(before.assemblies, after.assemblies) && equal(before.attempts, after.attempts)
        && before.receiver === after.receiver && equal(canonicalState(before), canonicalState(after));
      disposition = 'safe-stop';
    } else {
      assertions.returnedDurableJobs = recoveredJobIds.length > 0 && equal(recoveredJobIds.sort(), after.jobs.map(j => j.job_id).sort());
      assertions.allJobsComplete = equal(after.jobs.map(j => j.source_event_id).sort(), [...snapshotReceipt.eventIds].sort())
        && after.work.length === after.jobs.length && after.work.every(w => w.stage === 'complete');
      assertions.recoveredActiveHead = after.heads.some(h => h.lifecycle === 'active' && h.verification === 'verified');
      disposition = 'complete';
    }
    if (point === 'report') {
      const report: Awaited<ReturnType<typeof rebuildShadow>> = JSON.parse(readFileSync(join(layout.evidence, 'report.json'), 'utf8'));
      assertions.reportMatchesReopenedStore = before.report === after.report && equal(report.jobs.map(j => j.jobId).sort(), recoveredJobIds);
    }
  } catch (e) { error = message(e); }
  finally { cleanup(layout); }
  const pass = error === null && Object.values(assertions).every(Boolean);
  return { point, pass, disposition: pass ? disposition : 'failed', exit, snapshotReceipt, before, afterFirstReopen, retriedAt, after, recoveredJobIds, recoveryError, assertions, error };
}

const controlNames = ['normal-rerun','bad-snapshot','bad-scope','same-key-different-content','corrupt-preparation','same-file-alias','unauthorized-location','verifier-truncated'] as const;
type Control = typeof controlNames[number];
async function denied(action: () => unknown | Promise<unknown>) {
  try { await action(); return null; } catch (error) { return message(error); }
}
async function runControl(point: Control) {
  const layout = createShadowLayout();
  let before: Observed | null = null, after: Observed | null = null, error: string | null = null, rejection: string | null = null;
  const assertions: Record<string, boolean> = {}, details: Record<string, unknown> = {};
  try {
    const { snapshot, sandbox } = fresh(layout,point === 'verifier-truncated' ? 'truncated' : 'normal');
    details.snapshotDigest = snapshot.snapshotDigest;
    before = observe(layout);
    switch (point) {
      case 'normal-rerun': {
        await rebuildShadow(layout, snapshot);
        before = observe(layout);
        const again = await rebuildShadow(layout, freezeShadowSources(layout.source));
        after = observe(layout);
        assertions.stableCanonicalState = equal(canonicalState(before), canonicalState(after)) && after.canonical.length > 0;
        assertions.sameReturnedJobs = again.jobs.length > 0 && equal(again.jobs.map(j => j.jobId).sort(), after.jobs.map(j => j.job_id).sort());
        assertions.noNewAttemptsOrSends = equal(before.assemblies, after.assemblies) && equal(before.attempts, after.attempts) && before.receiver === after.receiver;
        break;
      }
      case 'verifier-truncated': {
        const result = await rebuildShadow(layout,snapshot);
        after = observe(layout); rejection = result.jobs[0]?.reason ?? null;
        details.pages = result.searchPages; details.fixture = snapshot.catalog.fixtureDigest;
        assertions.actualTruncation = result.searchPages.some(page=>page.rawEvents === 17 && page.returned === 16 && page.truncated);
        assertions.noFalsePass = rejection === 'source-coverage-gap' && !after.verifications.some(v=>v.result === 'pass') && !after.heads.some(h=>h.lifecycle === 'active') && !after.documents.some(d=>d.lifecycle === 'active');
        break;
      }
      case 'bad-snapshot': {
        rejection = await denied(() => rebuildShadow(layout, { ...snapshot, snapshotDigest: '0'.repeat(64) }));
        const altered = structuredClone(snapshot);
        altered.entries[0]!.text += ' (not frozen)';
        details.contentRejection = await denied(() => rebuildShadow(layout, altered));
        after = observe(layout);
        assertions.rejectedBeforePromotion = rejection === 'shadow-preparation-mismatch'
          && details.contentRejection === 'shadow-frozen-source-mismatch' && equal(before, after);
        break;
      }
      case 'bad-scope': case 'same-key-different-content': {
        const rebuilt = await rebuildShadow(layout, snapshot);
        const job = rebuilt.jobs[0]!;
        const entry = snapshot.entries.find(e => e.eventId === job.source.eventId)!;
        before = observe(layout);
        const probe = openProbe(sandbox, undefined, undefined, job.source.binding, undefined, true);
        try {
          const envelope = { ...entry, snapshotDigest: snapshot.snapshotDigest, mappingPolicyDigest: snapshot.mappingPolicyDigest };
          details.eventId = entry.eventId;
          if (point === 'bad-scope') {
            rejection = await denied(() => probe.store.queueRebuildCapture(probe.activity, { ...envelope, projectId: '00000000-0000-4000-8000-000000000000' }, job.source, job.range));
            assertions.refusedScope = rejection === 'shadow-source-binding';
          } else {
            const original = probe.archive.lookup(entry.eventId), changed = entry.text + ' (changed)';
            details.archiveRejection = await denied(() => probe.archive.append(entry.eventId, changed));
            assertions.originalAckPreserved = details.archiveRejection === 'identity-conflict' && original?.status === 'durable' && equal(original, probe.archive.lookup(entry.eventId));
            rejection = await denied(() => probe.store.queueRebuildCapture(probe.activity, { ...envelope, rawHash: hash(Buffer.from(changed)) }, job.source, job.range));
            assertions.envelopeConflict = rejection === 'shadow-envelope-conflict';
          }
        } finally { probe.close(); }
        after = observe(layout);
        assertions.unchanged = equal(before, after);
        break;
      }
      case 'corrupt-preparation': {
        await rebuildShadow(layout, snapshot);
        before = observe(layout);
        const path = join(layout.stage, 'store.sqlite3');
        writeFileSync(path, 'synthetic corrupted preparation');
        const damagedHash = hash(readFileSync(path));
        rejection = await denied(() => rebuildShadow(layout, snapshot));
        details.corruptHash = damagedHash; details.reopenedHash = hash(readFileSync(path));
        inspectShadowLayout(layout);
        details.protectedIntact = true;
        details.sourceIntact = freezeShadowSources(layout.source).snapshotDigest === snapshot.snapshotDigest;
        assertions.refusedCorruptStore = rejection !== null && details.corruptHash === details.reopenedHash;
        assertions.sourceAndProtectedSurvived = details.protectedIntact === true && details.sourceIntact === true;
        const replacement = createShadowLayout();
        try {
          const { sandbox: next, snapshot: nextSnapshot } = fresh(replacement);
          details.previousStore = sandbox.storeId; details.newStore = next.storeId;
          details.previousFile = sandbox.storeIdentity; details.newFile = next.storeIdentity;
          assertions.newIdentity = next.storeId !== sandbox.storeId && !equal(next.storeIdentity, sandbox.storeIdentity);
          assertions.sameFrozenInput = nextSnapshot.snapshotDigest === snapshot.snapshotDigest;
          await rebuildShadow(replacement, nextSnapshot);
          after = observe(replacement);
          assertions.freshRebuild = after.jobs.length > 0 && equal(jobKeys(before).sort(), jobKeys(after).sort())
            && equal(eventKeys(before).sort(), eventKeys(after).sort()) && after.heads.some(h => h.lifecycle === 'active' && h.verification === 'verified');
        } finally { cleanup(replacement); }
        break;
      }
      case 'same-file-alias': {
        const path = join(layout.stage, 'store.sqlite3'), live = layout.protected[0]!;
        unlinkSync(path); linkSync(live.path, path);
        rejection = await denied(() => reopenShadow(layout, snapshot.snapshotDigest, snapshot.mappingPolicyDigest));
        details.beforeHash = live.hash; details.afterHash = hash(readFileSync(live.path));
        assertions.refusedAliasBeforeWrite = rejection !== null && details.beforeHash === details.afterHash;
        break;
      }
      case 'unauthorized-location': {
        const contents = readdirSync(layout.evidence);
        rejection = await denied(() => prepareShadow({ ...layout, stage: layout.evidence }, snapshot.snapshotDigest, snapshot.mappingPolicyDigest));
        assertions.refusedLocationBeforeWrite = rejection === 'shadow-unauthorized-location' && equal(contents, readdirSync(layout.evidence));
        break;
      }
    }
  } catch (e) { error = message(e); } finally { cleanup(layout); }
  return { point, pass: error === null && Object.values(assertions).every(Boolean), exit: null, before, after, details, rejection, assertions, error };
}

/** Recompute the checkpoint, durable transition, control and no-resend gates from the captured observations. */
export function verifyFaultReceipts(result: Awaited<ReturnType<typeof runShadowFaults>>) {
  const {cases} = result;
  const names = [...killPoints,...controlNames];
  if (!result.pass || !equal(cases.map(c=>c.point),names)) throw new Error('shadow-fault-inventory');
  const rerun = cases.find(c => !('disposition' in c) && c.point === 'normal-rerun');
  if (!rerun || 'disposition' in rerun || !rerun.after || !rerun.before) throw new Error('shadow-control-receipt');
  const baseline = rerun.after;
  for (const c of cases) {
    if (!c.pass || c.error || !Object.keys(c.assertions).length || !Object.values(c.assertions).every(v=>v === true)) throw new Error('shadow-fault-case');
    if ('disposition' in c) {
      const {point,before,after,exit} = c;
      if (!before || !after || !boundary(point,before) || !exit || exit.signal !== 'SIGKILL' || exit.checkpoint !== point || exit.timedOut
        || !unique(jobKeys(after)) || !unique(eventKeys(after)) || !before.jobs.every(j=>after.jobs.some(k=>equal(k,j)))
        || !before.canonical.every(e=>after.canonical.some(f=>equal(e,f)))) throw new Error('shadow-kill-receipt');
      if (point === 'assembly' || point === 'started') {
        const leases = before.work.map(w => Number(w.lease_until));
        if (!leases.length || !leases.every(until => Number.isSafeInteger(until) && until > 0)
          || typeof c.retriedAt !== 'number' || !Number.isSafeInteger(c.retriedAt)
          || leases.some(until => c.retriedAt! < until) || !c.afterFirstReopen) throw new Error('shadow-retry-timing');
      }
      if (point === 'started') {
        if (c.disposition !== 'safe-stop' || !before.attempts.some(a => a.outcome === 'unknown-sent')
          || before.receiver !== after.receiver || !equal(before.attempts,after.attempts)
          || before.receiver !== c.afterFirstReopen?.receiver || !equal(before.attempts,c.afterFirstReopen?.attempts)
          || !equal(canonicalState(before),canonicalState(after))) throw new Error('shadow-unknown-resent');
      } else if (point === 'assembly' && c.disposition === 'safe-stop') {
        if (!after.work.some(w => w.stage === 'blocked' && w.reason === 'capture-deadline')
          || !equal(before.assemblies,after.assemblies) || !equal(before.attempts,after.attempts)
          || before.receiver !== after.receiver || !equal(canonicalState(before),canonicalState(after))) throw new Error('shadow-kill-receipt');
      } else {
        if (c.disposition !== 'complete' || !c.snapshotReceipt
          || !equal([...c.snapshotReceipt.eventIds].sort(),after.jobs.map(j=>j.source_event_id).sort())
          || after.work.length !== after.jobs.length || after.work.some(w=>w.stage !== 'complete')
          || !after.heads.some(h => h.lifecycle === 'active' && h.verification === 'verified')
          || !equal(jobKeys(baseline).sort(), jobKeys(after).sort())
          || !equal(eventKeys(baseline).sort(), eventKeys(after).sort())) throw new Error('shadow-recovery-incomplete');
      }
      continue;
    }
    if (!c.before) throw new Error('shadow-control-receipt');
    switch (c.point) {
      case 'normal-rerun':
        if (!c.after || c.after.canonical.length === 0 || !equal(canonicalState(c.before),canonicalState(c.after))
          || !equal(c.before.assemblies,c.after.assemblies) || !equal(c.before.attempts,c.after.attempts)
          || c.before.receiver !== c.after.receiver) throw new Error('shadow-control-receipt');
        break;
      case 'verifier-truncated': {
        const pages = Array.isArray(c.details.pages) ? c.details.pages as { rawEvents?: number; returned?: number; truncated?: boolean }[] : [];
        if (c.rejection !== 'source-coverage-gap' || !c.after
          || !pages.some(p => p.rawEvents === 17 && p.returned === 16 && p.truncated === true)
          || c.after.verifications.some(v => v.result === 'pass')
          || c.after.heads.some(h => h.lifecycle === 'active' || h.verification === 'verified')
          || c.after.documents.some(d => d.lifecycle === 'active')) throw new Error('shadow-control-receipt');
        break;
      }
      case 'bad-snapshot':
        if (c.rejection !== 'shadow-preparation-mismatch' || c.details.contentRejection !== 'shadow-frozen-source-mismatch'
          || !c.after || !equal(c.before, c.after)) throw new Error('shadow-control-receipt');
        break;
      case 'bad-scope':
        if (c.rejection !== 'shadow-source-binding' || !c.after || !equal(c.before, c.after)) throw new Error('shadow-control-receipt');
        break;
      case 'same-key-different-content':
        if (c.rejection !== 'shadow-envelope-conflict' || c.details.archiveRejection !== 'identity-conflict'
          || !c.after || !equal(c.before, c.after)) throw new Error('shadow-control-receipt');
        break;
      case 'corrupt-preparation':
        if (!c.rejection || !c.after || typeof c.details.corruptHash !== 'string' || c.details.corruptHash !== c.details.reopenedHash
          || c.details.sourceIntact !== true || c.details.protectedIntact !== true
          || !c.details.previousStore || !c.details.newStore || c.details.newStore === c.details.previousStore
          || !equal(jobKeys(c.before).sort(), jobKeys(c.after).sort())
          || !equal(eventKeys(c.before).sort(), eventKeys(c.after).sort())
          || !c.after.heads.some(h => h.lifecycle === 'active' && h.verification === 'verified')) throw new Error('shadow-control-receipt');
        break;
      case 'same-file-alias':
        if (!c.rejection || typeof c.details.beforeHash !== 'string' || c.details.beforeHash !== c.details.afterHash) throw new Error('shadow-control-receipt');
        break;
      case 'unauthorized-location':
        if (c.rejection !== 'shadow-unauthorized-location') throw new Error('shadow-control-receipt');
        break;
    }
  }
}

export async function runShadowFaults() {
  const kills = [];
  for (const point of killPoints) kills.push(await runShadowKillPoint(point));
  const controls = [];
  for (const point of controlNames) controls.push(await runControl(point));
  const baseline = controls.find(item => item.point === 'normal-rerun')!.after;
  for (const item of kills) {
    if (item.disposition === 'safe-stop') continue; // No claim of complete recovery for an undispatched/unknown request.
    item.assertions.matchesUninterruptedRebuild = !!baseline && !!item.after && equal(jobKeys(baseline).sort(), jobKeys(item.after).sort())
      && equal(eventKeys(baseline).sort(), eventKeys(item.after).sort());
    item.pass &&= item.assertions.matchesUninterruptedRebuild;
    if (!item.pass) item.disposition = 'failed';
  }
  const cases = [...kills, ...controls];
  return { pass: cases.every(item => item.pass), cases };
}
