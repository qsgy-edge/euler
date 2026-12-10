import { randomUUID } from 'node:crypto';
import { check, sameBinding } from '../contracts.ts';
import type { Binding, HostAdapter, SourceAck } from '../contracts.ts';
import type { Activity, MemoryOperationResult, MemoryPresentation, ProbeStore } from '../store/probe-store.ts';
import type { ToolCall } from './agent-state.ts';

export interface CorrectionInput { readonly eventId: string }
export type CorrectionCommand = { kind: 'inspect'; recordId: string }
  | { kind: 'forget'; recordId: string } | { kind: 'restore'; recordId: string }
  | { kind: 'rollback'; batchId: string; eventIds: string[] }
  | { kind: 'correct'; recordId: string; content: string }
  | { kind: 'commit'; token: string; content: string }
  | { kind: 'commit'; token: string; operation: 'forget' | 'restore' | 'rollback' }
  | { kind: 'cancel'; token: string } | { kind: 'replay'; token: string };
export type CorrectionReply = { kind: 'inspect' | 'preview'; presentation: MemoryPresentation }
  | { kind: 'result'; result: MemoryOperationResult; canonical: 'committed' | 'unchanged' | 'unknown';
    verification?: 'queued'; reason?: string }
  | { kind: 'result'; result: { status: 'not_actionable' | 'conflict' | 'no_op' | 'invalid_identity' | 'stale' | 'unavailable' | 'error';
    operationId: null; receiptIds: []; reason: string }; canonical: 'unchanged' | 'unknown' };

const identity = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** A small, explicit input grammar. Open language is a request to restate, never mutation authority. */
export function parseCorrectionCommand(text: string): CorrectionCommand | null {
  if (text.startsWith('model ')) text = text.slice(6);
  const simple = new RegExp(`^(inspect|forget|restore|cancel|replay) (${identity})$`).exec(text.trim());
  if (simple) return simple[1] === 'cancel' || simple[1] === 'replay' ? { kind: simple[1], token: simple[2]! }
    : { kind: simple[1] as 'inspect' | 'forget' | 'restore', recordId: simple[2]! };
  const rollback = new RegExp(`^rollback (${identity})((?: ${identity})+)$`).exec(text.trim());
  if (rollback) return { kind: 'rollback', batchId: rollback[1]!, eventIds: rollback[2]!.trim().split(' ') };
  const approval = new RegExp(`^commit (${identity}) (forget|restore|rollback)$`).exec(text.trim());
  if (approval) return { kind: 'commit', token: approval[1]!, operation: approval[2] as 'forget' | 'restore' | 'rollback' };
  const change = new RegExp(`^(correct|commit) (${identity}) ([\\s\\S]+)$`).exec(text.trim());
  if (change) {
    let content: unknown;
    try { content = JSON.parse(change[3]!); } catch { return null; }
    if (typeof content !== 'string') return null;
    return change[1] === 'correct' ? { kind: 'correct', recordId: change[2]!, content }
      : { kind: 'commit', token: change[2]!, content };
  }
  // The body is isolated before any direction/negation checks.
  const chinese = new RegExp(`^把 (${identity}) 改为「([\\s\\S]*)」$`).exec(text.trim());
  return chinese ? { kind: 'correct', recordId: chinese[1]!, content: chinese[2]! } : null;
}

