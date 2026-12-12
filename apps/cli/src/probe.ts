import { basename, join } from 'node:path';
import { openSync, closeSync, readFileSync, writeSync, fsyncSync } from 'node:fs';
import { API_VERSION, DEFAULT_BUDGET, ProbeSession, ProbeStore, sha256, validateBudget, check, sameFile } from '@euler/core';
import type { Activity, Binding, SourceAck, ExecutionOwner, ProbeBudget, RequestStatus, PurgeCarrierSelection, PurgeLineAck, PurgeLinePlan, RequestRecovery, RequestAttempt, RequestReconciliation } from '@euler/core';
import { CliArchive, preparePurgeLines, purgeLines } from './archive.ts';
import type { ArchiveJournal } from './archive.ts';
import { acquirePreparationWriter,preparationOpen } from './shadow-stage.ts';
import { bindingOf, refreshSandbox, resourcesOf } from './sandbox.ts';
import type { Sandbox } from './sandbox.ts';

export function requestWarning(status: RequestStatus): string | null {
  if (status.recovery) return 'Recovered from snapshot with a gap. This old stream is blocked; start a new session.';
  const unknown = status.attempts.filter(attempt => attempt.outcome === 'unknown-sent');
  if (!unknown.length) return null;
  const risk = 'Unknown delivery: repeating work may duplicate cost or side effects.';
  if (unknown.some(attempt => attempt.adapterVersion === 'session-http@1')) {
    return risk + ' HTTP reconciliation is unavailable. ' + (status.sealed ? '' : 'Seal the old run first. ')
      + 'Only resume in a linked new run if you explicitly accept this risk.';
  }
  return risk + ' Reconcile or explicitly accept this risk for a linked new run.';
}

