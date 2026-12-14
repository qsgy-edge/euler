import { randomUUID } from 'node:crypto';
import { closeSync, ftruncateSync, fsyncSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DEFAULT_BUDGET, OWNER_MEMORY_FORMS, check, encodeOwnerAgreement, isOwnerAgreement, isOwnerDecline, isUntypedRemember,
  parseMemoryProposal, parseOwnerAgreement, parseOwnerStatement, sameFile, sha256, uuid } from '@euler/core';
import type { ActivationBatch, HostInfo, MemoryRecord, MemoryScope, ProbeBudget, PurgeCarrierSelection, PurgeLineAck, PurgeLinePlan, RememberResult, SourceAck } from '@euler/core';
import { appendDurably, preparePurgeLines, purgeLines } from './archive.ts';
import { killPoint } from './kill-point.ts';
import { scheduleCaptures } from './capture.ts';
import { openProbe } from './probe.ts';
import { CORRECTION_SCENARIOS, CorrectionHost } from './memory-correction.ts';
import type { CorrectionInput } from '@euler/core';
import { OWNER_INFO_FILE } from './sandbox.ts';
import type { Sandbox } from './sandbox.ts';

const emit = (event: string, data: Record<string, unknown> = {}) => process.stdout.write(JSON.stringify({ ...data, event }) + '\n');
// A synthetic owner session asks several local questions; still far below validation limits.
export const OWNER_BUDGET: ProbeBudget = { ...DEFAULT_BUDGET, maxModelAttempts: 8, maxTotalTokens: 65536, wallClockMs: 600000 };
const OWNER_INFO_MAX_BYTES = 4_194_304;
const NOTICE_CHARS = 200;

interface OwnerInfoRecord {
  schema: 'owner-info-entry@1'; entryId: string; kind: 'memory-activation'; batchId: string; digest: string;
  scope: MemoryScope; memberCount: number; payload: string; writtenAt: string;
}
export interface OwnerInfoEntry { record: OwnerInfoRecord; entryHash: string }

/**
 * The CLI owner-facing Info carrier: an append-only, fsynced JSONL entry per frozen
 * activation batch. It is a replayable Host presentation, never model context, and
 * the Store's host_info_batches row stays the authority for delivery/read state.
 */