const deletionDirection = /删除|清除|\b(?:delet(?:e[ds]?|ing)|purg(?:e[ds]?|ing))\b/i;
const irreversibleMarker = /彻底|永久|\b(?:permanent(?:ly)?|irreversibl[ey]|purg(?:e[ds]?|ing))\b/i;
const recoveryDirection = /恢复|撤销|回滚|\b(?:restor(?:e[ds]?|ing)|undo|rollback|roll\s+back)\b/i;
const irreversibleRecovery = /不可恢复|不可撤销|\b(?:cannot|can['’]t|can\s+not)\s+be\s+(?:restored|undone|rolled\s+back)\b/gi;
const negatedIrreversible = /(?:并非|不是|不作|不要|别)\s*(?:(?:隐私|彻底|永久)(?:删除|清除)|彻底|永久|不可恢复|不可撤销)|\b(?:not|never|don['’]t)\s+(?:be\s+)?(?:permanent(?:ly)?|irreversibl[ey]|purg(?:e[ds]?|ing))\b/gi;

export function hasOpposingMemoryDirections(text: string): boolean {
  if (/[?？]/.test(text)) return false;
  const directions = text.replace(negatedIrreversible, ' ');
  const outsideMarker = directions.replace(irreversibleRecovery, '');
  return deletionDirection.test(outsideMarker) && recoveryDirection.test(outsideMarker)
    && (irreversibleMarker.test(directions) || outsideMarker !== directions);
}

export function isLiveMemoryOperation(kind: CorrectionCommand['kind']): boolean {
  return kind === 'correct' || kind === 'forget' || kind === 'restore' || kind === 'rollback';
}

export function matchesMemoryApproval(command: CorrectionCommand | null, presentation: MemoryPresentation): boolean {
  return command?.kind === 'commit' && command.token === presentation.token
    && ('operation' in command ? command.operation === presentation.kind && presentation.content === null
      : presentation.kind === 'correct' && command.content === presentation.content);
}

export const MEMORY_SUMMARY_MAX_BYTES = 2048;
// The fixed 32-member rollback bound fits all whitelisted UUID/revision/state fields.
export const ROLLBACK_SUMMARY_MAX_BYTES = 8192;
/** Versioned model plane: identifiers and terminal state only; never canonical body, source or owner receipt. */
export function memoryOperationSummary(presentation: MemoryPresentation, result: MemoryOperationResult) {
  check(isLiveMemoryOperation(presentation.kind) && result.operationId === presentation.operationId
    && result.status !== 'pending' && result.status !== 'invalid_identity', 'operation-not-settled');
  const selected = presentation.kind === 'rollback' ? presentation.targets : result.current.length ? result.current : result.expected;
  const records = selected.map(expected => {
    const record = presentation.kind === 'rollback' ? result.current.find(record => record.recordId === expected.recordId) : expected;
    return { recordId: expected.recordId, revisionId: record?.revisionId ?? null, revision: record?.revision ?? null,
      lifecycle: record?.lifecycle ?? null, verification: record?.verification ?? null };
  });
  const summary = { schema: 'memory-operation-summary@1', operationId: result.operationId, kind: presentation.kind,
    status: result.status, records, reason: result.reason && /^[a-z][a-z0-9-]{0,80}$/.test(result.reason) ? result.reason
      : result.reason ? 'operation-failed' : null,
    ...(presentation.kind === 'rollback' ? { recordCount: presentation.targets.length } : {}) };
  const maxBytes = presentation.kind === 'rollback' ? ROLLBACK_SUMMARY_MAX_BYTES : MEMORY_SUMMARY_MAX_BYTES;
  check(Buffer.byteLength(JSON.stringify(summary)) <= maxBytes, 'operation-summary-limit');
  return summary;
}

export class MemoryCorrections {
  #store: ProbeStore;
  #activity: Activity;
  #source: HostAdapter['source'];
  readonly #binding: Binding;
  readonly #live = new WeakMap<CorrectionInput, { text: string; source: SourceAck | null; tokens: Set<string> }>();
  readonly #presented = new Set<string>();
  constructor(store: ProbeStore, activity: Activity, source: HostAdapter['source']) {
    this.#store = store; this.#activity = activity; this.#source = source; this.#binding = store.currentBinding();
  }

  /** Reopen the same session without recreating live input or its presentation-time authority. */
  reopen(store: ProbeStore, activity: Activity, source: HostAdapter['source']): void {
    const before = this.#activity;
    const binding = store.currentBinding();
    check(sameBinding({ ...binding, projectId: this.#binding.projectId }, this.#binding) && activity.root.path === before.root.path
      && activity.root.identity.dev === before.root.identity.dev && activity.root.identity.ino === before.root.identity.ino,
    'correction-session-mismatch');
    this.#store = store; this.#activity = activity; this.#source = source;
  }

  /** Snapshot live authority at receipt; a queued prior binding may defer archival until handling. */
  receive(text: string, deferArchive = false): CorrectionInput {
    const eventId = randomUUID();
    const source = deferArchive ? null : this.#source.append(eventId, text);
    const input = Object.freeze({ eventId });
    this.#live.set(input, { text, source, tokens: new Set(this.#presented) });
    return input;
  }

  /** The adapter calls this only after the entire durable presentation has actually been output. */
  presented(presentation: MemoryPresentation): void {
    this.#store.acknowledgeMemoryPresentation(this.#activity, presentation.token, presentation.hash);
    this.#presented.add(presentation.token);
  }

  pending(): MemoryPresentation[] {
    return this.#store.recoverMemoryOperations(this.#activity)
      .filter(item => isLiveMemoryOperation(item.presentation.kind) && item.result.status === 'pending').map(item => item.presentation);
  }

  result(token: string, settled = false): CorrectionReply {
    const result = this.#store.memoryOperationStatus(this.#activity, token);
    if (result.status !== 'invalid_identity' && !isLiveMemoryOperation(this.#store.readMemoryPresentation(this.#activity, token).kind)) {
      return this.#reject('invalid_identity', 'correction-token-required');
    }
    return { kind: 'result', result: settled && result.status !== 'pending' && result.status !== 'invalid_identity'
      ? { ...result, status: 'settled' } : result,
      canonical: result.status === 'committed' ? 'committed' : 'unchanged',
      ...(result.status === 'committed' && this.#store.correctionVerificationQueued(this.#activity, token)
        ? { verification: 'queued' as const } : {}) };
  }

  handle(input: CorrectionInput, intent?: ToolCall): CorrectionReply {
    const live = this.#live.get(input);
    if (!live) return this.#reject('invalid_identity', 'live-input-required');
    const inputSource = live.source ??= this.#source.append(input.eventId, live.text);
    const source = this.#source.read(inputSource);
    check(source.role === 'user' && source.text === live.text, 'live-input-evidence-gap');
    const command = parseCorrectionCommand(live.text);
    if (!command) {
      const request = live.text.startsWith('model ') ? live.text.slice(6) : live.text;
      if (/^(commit|cancel|replay)(?: |$)/.test(request)) return this.#reject('invalid_identity', 'token-and-actual-text-required');
      if (/^(不要|别|do not |don't )/i.test(request.trim())) return this.#reject('no_op', 'owner-declined');
      if (hasOpposingMemoryDirections(request)) {
        return this.#reject('conflict', 'opposing-directions');
      }
      const inquiry = /[?？]/.test(live.text);
      if (!inquiry && /\bpurge\b|隐私清除|彻底清除|永久删除/i.test(request.replace(negatedIrreversible, ' '))) return this.#reject('unavailable', 'purge-maintenance-required');
      if (!inquiry && /^rollback(?: |$)/.test(request)) return this.#reject('invalid_identity', 'batch-and-update-identity-required');
      return this.#reject('not_actionable', 'explicit-correction-command-required');
    }
    if (intent && !this.#matches(command, intent)) return this.#reject('invalid_identity', 'intent-input-mismatch');
    const { kind } = command;
    if (kind === 'replay') return this.result(command.token);
    if (kind === 'inspect') {
      return { kind: 'inspect', presentation: this.#store.inspectMemoryPresentation(this.#activity, [command.recordId]) };
    }
    if (kind === 'correct') {
      const inspected = this.#store.inspectMemoryPresentation(this.#activity, [command.recordId]);
      const before = inspected.targets[0]!;
      if (before.lifecycle === 'tombstoned') return this.#reject('not_actionable', 'tombstoned-not-actionable');
      const normalized = command.content.trim().normalize('NFC');
      if (!normalized || normalized === before.content.trim().normalize('NFC')) return this.#reject('no_op', 'unchanged-content');
      // Leave room for the token and command inside the Host's 64 KiB input limit, including JSON escapes.
      if (Buffer.byteLength(JSON.stringify(command.content)) > 60000) return this.#reject('unavailable', 'correction-content-too-large');
      const presentation = this.#store.withActivity(this.#activity, () => {
        const preview = this.#store.previewMemoryOperation(this.#activity, inspected.token,
          { kind: 'correct', input: inputSource, content: command.content });
        this.#store.registerCorrectionDelivery(this.#activity, preview.token);
        return preview;
      });
      return { kind: 'preview', presentation };
    }
    if (kind === 'forget' || kind === 'restore') {
      const inspected = this.#store.inspectMemoryPresentation(this.#activity, [command.recordId]);
      if (inspected.targets[0]!.lifecycle !== (kind === 'forget' ? 'active' : 'tombstoned')) {
        return this.#reject('not_actionable', 'memory-not-actionable');
      }
      const presentation = this.#store.withActivity(this.#activity, () => {
        const preview = this.#store.previewMemoryOperation(this.#activity, inspected.token, { kind });
        this.#store.registerCorrectionDelivery(this.#activity, preview.token);
        return preview;
      });
      return { kind: 'preview', presentation };
    }
    if (kind === 'rollback') {
      try {
        const presentation = this.#store.withActivity(this.#activity, () => {
          const { batch } = this.#store.readHostInfo(this.#activity, command.batchId);
          check(command.eventIds.length > 0 && command.eventIds.length <= batch.events.length
            && new Set(command.eventIds).size === command.eventIds.length, 'invalid-batch-selection');
          const selected = command.eventIds.map(id => {
            const event = batch.events.find(event => event.eventId === id);
            check(event, 'invalid-batch-selection');
            return event;
          });
          const inspected = this.#store.inspectMemoryPresentation(this.#activity, selected.map(event => event.recordId));
          const preview = this.#store.previewMemoryOperation(this.#activity, inspected.token,
            { kind, batchId: batch.batchId, eventIds: command.eventIds });
          this.#store.registerCorrectionDelivery(this.#activity, preview.token);
          return preview;
        });
        return { kind: 'preview', presentation };
      } catch (error) {
        const reason = (error as Error).message;
        const status = ['host-info-not-found', 'invalid-batch-selection', 'invalid-presentation-targets'].includes(reason) ? 'invalid_identity'
          : ['memory-stale', 'rollback-not-actionable'].includes(reason) ? 'stale' : 'error';
        return this.#reject(status, reason);
      }
    }
    const status = this.#store.memoryOperationStatus(this.#activity, command.token);
    if (status.status !== 'pending') return this.result(command.token, true);
    const presentation = this.#store.readMemoryPresentation(this.#activity, command.token);
    if (!isLiveMemoryOperation(presentation.kind)) return this.#reject('invalid_identity', 'correction-token-required');
    if (kind === 'cancel') {
      const result = this.#store.cancelMemoryOperation(this.#activity, command.token);
      return { kind: 'result', result, canonical: 'unchanged' };
    }
    if (!matchesMemoryApproval(command, presentation)) return this.#reject('invalid_identity', 'submitted-content-mismatch');
    if (!live.tokens.has(command.token)) return this.#reject('unavailable', 'presentation-before-live-input-required');
    // No source scan can create this live capability. A fresh event carries the actual text and opaque token.
    this.#live.delete(input);
    this.#store.withActivity(this.#activity, () => {
      this.#store.recordCorrectionApproval(this.#activity, command.token, inputSource);
      this.#store.commitMemoryOperation(this.#activity, command.token, { reverify: true });
    });
    return this.result(command.token);
  }

  #matches(command: CorrectionCommand, intent: ToolCall): boolean {
    const expected = command.kind === 'inspect' ? { name: 'memory.inspect', arguments: { recordId: command.recordId } }
      : command.kind === 'correct' ? { name: 'memory.preview', arguments: { recordId: command.recordId, content: command.content } }
      : command.kind === 'forget' || command.kind === 'restore'
        ? { name: 'memory.preview', arguments: { recordId: command.recordId, operation: command.kind } }
      : command.kind === 'rollback' ? { name: 'memory.preview', arguments: { operation: 'rollback', batchId: command.batchId, eventIds: command.eventIds } }
      : command.kind === 'commit' ? { name: 'memory.commit', arguments: 'operation' in command
        ? { token: command.token, operation: command.operation } : { token: command.token, content: command.content } }
      : { name: command.kind === 'cancel' ? 'memory.cancel' : 'memory.status', arguments: { token: command.token } };
    return intent.name === expected.name && Object.keys(intent.arguments).sort().join(',') === Object.keys(expected.arguments).sort().join(',')
      && Object.entries(expected.arguments).every(([key, value]) => JSON.stringify(intent.arguments[key]) === JSON.stringify(value));
  }

  #reject(status: 'not_actionable' | 'conflict' | 'no_op' | 'invalid_identity' | 'stale' | 'unavailable' | 'error', reason: string): CorrectionReply {
    return { kind: 'result', result: { status, operationId: null, receiptIds: [], reason }, canonical: 'unchanged' };
  }
}
