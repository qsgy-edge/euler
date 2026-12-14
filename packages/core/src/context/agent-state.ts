import type { RequestContext, RequestStatus } from '../store/request-ledger.ts';
import type { Binding, SourceAck } from '../contracts.ts';
import { check } from '../contracts.ts';
import type { FileAdmission, FileReceipt, FileCapability, FileFailureReason } from './file-contract.ts';
import type { MemoryRetrievalReceipt } from '../store/memory-retrieval.ts';

export const runTerminals = ['completed','needs-input','cancelled','budget-exhausted','deadline','failed','blocked-unknown'] as const;
export type RunTerminal = typeof runTerminals[number];
export interface ModelRoute { provider: string; model: string; route: string; authNamespace: string }
export interface ModelReply { text: string; calls: ToolCall[]; stop: 'end' | 'tools' | 'length' | 'error'; usage?: { input: number; output: number }; modelHash?: string }
export interface ToolCall { id: string; name: string; arguments: Record<string, unknown> }
export interface ToolResult {
  callId: string; executionState: 'not_started' | 'started' | 'unknown';
  outcome: 'success' | 'failure' | 'cancelled' | 'timeout' | 'unavailable' | 'unknown';
  argumentsHash: string; errorClass: string | null; source: SourceAck; file?: FileReceipt; retrieval?: MemoryRetrievalReceipt;
}
export interface ToolFact { callId: string; name: string; argumentsHash: string; attemptId: string | null; started: boolean; result: ToolResult | null }
export type AgentEvent =
  | { kind: 'opened'; route: ModelRoute; files?: FileCapability; discoveryGrantId?: string; guidanceRunId?: string }
  | { kind: 'source-access'; sourceEventId: string; binding: Binding; discoveryGrantId: string | null; sourceGrantIds?: string[] }
  | { kind: 'window-opened'; windowId: string; previousWindowId: string | null; firstResponse: number; reason: 'initial' | 'pressure' | 'explicit'; recovery: SourceAck[];
      compartments?: { jobId: string; source: SourceAck }[]; compartmentGaps?: { jobId: string; reason: string }[] }
  | ({ kind: 'cache-epoch-opened' } & RequestContext)
  | { kind: 'cache-epoch-invalidated'; cacheEpoch: string; reason: string }
  | { kind: 'input'; source: SourceAck; mode: 'steer' | 'follow-up' | 'queue' }
  | { kind: 'admitted'; eventIds: string[] }
  | { kind: 'bound'; assemblyId: string; eventIds: string[] }
  | { kind: 'response'; attemptId: string; source: SourceAck; stop?: ModelReply['stop']; calls: { callId: string; name: string; argumentsHash: string }[] }
  | { kind: 'project-rule'; source: SourceAck; callId: string; argumentsHash: string }
  | { kind: 'file-prepared'; admission: FileAdmission }
  | { kind: 'file-approved'; callId: string; presentationId: string; source: SourceAck }
  | ({ kind: 'file-reconciled'; callId: string; source: SourceAck } & ({ receipt: FileReceipt; failureReason?: never } | { failureReason: FileFailureReason; receipt?: never }))
  | { kind: 'tool-started'; callId: string }
  | { kind: 'tool-result'; result: ToolResult }
  | { kind: 'terminal'; terminal: RunTerminal };