export class OwnerInfoLog {
  readonly #sandbox: Sandbox;
  readonly #path: string;
  readonly #gate: <T>(action: () => T) => T;
  readonly #verifyPrefix: (entries: OwnerInfoEntry[]) => void;
  constructor(sandbox: Sandbox, gate: <T>(action: () => T) => T, verifyPrefix: (entries: OwnerInfoEntry[]) => void) {
    this.#verifyPrefix = verifyPrefix;
    check(sandbox.ownerInfoIdentity, 'owner-info-unavailable');
    this.#gate = gate;
    this.#sandbox = sandbox;
    this.#path = join(sandbox.root, OWNER_INFO_FILE);
    this.entries();
  }
  get path(): string { return this.#path; }

  entries(): OwnerInfoEntry[] { return this.#gate(() => this.#entries()); }

  #entries(): OwnerInfoEntry[] {
    sameFile(this.#path, this.#sandbox.ownerInfoIdentity!);
    const bytes = readFileSync(this.#path);
    check(bytes.length <= OWNER_INFO_MAX_BYTES, 'owner-info-evidence-gap');
    const end = bytes.lastIndexOf(10) + 1;
    check(end > 0, 'owner-info-evidence-gap');
    const prefix = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end));
    const entries = this.#parse(prefix);
    if (end !== bytes.length) {
      // Discard ONLY an unacknowledged torn tail, under the admission write lock.
      // If truncation would remove any delivered identity, this is corruption, not a retry.
      this.#verifyPrefix(entries);
      const fd = openSync(this.#path, 'r+');
      try { ftruncateSync(fd, end); fsyncSync(fd); } finally { closeSync(fd); }
      sameFile(this.#path, this.#sandbox.ownerInfoIdentity!);
      check(readFileSync(this.#path).equals(bytes.subarray(0, end)), 'owner-info-ack-failed');
    }
    return entries;
  }

  #parse(bytes: string): OwnerInfoEntry[] {
    const lines = bytes.slice(0, -1).split('\n');
    const header = JSON.parse(lines.shift()!);
    check(header?.schema === 'owner-info@1' && header.storeId === this.#sandbox.storeId, 'owner-info-evidence-gap');
    const batches = new Set<string>();
    return lines.filter(line => !/^ +$/.test(line)).map(line => {
      const record = JSON.parse(line) as OwnerInfoRecord;
      check(record.schema === 'owner-info-entry@1' && record.kind === 'memory-activation' && sha256(record.payload) === record.digest
        && line === JSON.stringify(record) && !batches.has(record.batchId), 'owner-info-evidence-gap');
      uuid(record.entryId); uuid(record.batchId);
      batches.add(record.batchId);
      return { record, entryHash: sha256(line) };
    });
  }

  preparePurge(selection: PurgeCarrierSelection): PurgeLinePlan {
    return this.#gate(() => {
      this.#entries();
      check(selection.role === 'owner-info' && selection.file.path === this.#path, 'purge-info-owner-mismatch');
      return preparePurgeLines(selection, entry => entry.entryId);
    });
  }

  purge(selection: PurgeCarrierSelection, plan: PurgeLinePlan): PurgeLineAck {
    return this.#gate(() => {
      check(selection.role === 'owner-info' && selection.file.path === this.#path, 'purge-info-owner-mismatch');
      sameFile(this.#sandbox.root, this.#sandbox.rootIdentity);
      sameFile(this.#path, this.#sandbox.ownerInfoIdentity!);
      const ack = purgeLines(selection, plan);
      this.#entries();
      return ack;
    });
  }

  /** Idempotent by batch: a surviving entry from an interrupted delivery is reused, never duplicated. */
  append(batch: ActivationBatch): OwnerInfoEntry {
    return this.#gate(() => this.#append(batch));
  }

  #append(batch: ActivationBatch): OwnerInfoEntry {
    const existing = this.#entries().find(entry => entry.record.batchId === batch.batchId);
    if (existing) {
      check(existing.record.digest === batch.digest, 'owner-info-conflict');
      // A complete cached line is not proof that an earlier fsync succeeded.
      const fd = openSync(this.#path, 'r+');
      try { fsyncSync(fd); } finally { closeSync(fd); }
      const recovered = this.#entries().find(entry => entry.record.entryId === existing.record.entryId);
      check(recovered?.entryHash === existing.entryHash, 'owner-info-ack-failed');
      return recovered;
    }
    check(sha256(batch.payload) === batch.digest, 'owner-info-evidence-gap');
    const record: OwnerInfoRecord = { schema: 'owner-info-entry@1', entryId: randomUUID(), kind: 'memory-activation',
      batchId: batch.batchId, digest: batch.digest, scope: batch.scope, memberCount: batch.events.length,
      payload: batch.payload, writtenAt: new Date().toISOString() };
    // The cap is checked before writing, so a rejected append never makes the carrier unreadable.
    appendDurably(this.#path, JSON.stringify(record) + '\n', OWNER_INFO_MAX_BYTES, 'owner-info');
    const durable = this.entries().find(entry => entry.record.entryId === record.entryId);
    check(durable, 'owner-info-ack-failed');
    return durable;
  }
}

export function openOwnerInfo(sandbox: Sandbox, probe: ReturnType<typeof openProbe>): OwnerInfoLog | null {
  try { return new OwnerInfoLog(sandbox, action => probe.store.withActivity(probe.activity, action),
    entries => probe.store.assertHostInfoCarrier(probe.activity, entries.map(entry => ({
      batchId: entry.record.batchId, digest: entry.record.digest, entryId: entry.record.entryId, entryHash: entry.entryHash })))); }
  catch (error) { emit('owner-info-unavailable', { level: 'warning', reason: (error as Error).message }); return null; }
}

export const OWNER_SCENARIOS = ['success', 'crash-before-activation-commit', 'crash-after-activation-commit', 'crash-before-info-append',
  'crash-after-info-append', 'crash-after-info-delivery', 'crash-before-info-read', 'crash-after-info-read'] as const;
export type OwnerScenario = typeof OWNER_SCENARIOS[number];

// Every remember-result carries the same fields; store-backed ones fill the record fields.
function report(via: 'live' | 'backfill', status: string, level: 'info' | 'warning' | 'error', fields: Record<string, unknown>): void {
  emit('remember-result', { via, status, stage: null, reason: null, level, info: 'not-applicable', input: null, recordId: null,
    type: null, content: null, batchId: null, range: null, verifier: null, ...fields });
}
const snapshot = (record: MemoryRecord) => structuredClone(record);
const counts = (rows: HostInfo[]) => ({ pending: rows.filter(row => row.delivery === 'pending').length,
  unread: rows.filter(row => row.read === 'unread').length });

// Short, non-authoritative notice; the durable owner entry and the expand view carry the full manifest.
function notice(batch: ActivationBatch) {
  return batch.events.map(event => {
    const chars = Array.from(event.after.content);
    return { eventId: event.eventId, recordId: event.recordId, type: event.after.type, lifecycle: event.after.lifecycle,
      content: chars.slice(0, NOTICE_CHARS).join(''), truncated: chars.length > NOTICE_CHARS };
  });
}

export class OwnerMemoryHost {
  readonly probe: ReturnType<typeof openProbe>;
  readonly log: OwnerInfoLog | null;
  readonly #scenario: OwnerScenario;
  readonly #noActiveProject: boolean;
  constructor(probe: ReturnType<typeof openProbe>, log: OwnerInfoLog | null, scenario: OwnerScenario, noActiveProject: boolean) {
    this.probe = probe; this.log = log; this.#scenario = scenario; this.#noActiveProject = noActiveProject;
  }
  #kill(point: OwnerScenario): void {
    if (this.#scenario === point) killPoint('owner-checkpoint', point, 10000);
  }

  /**
   * Registers and presents every pending Info batch. It never throws: a failure after the
   * canonical commit is reported as a known outcome and the batch stays pending for recovery.
   */
  deliver(): boolean {
    const { store, activity } = this.probe;
    for (;;) {
      let pending: HostInfo[], more: boolean;
      try { this.log?.entries(); ({ pending, more } = store.registerHostInfo(activity)); }
      catch (error) {
        emit('info-error', { level: 'error', batchId: null, delivery: 'pending-redelivery', reason: (error as Error).message });
        return false;
      }
      if (!this.log) return !more && store.listHostInfo(activity).length === 0;
      for (const info of pending) {
        this.#kill('crash-before-info-append');
        let batch: ActivationBatch, entry: OwnerInfoEntry;
        try {
          // Serialize across Hosts using the existing BEGIN IMMEDIATE admission fence.
          // Recheck after taking it: another process may already have delivered this batch.
          const result = store.withActivity(activity, () => {
            const current = store.readHostInfo(activity, info.batchId).info;
            const frozen = store.readActivationBatch(activity, info.batchId);
            if (current.delivery === 'delivered') {
              this.#verifyEntry(current);
              return null;
            }
            const appended = this.log!.append(frozen);
            this.#kill('crash-after-info-append');
            store.recordHostInfoDelivery(activity, { batchId: info.batchId, digest: info.digest,
              entryId: appended.record.entryId, entryHash: appended.entryHash });
            return { batch: frozen, entry: appended };
          });
          if (!result) continue;
          ({ batch, entry } = result);
        } catch (error) {
          emit('info-error', { level: 'error', batchId: info.batchId, delivery: 'pending-redelivery', reason: (error as Error).message });
          return false;
        }
        this.#kill('crash-after-info-delivery');
        emit('info-notice', { level: 'info', authoritative: false, batchId: info.batchId, digest: info.digest, memberCount: info.memberCount,
          delivery: 'delivered', read: info.read, entryId: entry.record.entryId, members: notice(batch) });
      }
      if (!more) {
        try {
          store.withActivity(activity, () => {
            for (const info of store.listHostInfo(activity)) {
              check(info.delivery === 'delivered', 'owner-info-recovery-required');
              this.#verifyEntry(info);
            }
          });
          return true;
        } catch (error) {
          emit('info-error', { level: 'error', batchId: null, delivery: 'evidence-gap', reason: (error as Error).message });
          return false;
        }
      }
    }
  }

  #verifyEntry(info: HostInfo): void {
    const entry = this.log?.entries().find(item => item.record.batchId === info.batchId);
    check(entry && entry.record.entryId === info.entryId && entry.entryHash === info.entryHash
      && entry.record.digest === info.digest, 'owner-info-evidence-gap');
  }

  #delivered(batchId: string): boolean {
    try { return this.probe.store.listHostInfo(this.probe.activity).some(item => item.batchId === batchId && item.delivery === 'delivered'); }
    catch { return false; }
  }

  feedback(recordId: string, expectedHead: string, kind: string): void {
    check(['helpful','wrong','stale','safety'].includes(kind), 'invalid-memory-feedback');
    const { store, activity, archive } = this.probe;
    const current = store.readMemory(activity, recordId);
    check(current.headEventId === expectedHead, 'memory-stale');
    archive.append(randomUUID(), `feedback ${recordId} ${expectedHead} ${kind}`, 'user');
    const input = archive.append(randomUUID(), JSON.stringify({ schema: 'memory-feedback@1',
      kind: kind === 'safety' ? 'safety_violation' : `user_${kind}`, recordId, revisionId: current.revisionId, headEventId: expectedHead }), 'user');
    const result = store.recordMemoryFeedback(activity, recordId, current, input);
    this.drain(); this.deliver();
    emit('memory-feedback-result', { level: kind === 'helpful' ? 'info' : 'warning', status: result.status, feedbackId: result.feedbackId,
      recordId, headEventId: result.record.headEventId, revisionId: result.record.revisionId,
      lifecycle: result.record.lifecycle, verification: result.record.verification, reason: kind });
  }

  drain(): void {
    try { this.probe.store.drainSearchProjection(this.probe.activity, 128); }
    catch (error) { emit('search-projection-lag', { level: 'warning', reason: (error as Error).message }); }
  }

  remember(input: SourceAck, via: 'live' | 'backfill'): RememberResult | null {
    const { store, activity } = this.probe;
    const request = { input, hostInfo: this.log ? 'durable' as const : 'unavailable' as const,
      ...(this.#noActiveProject ? { noActiveProject: true as const } : {}) };
    let result: RememberResult;
    try {
      this.#completeAgreementInput(this.probe.archive.read(input).text);
      result = via === 'live' && this.#scenario === 'crash-before-activation-commit'
        ? store.withActivity(activity, () => { store.rememberMemory(activity, request); return killPoint('owner-checkpoint', this.#scenario, 10000); })
        : store.rememberMemory(activity, request);
    } catch (error) {
      report(via, 'error', 'error', { committed: false, reason: (error as Error).message, input: input.eventId });
      return null;
    }
    if (via === 'live' && result.status === 'activated') this.#kill('crash-after-activation-commit');
    this.drain();
    let info = 'not-applicable';
    if (result.batchId) {
      const delivered = this.deliver() && this.#delivered(result.batchId);
      info = delivered ? 'delivered' : this.log ? 'pending-redelivery' : 'unavailable';
    }
    if (via === 'live' || result.status === 'activated') {
      report(via, result.status, info === 'pending-redelivery' ? 'error' : result.status === 'blocked' ? 'warning' : 'info', {
        stage: result.stage, reason: result.reason, info, input: result.range.at(-1)!.eventId, recordId: result.record.recordId, type: result.record.type,
        content: result.record.content, batchId: result.batchId, range: result.range.map(ref => ref.eventId),
        verifier: result.verification?.verifier ?? null });
    }
    return result;
  }

  /** Durable owner events whose capture was lost (for example a crash before commit) are backfilled by source identity. */
  backfill(): void {
    const events = this.probe.archive.events();
    let actionable = 0;
    for (const event of events) {
      if (event.ack.binding.projectId !== this.probe.binding.projectId || event.role !== 'user' || this.probe.store.isCaptureOutput(this.probe.activity, event.ack)) continue;
      if (isUntypedRemember(event.text)) {
        const queued = this.probe.store.queueOwnerCapture(this.probe.activity, event.ack, this.#noActiveProject);
        report('backfill', queued.stage === 'pending' ? 'needs-input' : 'capture-status', queued.stage === 'complete' ? 'info' : 'warning',
          { ...queued, input: event.ack.eventId });
        actionable++;
      } else if (fastLaneInput(event.text)) {
        actionable++;
        this.remember(event.ack, 'backfill');
      }
    }
    emit('owner-backfill', { scanned: events.length, actionable });
  }

  #completeAgreementInput(text: string): void {
    const agreement = parseOwnerAgreement(text);
    if (!agreement?.input) return;
    const { archive, binding } = this.probe;
    check(agreement.input.locator === `cli-jsonl@1/${binding.sessionId}/${agreement.input.eventId}`, 'memory-agreement-evidence-gap');
    archive.append(agreement.input.eventId, agreement.text);
  }

  showInfo(batchId: string): void {
    const { store, activity } = this.probe;
    if (!this.deliver()) { emit('info-view-error', { batchId, reason: 'host-info-recovery-required' }); return; }
    const info = store.listHostInfo(activity).find(item => item.batchId === batchId);
    if (!info) { emit('info-view-error', { batchId, reason: 'host-info-not-found' }); return; }
    if (info.delivery !== 'delivered') { emit('info-view-error', { batchId, reason: 'host-info-not-delivered' }); return; }
    const view = store.readHostInfo(activity, batchId);
    const entry = this.log?.entries().find(item => item.record.batchId === batchId) ?? null;
    check(entry && entry.record.entryId === info.entryId && entry.entryHash === info.entryHash, 'owner-info-evidence-gap');
    // Ticket 14: stable batch/update event IDs, frozen before/after, and query-time canonical state.
    emit('info-view', { batchId, digest: view.info.digest, entryId: entry.record.entryId, members: view.batch.events.map((event, index) => {
      const member = view.members[index]!;
      return { eventId: event.eventId, recordId: event.recordId, outcome: event.kind, before: snapshot(event.before), after: snapshot(event.after),
        current: member.current ? snapshot(member.current) : null, changed: member.changed, unavailable: member.unavailable };
    }) });
    this.#kill('crash-before-info-read');
    const read = store.acknowledgeHostInfo(activity, batchId);
    this.#kill('crash-after-info-read');
    emit('info-read', { batchId, read: read.read, readAt: read.readAt });
  }

  /** Lists without presenting or settling read; registering first keeps committed batches queryable. */
  listInfo(): void {
    const { store, activity } = this.probe;
    while (store.registerHostInfo(activity).more);
    const rows = store.listHostInfo(activity);
    emit('info-list', { ...counts(rows), rows: rows.map(row => ({ batchId: row.batchId, memberCount: row.memberCount, delivery: row.delivery, read: row.read })) });
  }

  handle(raw: string, explicitOnly = false): boolean {
    const line = raw.trim(), { store, activity, archive } = this.probe;
    const id = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
    const explicit = new RegExp(`^(info(?: ${id})?|feedback ${id} ${id} (helpful|wrong|stale|safety)|used ${id}(?: ${id})?|source ${id}(?: [0-9]+)?)$`).test(line);
    if (!explicitOnly || explicit) {
      if (line === 'info') { this.listInfo(); return true; }
      if (line.startsWith('info ')) { this.showInfo(line.slice(5).trim()); return true; }
      if (line.startsWith('feedback ')) {
        const fields = line.split(/\s+/);
        check(fields.length === 4, 'invalid-memory-feedback');
        this.feedback(fields[1]!, fields[2]!, fields[3]!); return true;
      }
      if (line.startsWith('used ')) {
        const fields = line.split(/\s+/);
        check(fields.length === 2 || fields.length === 3, 'invalid-inspect-command');
        emit('memory-used', store.inspectAssembly(activity, fields[1]!, fields[2])); return true;
      }
      if (line.startsWith('source ')) {
        const fields = line.split(/\s+/);
        check(fields.length === 2 || fields.length === 3, 'invalid-source-command');
        const record = store.readMemory(activity, fields[1]!);
        emit('memory-source', { recordId: record.recordId, revisionId: record.revisionId,
          ...store.expandSource(activity, { recordId: record.recordId, offset: Number(fields[2] ?? 0), limit: 4096 }) }); return true;
      }
    }
    const appendOwner = (text: string): SourceAck | null => {
      try { return archive.append(randomUUID(), text); }
      catch (error) { report('live', 'error', 'error', { committed: false, reason: (error as Error).message }); return null; }
    };
    if (parseOwnerStatement(line)) { const ack = appendOwner(raw); if (ack) this.remember(ack, 'live'); return true; }
    if (isUntypedRemember(line)) {
      const ack = appendOwner(raw); if (!ack) return true;
      const queued = store.queueOwnerCapture(activity, ack, this.#noActiveProject);
      report('live', 'needs-input', 'warning', { ...queued, input: ack.eventId, accepted: OWNER_MEMORY_FORMS }); return true;
    }
    if (isOwnerAgreement(line) || isOwnerDecline(line)) {
      const previous = archive.events().findLast(event => !store.isCaptureOutput(activity, event.ack));
      const target = previous?.role === 'assistant' && store.readMemoryProposal(activity, previous.ack) ? previous.ack : null;
      if (!target && explicitOnly) return false;
      const originalId = explicitOnly && target && isOwnerAgreement(line) ? randomUUID() : undefined;
      const agreementInput = originalId ? { eventId: originalId, locator: `cli-jsonl@1/${this.probe.binding.sessionId}/${originalId}` } : undefined;
      const text = target && isOwnerAgreement(line) ? encodeOwnerAgreement(agreementInput ? raw : line, target, agreementInput) : raw;
      const ack = appendOwner(text);
      if (!ack) return true;
      if (!target) report('live', 'not-actionable', 'warning', { reason: 'agreement-target-missing', input: ack.eventId });
      else if (isOwnerDecline(line)) report('live', 'cancelled', 'info', { reason: 'owner-declined', input: ack.eventId, range: [target.eventId] });
      else this.remember(ack, 'live');
      return true;
    }
    return false;
  }

  ask(question: string): void {
    const { store, activity, session } = this.probe;
    if (parseOwnerStatement(question) || isUntypedRemember(question) || isOwnerAgreement(question) || isOwnerDecline(question)) {
      emit('ask-refused', { reason: 'owner-statement-not-question' }); return;
    }
    // Ticket 14: a committed batch whose presentation is missing is recovered before the next dispatch.
    if (!this.deliver()) { emit('ask-refused', { reason: 'host-info-recovery-required' }); return; }
    const boundary = this.#noActiveProject ? { noActiveProject: true as const } : {};
    // Revalidation during search can restore an earlier record. Collect that delta before draining.
    const page = store.searchMemories(activity, { query: question, ...boundary });
    const delta = store.pinnedMemoryDelta(activity, boundary);
    const selected = new Map<string, MemoryRecord>();
    if (page.status === 'ready') {
      for (const hit of page.results) {
        if (hit.exposureMode === 'normal' && hit.applicability === 'applicable') selected.set(hit.record.recordId, hit.record);
      }
    }
    for (const record of delta.records) selected.set(record.recordId, record);
    for (const hit of page.results) if (hit.kind === 'status') emit('memory-warning', { level: 'warning',
      reason: hit.reason, claimRef: hit.claimRef, verification: hit.verification });
    const records = [...selected.values()].slice(0, 16);
    if (!this.deliver()) { emit('ask-refused', { reason: 'host-info-recovery-required' }); return; }
    const turn = session.prepare(randomUUID(), question, records);
    const receipt = session.dispatch(turn);
    emit('ask-result', { searchStatus: page.status, searchReason: page.coverage.reason, pinned: delta.records.map(record => record.recordId),
      selected: records.map(record => record.recordId), receipt, payload: turn.payload });
  }
}

/** Owner events the fast lane acts on: a typed statement or an agreement envelope (a malformed one is an evidence gap). */
function fastLaneInput(text: string): boolean {
  if (parseOwnerStatement(text)) return true;
  try { return Boolean(parseOwnerAgreement(text)); } catch { return true; }
}

export interface RememberOptions { hostInfo: 'durable' | 'unavailable'; noActiveProject: boolean; scenario: string; syntheticProposals: boolean; captureConfig?: string; transportConfig?: string }

export async function runRememberSession(sandbox: Sandbox, options: RememberOptions): Promise<void> {
  check(([...OWNER_SCENARIOS, ...CORRECTION_SCENARIOS] as readonly string[]).includes(options.scenario), 'invalid-owner-scenario');
  const probe = openProbe(sandbox, OWNER_BUDGET, undefined, undefined, undefined, true);
  let host: OwnerMemoryHost;
  const corrections = new CorrectionHost(probe, { scenario: options.scenario, recoverInfo: () => host.deliver(),
    ...(options.transportConfig ? { transportConfig: options.transportConfig } : {}) });
  const lines = createInterface({ input: process.stdin });
  const liveInputs: (CorrectionInput | null)[] = [];
  lines.on('line', text => {
    try { liveInputs.push(corrections.receive(text)); }
    catch (error) { liveInputs.push(null); emit('memory-result', { status: 'error', canonical: 'unchanged', reason: (error as Error).message }); }
  });
  const commands = lines[Symbol.asyncIterator]();
  let capture: ReturnType<typeof scheduleCaptures> | undefined;
  try {
    probe.archive.reconcile();
    const log = options.hostInfo === 'durable' ? openOwnerInfo(sandbox, probe) : null;
    host = new OwnerMemoryHost(probe, log, (OWNER_SCENARIOS as readonly string[]).includes(options.scenario)
      ? options.scenario as OwnerScenario : 'success', options.noActiveProject);
    capture = scheduleCaptures(probe, options.captureConfig, () => { host.drain(); return host.log !== null && host.deliver(); });
    host.backfill();
    host.drain();
    host.deliver();
    await corrections.recover();
    capture.kick();
    emit('remember-ready', { pid: process.pid, hostInfo: log ? 'durable' : 'unavailable', infoPath: log?.path ?? null,
      ...counts(probe.store.listHostInfo(probe.activity)), syntheticProposals: options.syntheticProposals,
      commands: [...OWNER_MEMORY_FORMS, ...(options.syntheticProposals ? ['propose <text>'] : []), '同意', '取消', 'info', 'info <batchId>', 'feedback <recordId> <headEventId> helpful|wrong|stale|safety', 'ask <question>', 'used <assemblyId> [recordId]', 'source <recordId> [offset]', 'inspect <recordId>', 'correct <recordId> <JSON string>', 'forget <recordId>', 'restore <recordId>', 'rollback <batchId> <eventId> [eventId ...]', 'commit <token> <JSON string|forget|restore|rollback>', 'cancel <token>', 'replay <token>', 'model <memory command>', 'stop'] });
    for await (const raw of commands) {
      const live = liveInputs.shift();
      const line = raw.trim();
      try {
        if (live) { await corrections.handle(live, raw); continue; }
        if (line === 'stop') break;
        if (host.handle(raw)) continue;
        if (line.startsWith('ask ')) {
          if (!await corrections.deliver()) { emit('ask-refused', { reason: 'operation-presentation-recovery-required' }); continue; }
          host.ask(line.slice(4).trim()); continue;
        }
        if (line.startsWith('propose ')) {
          // Synthetic stand-in for a model proposal (no real provider in this slice); off unless explicitly enabled.
          if (!options.syntheticProposals) { emit('command-rejected', { reason: 'synthetic-proposals-disabled' }); continue; }
          const text = line.slice(8).replaceAll('\\n', '\n');
          const ack = probe.archive.append(randomUUID(), text, 'assistant');
          emit('assistant-proposal', { synthetic: true, eventId: ack.eventId, actionable: Boolean(parseMemoryProposal(text)) });
          continue;
        }
        emit('command-rejected', { reason: 'owner-memory-command-required', accepted: OWNER_MEMORY_FORMS });
      } catch (error) { emit('command-error', { reason: (error as Error).message }); }
      finally { capture.kick(); }
    }
  } finally { lines.close(); await capture?.close(); probe.close(); }
}

/** Uses the same durable owner carrier after a background batch or during startup recovery. */
export function deliverMemoryInfo(sandbox: Sandbox, probe: ReturnType<typeof openProbe>): boolean {
  const host = new OwnerMemoryHost(probe, openOwnerInfo(sandbox, probe), 'success', false);
  host.drain(); return host.log !== null && host.deliver();
}

export function runInfoDelivery(sandbox: Sandbox): void {
  const probe = openProbe(sandbox, OWNER_BUDGET, undefined, undefined, undefined, true);
  try { deliverMemoryInfo(sandbox, probe); } finally { probe.close(); }
}

/** Queries Info without an agent session; listing never settles unread, opening a batch does. */
export function runInfoQuery(sandbox: Sandbox, batchId?: string): void {
  const probe = openProbe(sandbox, OWNER_BUDGET, undefined, undefined, undefined, true);
  try {
    const host = new OwnerMemoryHost(probe, openOwnerInfo(sandbox, probe), 'success', false);
    if (batchId) host.showInfo(batchId); else host.listInfo();
  } finally { probe.close(); }
}