export class CountingTransport {
  readonly kind = 'local-counting@1';
  readonly #payloads: string[] = [];
  readonly sandbox: Sandbox | undefined;
  constructor(sandbox?: Sandbox) { this.sandbox = sandbox; }
  get count(): number { return this.#payloads.length; }
  get payloads(): readonly string[] { return [...this.#payloads]; }
  #readReceiver(): { bytes: string; records: { attemptId: string | null; runId: string | null; payloadHash: string; byteLength: number }[] } {
    check(this.sandbox, 'receiver-unavailable');
    const path = join(this.sandbox.root, 'counting-receiver.jsonl');
    sameFile(path, this.sandbox.receiverIdentity);
    const bytes = readFileSync(path, 'utf8');
    check(bytes.endsWith('\n'), 'receiver-evidence-gap');
    const lines = bytes.slice(0, -1).split('\n').filter(line => !/^ +$/.test(line)).map(line => JSON.parse(line));
    const header = lines.shift();
    check(header?.schema === 'counting-receiver@1' && header.storeId === this.sandbox.storeId, 'receiver-evidence-gap');
    const records = lines.map(({ record, hash }) => {
      check(record && hash === sha256(JSON.stringify(record)), 'receiver-evidence-gap');
      return record;
    });
    return { bytes, records };
  }
  inspect(): { count: number } { return { count: this.#readReceiver().records.length }; }
  preparePurge(selection: PurgeCarrierSelection): PurgeLinePlan {
    this.#readReceiver();
    check(selection.role === 'receiver' && selection.file.path === join(this.sandbox!.root, 'counting-receiver.jsonl'), 'purge-receiver-owner-mismatch');
    return preparePurgeLines(selection, (entry, index) => String(entry.record.attemptId ?? index));
  }
  purge(selection: PurgeCarrierSelection, plan: PurgeLinePlan): PurgeLineAck {
    check(this.sandbox && selection.role === 'receiver'
      && selection.file.path === join(this.sandbox.root, 'counting-receiver.jsonl'), 'purge-receiver-owner-mismatch');
    sameFile(this.sandbox.root, this.sandbox.rootIdentity);
    sameFile(selection.file.path, this.sandbox.receiverIdentity);
    const ack = purgeLines(selection, plan);
    this.#readReceiver();
    return ack;
  }
  query(attempt: RequestAttempt, legacyCounting = false): RequestReconciliation {
    check([this.kind, API_VERSION, 'capture-counting@1'].includes(attempt.adapterVersion), 'reconciliation-reader-unavailable');
    const { bytes, records } = this.#readReceiver();
    check(records.every(record => record.attemptId !== null), 'receiver-unbound-observation');
    const hits = records.filter(record => record.attemptId === attempt.attemptId);
    check(hits.length <= 1 && hits.every(record => record.runId === attempt.runId
      && record.payloadHash === attempt.payloadHash && record.byteLength === attempt.byteLength), 'receiver-evidence-gap');
    check(attempt.adapterVersion !== API_VERSION || legacyCounting || hits.length === 1, 'reconciliation-reader-unavailable');
    return { attemptId: attempt.attemptId, runId: attempt.runId, payloadHash: attempt.payloadHash,
      byteLength: attempt.byteLength, outcome: hits.length ? 'received' : 'not-received', receiptHash: sha256(bytes) };
  }
  send(payload: string, attempt?: { attemptId: string; runId: string; payloadHash: string; byteLength: number }): { hash: string; byteLength: number; count: number } {
    const hash = sha256(payload), byteLength = Buffer.byteLength(payload);
    check(!attempt || (attempt.payloadHash === hash && attempt.byteLength === byteLength), 'receiver-payload-mismatch');
    if (this.sandbox) {
      this.#readReceiver();
      const record = { attemptId: attempt?.attemptId ?? null, runId: attempt?.runId ?? null, payloadHash: hash, byteLength };
      const fd = openSync(join(this.sandbox.root, 'counting-receiver.jsonl'), 'a');
      try {
        const bytes = Buffer.from(JSON.stringify({ record, hash: sha256(JSON.stringify(record)) }) + '\n');
        check(writeSync(fd, bytes) === bytes.length, 'receiver-short-write');
        fsyncSync(fd);
      } finally { closeSync(fd); }
    }
    this.#payloads.push(payload);
    return { hash, byteLength, count: this.count };
  }
}

export function openProbe(sandbox: Sandbox, budget: ProbeBudget = DEFAULT_BUDGET, registration?: ExecutionOwner | { newOwner: 'job' } | string, selectedBinding?: Binding, recovery?: RequestRecovery, diagnosticsOnly = false) {
  validateBudget(budget);
  sandbox = refreshSandbox(sandbox);
  const release = acquirePreparationWriter(sandbox);
  try { return openRegisteredProbe(sandbox,budget,registration,selectedBinding,recovery,diagnosticsOnly,release); }
  catch(error) { release?.(); throw error; }
}
function openRegisteredProbe(sandbox:Sandbox,budget:ProbeBudget,registration:ExecutionOwner | {newOwner:'job'} | string | undefined,
  selectedBinding:Binding|undefined,recovery:RequestRecovery|undefined,diagnosticsOnly:boolean,release:(()=>void)|undefined) {
  let binding = selectedBinding ?? bindingOf(sandbox);
  let activity: Activity;
  const transport = new CountingTransport(sandbox);
  const queryRequest = (attempt: RequestAttempt, legacyCounting: boolean) => transport.query(attempt, legacyCounting);
  let sourceReader: { key: string; archive: CliArchive } | undefined;
  // Core invokes this reader inside its admission transaction; direct Host reads use the gated archive below.
  const readSource = (input: SourceAck): ReturnType<CliArchive['read']> => {
    const key = JSON.stringify([input.binding, store.sessionSource(input.binding)]);
    if (sourceReader?.key !== key) sourceReader = { key, archive: archiveFor(input.binding, action => action()) };
    return sourceReader.archive.read(input);
  };
  let store = preparationOpen(sandbox,() => new ProbeStore(resourcesOf(sandbox), sandbox.storeId, bindingOf(sandbox), false, readSource, sandbox.appId, queryRequest));
  if (selectedBinding) {
    try {
      const source = store.sessionSource(binding);
      store.close();
      store = preparationOpen(sandbox,() => new ProbeStore({ ...resourcesOf(sandbox), source }, sandbox.storeId, binding, false, readSource, sandbox.appId, queryRequest));
    } catch (error) { try { store.close(); } catch {} throw error; }
  }
  function archiveFor(sourceBinding: Binding, gate: <T>(action: () => T) => T, journal?: ArchiveJournal): CliArchive {
    const source = store.sessionSource(sourceBinding);
    return new CliArchive({ ...sandbox, sourceName: basename(source.path), archiveIdentity: source.identity,
      fixture: { ...sandbox.fixture, ...sourceBinding } }, gate, journal);
  }
  try {
    binding = store.currentBinding(binding.sessionId);
    if (typeof registration === 'string') activity = store.claimChild(registration);
    else if (registration && 'newOwner' in registration) activity = store.registerNewOwner(registration.newOwner);
    else activity = store.register(registration);
    const archive = archiveFor(binding, action => store.withActivity(activity, action), {
      prepare: input => store.prepareSourceAppend(activity, input),
      pending: () => store.sourceAppends(activity),
      acknowledged: eventId => store.sourceAcknowledgement(activity, eventId),
      settle: source => store.settleSourceAppend(activity, source),
      readable: source => store.recoveredSourceReadable(activity, source),
    });
    let session: ProbeSession | undefined = diagnosticsOnly ? undefined
      : new ProbeSession(store, activity, { version: API_VERSION, binding, source: archive, transport }, budget, recovery);
    return { store, activity, archive, transport, binding,
      get session() { return session ??= new ProbeSession(store, activity, { version: API_VERSION, binding, source: archive, transport }, budget, recovery); },
      close: () => { try { session?.close(); } finally { try { store.close(); } finally { release?.(); release = undefined; } } } };
  } catch (error) { store.close(); throw error; }
}