export interface AgentStatus {
  terminal: RunTerminal | null;
  attempts: number;
  discoveryGrantId: string | null;
  guidanceRunId: string | null;
  windows: Extract<AgentEvent, { kind: 'window-opened' }>[];
  cacheEpoch: RequestContext | null;
  invalidEpochs: string[];
  inputs: { source: SourceAck; mode: 'steer' | 'follow-up' | 'queue'; state: 'received' | 'admitted-to-loop' | 'bound-to-assembly' }[];
  tools: ToolFact[];
  files: { admission: FileAdmission; approved: boolean; approvalSource?: SourceAck; reconciled?: FileReceipt; failureReason?: FileFailureReason }[];
  responses: { attemptId: string; source: SourceAck }[];
}
export function responseInputIds(ledger: RequestStatus, attemptId: string): string[] {
  const attempt = ledger.attempts.find(item => item.attemptId === attemptId);
  check(attempt, 'response-assembly-gap');
  const bound = ledger.events.filter(event => event.kind === 'agent/event@v1')
    .map(event => JSON.parse(event.payload).event as AgentEvent)
    .find(event => event.kind === 'bound' && event.assemblyId === attempt.assemblyId);
  check(bound?.kind === 'bound', 'response-assembly-gap');
  return bound.eventIds;
}

export function replayAgent(events: AgentEvent[], attempts: readonly { attemptId: string; outcome: string }[]): AgentStatus {
  const state: AgentStatus = { terminal: null, attempts: attempts.length, discoveryGrantId: null, guidanceRunId: null, windows: [], cacheEpoch: null, invalidEpochs: [], inputs: [], responses: [], tools: [], files: [] };
  check(events[0]?.kind === 'opened', 'agent-evidence-gap');
  let finalReply = false;
  for (const [index, event] of events.entries()) {
    check(!state.terminal || event.kind === 'file-reconciled' || event.kind === 'source-access', 'agent-event-after-terminal');
    switch (event.kind) {
      case 'opened':
        check(index === 0, 'agent-evidence-gap'); state.discoveryGrantId = event.discoveryGrantId ?? null;
        state.guidanceRunId = event.guidanceRunId ?? null; break;
      case 'source-access':
        check(event.discoveryGrantId === state.discoveryGrantId
          && (event.discoveryGrantId !== null || Boolean(event.sourceGrantIds?.length)), 'source-access-mismatch'); break;
      case 'window-opened':
        check(!state.windows.some(window => window.windowId === event.windowId)
          && event.previousWindowId === (state.windows.at(-1)?.windowId ?? null)
          && event.firstResponse >= 0 && event.firstResponse <= state.responses.length
          && state.tools.every(tool => tool.result), 'window-boundary-invalid');
        state.windows.push(event); break;
      case 'cache-epoch-opened':
        check(!state.cacheEpoch && !state.invalidEpochs.includes(event.cacheEpoch)
          && event.windowId === state.windows.at(-1)?.windowId
          && (event.discoveryGrantId ?? null) === state.discoveryGrantId
          && (event.guidanceRunId ?? null) === state.guidanceRunId, 'cache-epoch-invalid');
        state.cacheEpoch = { windowId: event.windowId, cacheEpoch: event.cacheEpoch, prefixHash: event.prefixHash, operationHash: event.operationHash,
          ...(event.policyVersion !== undefined ? { policyVersion: event.policyVersion, policyContentHash: event.policyContentHash } : {}),
          ...(event.guidanceRunId ? { guidanceRunId: event.guidanceRunId } : {}),
          ...(event.discoveryGrantId ? { discoveryGrantId: event.discoveryGrantId } : {}) }; break;
      case 'cache-epoch-invalidated':
        check(state.cacheEpoch?.cacheEpoch === event.cacheEpoch, 'cache-epoch-invalid');
        state.invalidEpochs.push(event.cacheEpoch); state.cacheEpoch = null; break;
      case 'input':
        check(!state.inputs.some(input => input.source.eventId === event.source.eventId), 'input-already-received');
        state.inputs.push({ source: event.source, mode: event.mode, state: 'received' }); break;
      case 'admitted': case 'bound':
        for (const id of event.eventIds) {
          const input = state.inputs.find(input => input.source.eventId === id);
          check(input?.mode === 'steer' && input.state === (event.kind === 'bound' ? 'admitted-to-loop' : 'received'), 'invalid-input-transition');
          input.state = event.kind === 'bound' ? 'bound-to-assembly' : 'admitted-to-loop';
        }
        break;
      case 'response':
        check(!state.responses.some(response => response.attemptId === event.attemptId), 'response-already-settled');
        check(attempts.some(item => item.attemptId === event.attemptId && item.outcome === 'received'), 'response-not-received');
        finalReply = event.stop === 'end' && event.calls.length === 0 && state.tools.every(tool => tool.result);
        state.responses.push({ attemptId: event.attemptId, source: event.source });
        for (const call of event.calls) {
          check(!state.tools.some(tool => tool.callId === call.callId), 'duplicate-tool-call');
          state.tools.push({ ...call, attemptId: event.attemptId, started: false, result: null });
        }
        break;
      case 'project-rule': {
        check(events[0]?.kind === 'opened' && events[0].route.route === 'owner-project-rule' && !state.tools.length
          && state.inputs.length === 1 && state.inputs[0]!.state === 'bound-to-assembly'
          && state.inputs[0]!.source.hash === event.source.hash, 'project-rule-input-required');
        state.tools.push({ callId: event.callId, name: 'file.write', argumentsHash: event.argumentsHash, attemptId: null, started: false, result: null });
        break;
      }
      case 'file-prepared': {
        const tool = state.tools.find(tool => tool.callId === event.admission.callId);
        check(tool && !tool.started && !tool.result && tool.name === event.admission.operation
          && !state.files.some(file => file.admission.callId === tool.callId), 'file-not-admissible');
        state.files.push({ admission: event.admission, approved: false }); break;
      }
      case 'file-approved': {
        const file = state.files.find(file => file.admission.callId === event.callId);
        const tool = state.tools.find(tool => tool.callId === event.callId);
        check(file && !file.approved && file.admission.presentationId === event.presentationId && tool && !tool.started && !tool.result, 'file-approval-stale');
        file.approved = true; file.approvalSource = event.source; break;
      }
      case 'file-reconciled': {
        const file = state.files.find(file => file.admission.callId === event.callId);
        const tool = state.tools.find(tool => tool.callId === event.callId);
        check(file && !file.reconciled && !file.failureReason && tool?.started && tool.result?.outcome === 'unknown', 'file-reconciliation-denied');
        if (event.receipt) file.reconciled = event.receipt;
        else file.failureReason = event.failureReason;
        break;
      }
      case 'tool-started': {
        const tool = state.tools.find(tool => tool.callId === event.callId);
        check(tool && !tool.started && !tool.result, 'tool-not-admissible');
        tool.started = true; break;
      }
      case 'tool-result': {
        const tool = state.tools.find(tool => tool.callId === event.result.callId);
        check(tool && !tool.result && tool.argumentsHash === event.result.argumentsHash, 'tool-result-mismatch');
        check((event.result.executionState === 'started') === tool.started, 'tool-execution-mismatch');
        check(event.result.outcome !== 'success' || tool.started, 'success-without-execution');
        tool.result = event.result; break;
      }
      case 'terminal':
        check(runTerminals.includes(event.terminal), 'invalid-run-terminal');
        check(state.tools.every(tool => tool.result), 'unsettled-tool-batch');
        if (event.terminal === 'completed') {
          check(!state.tools.some(tool => tool.result?.outcome === 'unknown'), 'unknown-tool');
          if (events[0].route.route === 'owner-project-rule') {
            const [tool] = state.tools, [file] = state.files;
            check(!attempts.length && state.tools.length === 1 && tool?.attemptId === null
              && file?.approved && file.admission.callId === tool.callId && file.admission.ruleHash
              && tool.result?.outcome === 'success' && tool.result.file, 'project-rule-not-settled');
          } else check(finalReply && state.responses.at(-1)?.attemptId === attempts.at(-1)?.attemptId, 'final-response-required');
        }
        state.terminal = event.terminal; break;
    }
  }
  return state;
}
