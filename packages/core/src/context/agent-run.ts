import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { check, requireProject, sha256, sourceEventId, validateBudget } from '../contracts.ts';
import type { Binding, HostAdapter, ProbeBudget, SourceAck, SourceExcerpt } from '../contracts.ts';
import type { Activity, ProbeStore, SearchRequest } from '../store/probe-store.ts';
import type { RequestAttempt, RequestRecovery, RequestAssemblyInput, RequestStatus } from '../store/request-ledger.ts';
import type { MemoryRetrievalReceipt, MemorySearchTrace } from '../store/memory-retrieval.ts';
import { coreToolSchemas, controlledToolSchema } from './tool-schemas.ts';
import type { ToolSchema } from './tool-schemas.ts';
import { fileToolSchemas, parseFileCall, validateFileCapability } from './file-contract.ts';
import type { FileCapability, FileTarget, FilePresentation, FileDecision, FileReceipt, FileFailureReason } from './file-contract.ts';
import { isAbsolute, join, relative, sep } from 'node:path';
import { searchSessionSources } from './agent-source.ts';
import { isCompartmentEvidenceGap } from './historian.ts';
import { policyMessage } from './active-policy.ts';
import { responseInputIds } from './agent-state.ts';
import { guidanceConflicts } from './guidance-conflicts.ts';
import type { GuidanceOperation } from './guidance-conflicts.ts';
import type { GuidanceSession, GuidanceTarget, InstructionSnapshot } from './guidance-session.ts';
import type { AgentEvent, AgentStatus, ModelReply, ModelRoute, RunTerminal, ToolCall, ToolResult } from './agent-state.ts';

export interface AgentHost {
  binding: Binding;
  encode?: (request: NeutralRequest) => string;
  source: HostAdapter['source'] & {
    append(eventId: string, text: string, role?: 'user' | 'assistant' | 'tool'): SourceAck;
    events?(): { ack: SourceAck; text: string; role: string }[];
  };
  discoveryGrantId?: string;
  files?: FileCapability;
  memoryCorrections?: boolean;
  conversation?: boolean;
  historian?: { bounds: import('./historian.ts').HistorianBounds; onError(error: unknown): void };
  guidance?: { session: GuidanceSession; targets: GuidanceTarget[]; operation: GuidanceOperation; selectFiles?: boolean };
}
export interface NeutralRequest extends ModelRoute {
  schema: 'euler-model@1';
  p0: { policy: string; tools: ToolSchema[]; guidance?: InstructionSnapshot['guidance'];
    guidanceRules?: Pick<InstructionSnapshot, 'membership' | 'targets' | 'activations' | 'references' | 'constraints' | 'resolutions' | 'directives'> & { operation: GuidanceOperation } };
  p1: { operationSummaries?: ReturnType<ProbeStore['correctionModelSummaries']>;
    operationArchive?: ReturnType<ProbeStore['correctionModelContext']>['operationArchive'];
    activeInputs?: { role: 'user'; content: string }[];
    recovery?: { runId: string; windowId: string; omittedTurns: number };
    compartments?: import('./historian.ts').CompartmentBody[];
    compartmentGaps?: { jobId: string; reason: string }[] };
  p2: { inputs: { role: 'user'; content: string }[]; assistant: ModelReply; results: { callId: string; outcome: string; modelResult: string }[] }[];
  p3: { intent: { goal: string; constraints: string[]; step: string }; messages: { role: 'user'; content: string }[];
    sourceRecovery?: MemorySourceRecovery[] };
}
export type MemorySourceRecovery = { recordId: string; status: 'ready'; excerpt: SourceExcerpt }
  | { recordId: string; status: 'unavailable'; reason: string };
// The wire payload alone does not identify the route or credential namespace.
export interface ModelRequest { assemblyId: string; payload: string; payloadHash: string; readonly target: Readonly<ModelRoute> }


// Core owns transitions and durable authority. The Host drives asynchronous I/O
// using these synchronous admission/completion operations.
export class AgentRun {
  readonly runId = randomUUID();
  readonly #store: ProbeStore;
  readonly #activity: Activity;
  readonly #host: AgentHost;
  readonly #route: ModelRoute;
  readonly #budget: ProbeBudget;
  readonly #prepared = new WeakMap<ModelRequest, { digest: string; summaryHash: string; guidanceHash: string | null }>();
  #inflightGuidanceHash: string | null = null;
  #fileGuidanceDirty = false;
  #inflightSummaryHash: string | null = null;
  #inflight: string | null = null;
  readonly #calls = new Map<string, ToolCall>();
  readonly #retrievalChecks = new Map<string, () => void>();
  readonly #sourceRecoveries = new Map<string, MemorySourceRecovery[]>();
  readonly #sourceGrantIds = new Set<string>();
  readonly #retrievalReceipts = new Map<string, { trace: MemorySearchTrace; resultHash: string }>();
  readonly #conversationChecks = new Set<string>();
  readonly #executionMode: 'parallel-safe' | 'sequential';
  readonly #abort = new AbortController();
  readonly #started = performance.now();
  #sent = false;
  #followed = false;
  #ready: ModelRequest | null = null;
  get signal(): AbortSignal { return this.#abort.signal; }
  remainingMs(): number { return Math.max(0, this.#budget.wallClockMs - (performance.now() - this.#started)); }
  get toolTimeoutMs(): number { return this.#budget.toolTimeoutMs; }
  chargedTokens(): number { return this.#usageTokens(); }
  #active(): boolean {
    if (this.status().terminal) return false;
    if (this.remainingMs() <= 0) { this.stop('deadline'); return false; }
    return true;
  }
  #usageTokens(): number {
    const ledger = this.#store.requestStatus(this.#activity, this.runId);
    const state = this.status();
    return ledger.attempts.reduce((sum, attempt) => {
      const finished = ledger.events.find(event => event.attemptId === attempt.attemptId && event.kind === 'model/request-attempt-finished@v1');
      const usage = finished ? JSON.parse(finished.payload).usage as { inputTokens?: number; outputTokens?: number } | null : null;
      const source = state.responses.find(response => response.attemptId === attempt.attemptId)?.source;
      const actualBytes = source ? Buffer.byteLength(this.#host.source.read(source).text) : 0;
      return sum + Math.max(attempt.byteLength, usage?.inputTokens ?? 0)
        + Math.max(this.#budget.outputReserve, usage?.outputTokens ?? actualBytes) + this.#budget.safetyMargin;
    }, 0) + state.tools.filter(tool => tool.started).length * 1024;
  }

  constructor(store: ProbeStore, activity: Activity, host: AgentHost, route: ModelRoute, budget: ProbeBudget,
    options: { executionMode?: 'parallel-safe' | 'sequential'; recovery?: RequestRecovery } = {}) {
    validateBudget(budget);
    this.#store = store; this.#activity = activity; this.#host = { ...host, binding: structuredClone(host.binding),
      ...(host.guidance ? { guidance: { session: host.guidance.session, targets: structuredClone(host.guidance.targets), operation: structuredClone(host.guidance.operation), ...(host.guidance.selectFiles ? { selectFiles: true } : {}) } } : {}),
      ...(host.files ? { files: structuredClone(host.files) } : {}) };
    if (host.files) {
      validateFileCapability(host.files, host.binding);
      if (host.files.source.binding.projectId === null) {
        const project = store.sessionProject(activity);
        check(project?.projectId === host.binding.projectId && JSON.stringify(project.root) === JSON.stringify(host.files.root)
          && JSON.stringify(project.confirmation) === JSON.stringify(host.files.source), 'file-project-confirmation-required');
      }
      // The protected store can be bound through a Windows 8.3 spelling.
      // Compare its native canonical path with the canonical project root;
      // the Host independently rejects noncanonical project-root aliases.
      for (const protectedRoot of [activity.root.path, realpathSync.native(activity.root.path)]) {
        const distance = relative(protectedRoot, host.files.root.path);
        const inverse = relative(host.files.root.path, protectedRoot);
        check(distance !== '' && (distance === '..' || distance.startsWith(`..${sep}`) || isAbsolute(distance))
          && inverse !== '' && (inverse === '..' || inverse.startsWith(`..${sep}`) || isAbsolute(inverse)), 'file-product-root-overlap');
      }
      host.source.read(host.files.source);
    }
    this.#route = structuredClone(route); this.#budget = { ...budget };
    this.#executionMode = options.executionMode ?? 'sequential';
    check(Object.keys(route).sort().join(',') === 'authNamespace,model,provider,route', 'invalid-route');
    check(Object.values(route).every(value => typeof value === 'string' && /^[a-zA-Z0-9_.:/-]{1,160}$/.test(value)), 'invalid-route');
    store.withActivity(activity, () => {
      store.authorizeRequestRun(activity, this.runId, { budget, intent: null,
        relatedRunId: options.recovery?.relatedRunId ?? null, acceptDuplicateRisk: options.recovery?.acceptDuplicateRisk ?? false });
      this.#event({ kind: 'opened', route: this.#route, ...(this.#host.files ? { files: structuredClone(this.#host.files) } : {}),
        ...(this.#host.guidance ? { guidanceRunId: this.#host.guidance.session.runId } : {}),
        ...(this.#host.discoveryGrantId ? { discoveryGrantId: this.#host.discoveryGrantId } : {}) });
      this.#event({ kind: 'window-opened', windowId: randomUUID(), previousWindowId: null, firstResponse: 0, reason: 'initial', recovery: [] });
    });
  }
  #event(event: AgentEvent): AgentStatus { return this.#store.appendAgentEvent(this.#activity, this.runId, event); }
  status(): AgentStatus { return this.#store.agentStatus(this.#activity, this.runId); }
  receive(eventId: string, text: string, mode: 'steer' | 'follow-up' | 'queue' = 'steer'): SourceAck {
    check(!this.status().terminal, 'run-terminal');
    check(this.status().inputs.filter(input => input.state === 'received').length < 64, 'input-queue-full');
    const source = this.#host.source.append(eventId, text);
    check(this.#host.source.read(source).text === text, 'source-evidence-gap');
    this.#event({ kind: 'input', source, mode });
    return source;
  }
  #checkRetrieval(): void {
    try {
      if (this.#host.discoveryGrantId) this.#store.assertMemoryDiscovery(this.#activity, this.#host.discoveryGrantId);
      for (const verify of this.#retrievalChecks.values()) verify();
      for (const runId of this.#conversationChecks) this.#store.assertConversationRun(this.#activity, runId);
    } catch (error) {
      this.#invalidateCache('retrieval-stale');
      throw error;
    }
  }
  #sourceRefs(): SourceAck[] {
    if (this.#host.source.events) return this.#host.source.events().map(event => event.ack)
      .filter(ref => !this.#store.isCaptureOutput(this.#activity, ref));
    const state = this.status();
    const refs = [...state.inputs.map(input => input.source), ...state.responses.map(response => response.source),
      ...state.tools.flatMap(tool => tool.result ? [tool.result.source] : []),
      ...this.#store.correctionDeliveries(this.#activity).flatMap(item => item.delivery.model ? [item.delivery.model] : [])];
    return [...new Map(refs.map(ref => [ref.eventId, ref])).values()];
  }
  coreToolResult(callId: string): { outcome: 'success' | 'failure'; modelResult: string } | null {
    const call = this.#calls.get(callId);
    if (!call || !['source.search', 'source.expand', 'memory.search', 'skill.search'].includes(call.name)) return null;
    const tool = this.status().tools.find(item => item.callId === callId);
    check(this.#active() && tool?.started && !tool.result, 'tool-not-admissible');
    let retrieval: MemorySearchTrace | undefined;
    const resultForHost = (outcome: 'success' | 'failure', modelResult: string) => {
      if (retrieval) this.#retrievalReceipts.set(callId, { trace: retrieval, resultHash: sha256(modelResult) });
      return { outcome, modelResult };
    };
    try {
      this.#store.assertToolAdmission(this.#activity, this.runId);
      this.#checkRetrieval(); this.#checkGuidance(this.#inflightGuidanceHash);
      const args = call.arguments;
      const grant = this.#host.discoveryGrantId;
      const byteBudget = Math.min(8192, Math.floor((this.#budget.contextLimit - this.#budget.outputReserve - this.#budget.safetyMargin) / 3));
      let result: unknown;
      if (call.name === 'source.expand') {
        check(Object.keys(args).every(key => ['eventId', 'unitId', 'recordId', 'offset', 'limit'].includes(key))
          && ['eventId', 'unitId', 'recordId'].filter(key => typeof args[key] === 'string').length === 1
          && ['eventId', 'unitId', 'recordId'].every(key => args[key] === undefined || typeof args[key] === 'string'), 'invalid-source-request');
        const offset = args.offset as number, limit = args.limit as number;
        if (typeof args.recordId === 'string') {
          const excerpt = this.#store.retrieveMemorySource(this.#activity, { recordId: args.recordId, offset, limit,
            ...(grant ? { grantId: grant } : {}) });
          result = excerpt;
          for (const grantId of this.#store.sourceGrantDependencies(this.#activity, [excerpt.ref], grant)) this.#sourceGrantIds.add(grantId);
          this.#retrievalChecks.set(callId, () => this.#store.assertRetrievedMemory(this.#activity, excerpt.record, grant));
        } else if (typeof args.eventId === 'string') {
          const ref = this.#host.source.lookup(args.eventId);
          check(ref, 'source-evidence-gap');
          const read = () => {
            this.#store.assertSourceAccess(this.#activity, ref, grant);
            return this.#store.expandSource(this.#activity, { ref, offset, limit });
          };
          result = read(); this.#retrievalChecks.set(callId, read);
          for (const grantId of this.#store.sourceGrantDependencies(this.#activity, [ref], grant)) this.#sourceGrantIds.add(grantId);
        } else {
          const request = { unitId: args.unitId as string, offset, limit, ...(grant ? { grantId: grant, queryId: randomUUID() } : {}) };
          const excerpt = this.#store.expandSource(this.#activity, request);
          result = excerpt;
          this.#retrievalChecks.set(callId, () => {
            check(this.#store.expandSource(this.#activity, request).excerptHash === excerpt.excerptHash, 'source-result-stale');
          });
        }
      } else {
        const projectSearch = call.name === 'memory.search' || call.name === 'source.search' && args.scope === 'project';
        const mode = args.mode;
        check(Object.keys(args).every(key => ['query', 'cursor', ...(call.name === 'source.search' ? ['scope'] : []),
          ...(projectSearch ? ['mode'] : [])].includes(key)) && (mode === undefined || mode === 'single-han')
          && typeof args.query === 'string' && (args.cursor === undefined || typeof args.cursor === 'string'), 'invalid-search-request');
        const query = args.query, cursor = args.cursor as string | undefined;
        const search = { query, byteBudget, limit: 8, ...(cursor ? { cursor } : {}), ...(mode ? { mode } : {}) } satisfies SearchRequest;
        if (call.name === 'source.search') {
          check(args.scope === undefined || ['session', 'project'].includes(String(args.scope)), 'invalid-source-scope');
          if (args.scope === 'project') {
            const request = { ...search, ...(grant ? { grantId: grant, queryId: randomUUID() } : {}) };
            const page = this.#store.searchSources(this.#activity, request);
            result = page;
            if (grant && page.results.length) this.#retrievalChecks.set(callId, () => this.#store.assertSourceSearchResult(this.#activity, request, page));
          } else {
            const page = searchSessionSources(this.#sourceRefs(), ref => this.#host.source.read(ref), query, byteBudget, cursor,
              ref => { this.#store.assertSourceAccess(this.#activity, ref, grant);
                this.#store.expandSource(this.#activity, { ref, offset: 0, limit: 1 }); });
            result = page;
            for (const grantId of this.#store.sourceGrantDependencies(this.#activity, page.results.map(hit => hit.ref), grant)) this.#sourceGrantIds.add(grantId);
          }
        } else if (call.name === 'memory.search') {
          const page = this.#store.searchMemories(this.#activity, { ...search, ...(grant ? { grantId: grant } : {}) });
          const { retrieval: trace, ...modelPage } = page;
          retrieval = trace;
          const records = [...new Map(page.results.filter(hit => hit.kind === 'memory')
            .map(hit => [`${hit.record.recordId}:${hit.record.headEventId}`, hit.record])).values()];
          for (const grantId of this.#store.sourceGrantDependencies(this.#activity, records.map(record => record.source), grant)) this.#sourceGrantIds.add(grantId);
          const sourceRecovery: MemorySourceRecovery[] = records.map(record => ({ recordId: record.recordId,
            status: 'unavailable', reason: 'source-recovery-budget' }));
          let remaining = Math.min(4096, byteBudget) - Buffer.byteLength(JSON.stringify(sourceRecovery));
          for (const [index, record] of records.entries()) {
            const previousBytes = Buffer.byteLength(JSON.stringify(sourceRecovery[index]));
            const envelope = { recordId: record.recordId, status: 'ready', excerpt: { ref: record.source,
              text: '', offset: 0, end: 0, total: 0, truncated: true, excerptHash: '0'.repeat(64) } };
            const overhead = Buffer.byteLength(JSON.stringify(envelope)) + 32;
            // Six bytes covers a JSON-escaped Unicode character; reserve all gap markers first.
            const limit = Math.min(4096, Math.floor((remaining + previousBytes - overhead) / 6));
            if (limit < 1) continue;
            let recovery: MemorySourceRecovery;
            try {
              const { record: recovered, ...excerpt } = this.#store.retrieveMemorySource(this.#activity,
                { recordId: record.recordId, offset: 0, limit, ...(grant ? { grantId: grant } : {}) }, page.coverage.inspectedProjects);
              check(recovered.hash === record.hash, 'memory-stale');
              recovery = { recordId: record.recordId, status: 'ready', excerpt };
            } catch (error) {
              const reason = error instanceof Error && /^[a-z][a-z0-9-]{0,80}$/.test(error.message) ? error.message : 'source-evidence-gap';
              recovery = { recordId: record.recordId, status: 'unavailable', reason };
            }
            const extra = Buffer.byteLength(JSON.stringify(recovery)) - previousBytes;
            if (extra > remaining) continue;
            sourceRecovery[index] = recovery; remaining -= extra;
          }
          if (sourceRecovery.length) this.#sourceRecoveries.set(callId, sourceRecovery);
          // Recoveries spend the same durable allowance as a continuation.
          const budgetBlock = grant && modelPage.nextCursor && trace && this.#store.discoveryBudgetBlock(this.#activity, grant, trace);
          result = budgetBlock ? { ...modelPage, nextCursor: null, coverage: { ...modelPage.coverage, reason: budgetBlock } } : modelPage;
          this.#retrievalChecks.set(callId, () => {
            for (const record of records) this.#store.assertRetrievedMemory(this.#activity, record, grant, page.coverage.inspectedProjects);
          });
        } else {
          check(this.#host.guidance, 'guidance-unavailable');
          result = this.#host.guidance.session.search(requireProject(this.#host.binding), query, 8, cursor);
        }
      }
      const modelResult = JSON.stringify(result);
      check(Buffer.byteLength(modelResult) <= 32768, 'source-result-too-large');
      return resultForHost('success', modelResult);
    } catch (error) {
      const reason = error instanceof Error && /^[a-z][a-z0-9-]{0,80}$/.test(error.message) ? error.message : 'source-evidence-gap';
      return resultForHost('failure', JSON.stringify({ status: 'unavailable', reason }));
    }
  }
  #guidance() {
    const binding = this.#host.guidance;
    if (!binding) return null;
    try {
      const result = binding.session.prepare(binding.targets);
      check(result.status === 'ready', 'guidance-stale');
      check(binding.operation.targets.every(path => binding.targets.some(target => target.path === path)), 'guidance-operation-outside-scope');
      const conflicts = guidanceConflicts(result.snapshot, binding.operation);
      check(conflicts.length === 0, conflicts[0]?.kind ?? 'instruction-conflict');
      return result;
    } catch (error) {
      this.#invalidateCache('guidance-unavailable');
      throw error;
    }
  }
  #checkGuidance(expected: string | null): void {
    const current = this.#guidance();
    if ((current?.snapshotHash ?? null) !== expected) {
      this.#invalidateCache('guidance-changed');
      throw new Error('guidance-stale');
    }
  }
  observeExecution(): () => void { return this.#store.observeAgentPump(this.#activity, this.runId); }
  #invalidateCache(reason: string): void {
    const current = this.status().cacheEpoch;
    if (current) this.#event({ kind: 'cache-epoch-invalidated', cacheEpoch: current.cacheEpoch, reason });
  }
  newWindow(reason: 'pressure' | 'explicit' = 'explicit', selectCompartments = true): string {
    return this.#openWindow(reason, selectCompartments
      ? this.#budget.contextLimit - this.#budget.outputReserve - this.#budget.safetyMargin : 0);
  }
  #openWindow(reason: 'pressure' | 'explicit', compartmentBytes: number): string {
    check(this.#active() && !this.#inflight && !this.#ready, 'window-not-admissible');
    const state = this.status();
    check(state.tools.every(tool => tool.result), 'unsettled-tool-batch');
    const recovery = [...state.inputs.map(input => input.source), ...state.responses.map(response => response.source),
      ...state.tools.map(tool => tool.result!.source)];
    for (const source of recovery) this.#host.source.read(source);
    const firstResponse = Math.max(0, state.responses.length - 1);
    const { selected, unavailable } = this.#store.compartmentsForWindow(this.#activity, this.runId, firstResponse, compartmentBytes);
    this.#invalidateCache('fresh-window');
    const windowId = randomUUID();
    this.#event({ kind: 'window-opened', windowId, previousWindowId: state.windows.at(-1)!.windowId,
      firstResponse, reason, recovery,
      ...(selected.length ? { compartments: selected.map(item => ({ jobId: item.jobId, source: item.source })) } : {}),
      ...(unavailable.length ? { compartmentGaps: unavailable } : {}) });
    this.#host.guidance?.session.newWindow();
    return windowId;
  }
  #turns(ledger: RequestStatus, state: AgentStatus) {
    return state.responses.map(response => {
      const inputs = responseInputIds(ledger, response.attemptId).map(id => state.inputs.find(input => input.source.eventId === id)!.source);
      const results = state.tools.filter(tool => tool.attemptId === response.attemptId).map(tool => {
        check(tool.result, 'unsettled-tool-batch'); return tool.result.source;
      });
      const turn: NeutralRequest['p2'][number] = {
        inputs: inputs.map(source => ({ role: 'user', content: this.#host.source.read(source).text })),
        assistant: JSON.parse(this.#host.source.read(response.source).text),
        results: results.map(ref => {
          const { callId, outcome, modelResult } = JSON.parse(this.#host.source.read(ref).text);
          return { callId, outcome, modelResult };
        }),
      };
      return { turn, inputs, sources: [...inputs, response.source, ...results] };
    });
  }
  nextModel(): ModelRequest | null {
    if (!this.#active()) return null;
    this.#checkRetrieval();
    if (this.#ready) return this.#ready;
    const state = this.status();
    if (state.attempts >= this.#budget.maxModelAttempts) { this.stop('budget-exhausted'); return null; }
    check(!this.#inflight, 'model-in-flight');
    check(state.tools.every(tool => tool.result), 'unsettled-tool-batch');
    const pending = state.inputs.filter(input => input.state === 'received' && input.mode === 'steer');
    if (!pending.length && !state.responses.length && !state.inputs.some(input => input.state === 'admitted-to-loop')) return null;
    const first = state.inputs[0]!;
    const previousIntent = this.#store.recoverIntent(this.#activity);
    const initial = pending[0]?.source ?? first.source;
    const intent = !previousIntent || previousIntent.status === 'completed' && !state.responses.length && pending.length
      ? this.#store.transitionIntent(this.#activity, previousIntent?.eventId ?? null, initial,
        { status: 'active', step: 'controlled-run' }, this.#host.source.read(initial).text)
      : previousIntent;
    check(intent.status === 'active', 'intent-not-active');
    this.#event({ kind: 'admitted', eventIds: pending.map(input => input.source.eventId) });
    const bindingInputs = this.status().inputs.filter(input => input.state === 'admitted-to-loop');
    const sources: SourceAck[] = [intent.goalInput, intent.input, ...bindingInputs.map(input => input.source)];
    const guidance = this.#guidance();
    if (guidance) {
      const source = this.#store.requestStatus(this.#activity, this.#host.guidance!.session.runId)
        .assemblies.find(item => item.assemblyId === guidance.assemblyId)!.sources[1]!;
      sources.push(source);
    }
    const snapshot = guidance?.snapshot;
    const policy = this.#store.activePolicy(this.#activity);
    const p0: NeutralRequest['p0'] = { policy: policyMessage(policy, this.#host.files),
      tools: [...coreToolSchemas({ corrections: Boolean(this.#host.memoryCorrections), retrieval: true, skills: Boolean(this.#host.guidance) }), controlledToolSchema(), ...(this.#host.files ? fileToolSchemas() : [])],
      ...(snapshot ? { guidance: snapshot.guidance, guidanceRules: { membership: snapshot.membership, targets: snapshot.targets,
        activations: snapshot.activations, references: snapshot.references, constraints: snapshot.constraints,
        resolutions: snapshot.resolutions, directives: snapshot.directives, operation: this.#host.guidance!.operation } } : {}) };
    const ledger = this.#store.requestStatus(this.#activity, this.runId);
    const turns = this.#turns(ledger, state);
    const priorInputs = new Set(turns.flatMap(turn => turn.inputs.map(source => source.eventId)));
    const turnSources = turns.map(turn => turn.sources);
    const p2 = turns.map(turn => turn.turn);
    const p3: NeutralRequest['p3'] = { intent: { goal: intent.goal, constraints: intent.constraints, step: intent.step },
      messages: state.inputs.filter(input => input.mode === 'steer' && !priorInputs.has(input.source.eventId)).map(input => ({ role: 'user' as const, content: this.#host.source.read(input.source).text })) };
    const operationSummaries = this.#store.correctionModelSummaries(this.#activity);
    const operationContext = this.#store.correctionModelContext(this.#activity, this.#budget);
    for (const { delivery } of this.#store.correctionDeliveries(this.#activity)) if (delivery.model) sources.push(delivery.model);
    const window = state.windows.at(-1)!;
    const retainedTurns = turns.slice(window.firstResponse);
    const currentTurnStart = Math.max(0, retainedTurns.findLastIndex(turn => turn.inputs.length > 0));
    const currentResults = p3.messages.length ? [] : retainedTurns.slice(currentTurnStart).flatMap(turn => turn.turn.results);
    const recoveredSources = currentResults.flatMap<MemorySourceRecovery>(result => {
      if (result.outcome !== 'success') return [];
      const tool = state.tools.find(tool => tool.callId === result.callId)!;
      if (tool.name === 'memory.search') {
        const archived = JSON.parse(this.#host.source.read(tool.result!.source).text) as { sourceRecovery?: MemorySourceRecovery[] };
        return archived.sourceRecovery ?? [];
      }
      if (tool.name === 'source.expand') {
        const { record, ...excerpt } = JSON.parse(result.modelResult) as ReturnType<ProbeStore['retrieveMemorySource']>;
        if (record) return [{ recordId: record.recordId, status: 'ready' as const, excerpt }];
      }
      return [];
    });
    const sourceRecovery = [...new Map(recoveredSources.map(item => [JSON.stringify(item), item])).values()];
    if (sourceRecovery.length) p3.sourceRecovery = sourceRecovery;
    let compartments: import('./historian.ts').Compartment[];
    try { compartments = (window.compartments ?? []).map(item => this.#store.readCompartment(this.#activity, item.jobId)); }
    catch (error) {
      if (!isCompartmentEvidenceGap(error)) throw error;
      this.newWindow('pressure', false); return this.nextModel();
    }
    for (const compartment of compartments) sources.push(compartment.source, ...compartment.body.citations);
    sources.push(...turnSources.slice(window.firstResponse).flat());
    const retained = new Set(turnSources.slice(window.firstResponse).flat().map(ref => ref.eventId));
    const activeInputs = state.inputs.filter(input => input.mode === 'steer'
      && priorInputs.has(input.source.eventId) && !retained.has(input.source.eventId));
    sources.push(...activeInputs.map(input => input.source));
    const neutral: NeutralRequest = { schema: 'euler-model@1', ...this.#route, p0,
      p1: { ...(operationSummaries.length ? operationContext : {}),
        ...(compartments.length ? { compartments: compartments.map(item => item.body) } : {}),
        ...(window.compartmentGaps?.length ? { compartmentGaps: window.compartmentGaps } : {}),
        ...(activeInputs.length ? { activeInputs: activeInputs.map(input => ({ role: 'user' as const, content: this.#host.source.read(input.source).text })) } : {}),
        ...(window.firstResponse ? { recovery: { runId: this.runId, windowId: window.windowId, omittedTurns: window.firstResponse } } : {}) },
      p2: p2.slice(window.firstResponse), p3 };
    let degradation: RequestAssemblyInput['degradation'] = state.windows.length > 1 ? 'window' : operationContext.operationArchive ? 'compact' : 'none';
    const encode = (value = neutral) => this.#host.encode ? this.#host.encode(structuredClone(value)) : JSON.stringify(value);
    this.#conversationChecks.clear();
    if (this.#host.conversation && window.reason === 'initial') {
      // Keep complete preceding exchanges only while the actual encoded request fits. The archive remains searchable.
      for (const prior of this.#store.sessionAgentRuns(this.#activity).reverse()) {
        if (prior.run.runId === this.runId) continue;
        const previous = this.#store.agentStatus(this.#activity, prior.run.runId);
        if (previous.tools.some(t => t.attemptId === null)) continue;
        if (previous.terminal !== 'completed' || previous.discoveryGrantId || previous.inputs.every(input => input.state !== 'bound-to-assembly')) break;
        try { this.#store.assertConversationRun(this.#activity, prior.run.runId); }
        catch (error) {
          if (error instanceof Error && ['memory-stale','memory-not-current','source-scope-mismatch','discovery-not-authorized','conversation-unavailable'].includes(error.message)) break;
          throw error;
        }
        const history = this.#turns(prior, previous);
        const candidate = [...history.map(turn => turn.turn), ...neutral.p2];
        if (Buffer.byteLength(encode({ ...neutral, p2: candidate })) + this.#budget.outputReserve + this.#budget.safetyMargin > this.#budget.contextLimit) break;
        neutral.p2 = candidate;
        sources.push(...history.flatMap(turn => turn.sources));
        this.#conversationChecks.add(prior.run.runId);
      }
    }
    const selectedSources = [...new Map(sources.map(source => [source.eventId, source])).values()];
    for (const grantId of this.#store.sourceGrantDependencies(this.#activity, selectedSources, this.#host.discoveryGrantId)) this.#sourceGrantIds.add(grantId);
    let payload = encode();
    let byteLength = Buffer.byteLength(payload);
    let reserved = byteLength + this.#budget.outputReserve + this.#budget.safetyMargin;
    const exceedsBudget = () => reserved > this.#budget.contextLimit || this.#usageTokens() + reserved > this.#budget.maxTotalTokens;
    if (p3.sourceRecovery?.length && exceedsBudget()) {
      p3.sourceRecovery = p3.sourceRecovery.map(item => item.status === 'ready'
        ? { recordId: item.recordId, status: 'unavailable', reason: 'source-recovery-context-budget' } : item);
      payload = encode(); byteLength = Buffer.byteLength(payload);
      reserved = byteLength + this.#budget.outputReserve + this.#budget.safetyMargin;
      if (exceedsBudget()) {
        delete p3.sourceRecovery;
        payload = encode(); byteLength = Buffer.byteLength(payload);
        reserved = byteLength + this.#budget.outputReserve + this.#budget.safetyMargin;
      }
      degradation = 'selected';
    }
    if (reserved > this.#budget.contextLimit && operationContext.operationSummaries.length > 1) {
      neutral.p1 = { ...neutral.p1, ...this.#store.correctionModelContext(this.#activity, this.#budget, 'latest') };
      payload = encode(); byteLength = Buffer.byteLength(payload);
      reserved = byteLength + this.#budget.outputReserve + this.#budget.safetyMargin;
      degradation = 'selected';
    }
    if (reserved > this.#budget.contextLimit && compartments.length) {
      const mandatory = { ...neutral, p1: { ...neutral.p1 } };
      delete mandatory.p1.compartments;
      const remaining = this.#budget.contextLimit - this.#budget.outputReserve - this.#budget.safetyMargin - Buffer.byteLength(encode(mandatory));
      const selectedBytes = compartments.reduce((total, item) => total + Buffer.byteLength(JSON.stringify(item.body)), 0);
      // Account for provider encoding overhead and strictly shrink the selected body budget.
      this.#openWindow('pressure', Math.max(0, Math.min(remaining, selectedBytes - (reserved - this.#budget.contextLimit))));
      return this.nextModel();
    }
    if (reserved > this.#budget.contextLimit && state.responses.length - window.firstResponse > 1) {
      this.newWindow('pressure');
      return this.nextModel();
    }
    if (reserved > this.#budget.contextLimit || this.#usageTokens() + reserved > this.#budget.maxTotalTokens) {
      this.stop(reserved > this.#budget.contextLimit ? 'needs-input' : 'budget-exhausted'); return null;
    }
    const prefixHash = sha256(JSON.stringify({ p0, p1: neutral.p1, route: this.#route, estimator: 'utf8-bytes-upper-bound@1',
      guidance: snapshot ? { runId: this.#host.guidance!.session.runId, cacheEpoch: snapshot.cacheEpoch, configHash: snapshot.configHash } : null }));
    const operationHash = sha256(JSON.stringify(operationSummaries));
    let context = this.status().cacheEpoch;
    if (context?.prefixHash !== prefixHash || context.operationHash !== operationHash || context.policyVersion !== policy?.version) {
      this.#invalidateCache('prefix-changed');
      context = { windowId: window.windowId, cacheEpoch: randomUUID(), prefixHash, operationHash,
        ...(policy ? { policyVersion: policy.version, policyContentHash: policy.contentHash } : {}),
        ...(this.#host.guidance ? { guidanceRunId: this.#host.guidance.session.runId } : {}),
        ...(this.#host.discoveryGrantId ? { discoveryGrantId: this.#host.discoveryGrantId } : {}) };
      this.#event({ kind: 'cache-epoch-opened', ...context });
    }
    const usedMemories = this.#store.agentMemoryUses(this.#activity, this.runId, selectedSources);
    const assembly = this.#store.appendRequestAssembly(this.#activity, { runId: this.runId, epoch: this.#activity.epoch,
      context: { ...context, ...(guidance ? { guidanceAssemblyId: guidance.assemblyId } : {}) }, usedMemories,
      route: JSON.stringify(this.#route), model: this.#route.model, policyHash: sha256(JSON.stringify(p0)), estimator: 'utf8-bytes-upper-bound@1',
      sources: selectedSources, intent: { eventId: intent.eventId, hash: intent.hash }, payload, payloadHash: sha256(payload), byteLength,
      estimatedTokens: byteLength, budget: this.#budget, zones: { p0: Buffer.byteLength(JSON.stringify(p0)),
        p1: Buffer.byteLength(JSON.stringify(neutral.p1)), p2: Buffer.byteLength(JSON.stringify(neutral.p2)), p3: Buffer.byteLength(JSON.stringify(p3)) },
      selection: this.#store.agentSourceSelections(this.#activity, this.runId, selectedSources), degradation });
    this.#event({ kind: 'bound', assemblyId: assembly.assemblyId, eventIds: bindingInputs.map(input => input.source.eventId) });
    const request = Object.freeze({ assemblyId: assembly.assemblyId, payload, payloadHash: sha256(payload),
      target: Object.freeze({ ...this.#route }) });
    this.#prepared.set(request, { digest: sha256(JSON.stringify(request)), summaryHash: sha256(JSON.stringify(operationSummaries)),
      guidanceHash: guidance?.snapshotHash ?? null });
    this.#ready = request;
    return request;
  }
  get isProjectRule(): boolean { return this.#route.route === 'owner-project-rule'; }

  prepareProjectRule(line: string): void {
    const matched = /^设为项目规则[：:]([^\r\n]*)$/u.exec(line);
    const rule = matched?.[1]?.trim();
    const binding = this.#host.guidance, files = this.#host.files;
    check(this.isProjectRule && files && binding && !this.status().inputs.length, 'project-rule-unavailable');
    check(rule && !/[\x00-\x1f\x7f]/u.test(rule), 'project-rule-text-required');
    const path = join(files.root.path, 'AGENTS.md');
    binding.targets = [{ projectId: requireProject(this.#host.binding), path }];
    binding.operation = { name: 'synthetic.write', targets: [path] };
    const source = this.receive(randomUUID(), line);
    // Freeze the normal admission context, but never dispatch it to a provider.
    const frozen = this.nextModel();
    check(frozen, 'project-rule-context-unavailable');
    this.#inflightGuidanceHash = this.#prepared.get(frozen)!.guidanceHash;
    this.#ready = null;
    const original = this.#rootRules();
    check(original !== undefined, 'project-rule-guidance-unavailable');
    check(!original.split(/\r?\n/u).includes(rule), 'project-rule-already-present');
    const eol = original.includes('\r\n') ? '\r\n' : '\n';
    const content = original + (original && !original.endsWith('\n') ? eol : '') + rule + eol;
    const call = { id: randomUUID(), name: 'file.write', arguments: { path: 'AGENTS.md', content } };
    parseFileCall(call);
    this.#event({ kind: 'project-rule', source, callId: call.id, argumentsHash: sha256(JSON.stringify(call.arguments)) });
    this.#calls.set(call.id, call);
  }

  #rootRules(): string | undefined {
    const guidance = this.#host.guidance?.session.latest();
    if (!this.#host.files || guidance?.status !== 'ready') return undefined;
    const root = join(this.#host.files.root.path, 'AGENTS.md');
    return guidance.snapshot.guidance.find(b => b.kind === 'agents' && b.scope.kind === 'project'
      && b.scope.id === this.#host.binding.projectId && relative(root, b.locator) === '')?.text ?? '';
  }

  finishProjectRule(): void {
    check(this.isProjectRule, 'project-rule-unavailable');
    if (!this.status().terminal) this.#terminal(this.status().tools[0]?.result?.outcome === 'success' ? 'completed' : 'failed');
  }

  startModel(request: ModelRequest, payload: string, adapterVersion = 'agent-custom@1'): RequestAttempt {
    check(!this.isProjectRule, 'owner-command-no-provider');
    this.#store.assertDispatchBoundary();
    check(this.#active() && !this.#inflight, 'run-not-admissible');
    check(this.#prepared.get(request)?.digest === sha256(JSON.stringify(request)) && payload === request.payload, 'payload-mismatch');
    let attempt: RequestAttempt;
    try {
      this.#checkGuidance(this.#prepared.get(request)!.guidanceHash);
      this.#checkRetrieval();
      attempt = this.#store.startRequestAttempt(this.#activity, { runId: this.runId, assemblyId: request.assemblyId,
        payloadHash: sha256(payload), byteLength: Buffer.byteLength(payload), adapterVersion });
    } catch (error) {
      this.#invalidateCache('admission-snapshot-stale');
      throw error;
    }
    this.#inflightGuidanceHash = this.#prepared.get(request)!.guidanceHash;
    this.#fileGuidanceDirty = false;
    this.#inflightSummaryHash = this.#prepared.get(request)!.summaryHash;
    this.#prepared.delete(request);
    this.#ready = null;
    this.#inflight = attempt.attemptId;
    this.#sent = false;
    return attempt;
  }
  maySend(attemptId: string, payload: string): boolean {
    check(this.#inflight === attemptId, 'attempt-owner-mismatch');
    const attempt = this.#store.requestStatus(this.#activity, this.runId).attempts.find(item => item.attemptId === attemptId)!;
    check(attempt.payloadHash === sha256(payload) && attempt.byteLength === Buffer.byteLength(payload), 'payload-mismatch');
    if (this.status().terminal) return false;
    this.#checkGuidance(this.#inflightGuidanceHash);
    this.#checkRetrieval();
    if (this.#inflightSummaryHash !== sha256(JSON.stringify(this.#store.correctionModelSummaries(this.#activity)))) {
      this.#invalidateCache('operation-summary-changed');
      throw new Error('operation-summary-stale');
    }
    try {
      const allowed = !this.status().terminal && this.#store.requestMaySend(this.#activity, this.runId);
      if (allowed) this.#sent = true;
      return allowed;
    } catch (error) {
      this.#invalidateCache('send-snapshot-stale');
      throw error;
    }
  }
  finishModel(attemptId: string, reply: ModelReply): void {
    if (!this.#active()) return;
    check(this.#inflight === attemptId && !this.status().terminal, 'late-model-result');
    check(typeof reply.text === 'string' && Array.isArray(reply.calls) && ['end', 'tools', 'length', 'error'].includes(reply.stop), 'invalid-model-response');
    check(reply.calls.length <= 128 && (reply.calls.length > 0) === (reply.stop === 'tools'), 'invalid-tool-batch');
    const calls = reply.calls.map(call => {
      check(typeof call.id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(call.id)
        && typeof call.name === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(call.name)
        && call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments), 'invalid-tool-call');
      return { id: call.id, name: call.name, arguments: structuredClone(call.arguments) };
    });
    check(new Set(calls.map(call => call.id)).size === calls.length && calls.every(call => !this.#calls.has(call.id)), 'duplicate-tool-call');
    // Whitelist data fields: provider metadata can never register capabilities.
    const source = this.#appendOutput(attemptId, JSON.stringify({ text: reply.text, calls, stop: reply.stop }), 'assistant');
    this.#store.withActivity(this.#activity, () => {
      this.#store.finishRequestAttempt(this.#activity, { attemptId, outcome: 'received', usage: { count: 1, finishReason: reply.stop,
        ...(reply.usage ? { inputTokens: reply.usage.input, outputTokens: reply.usage.output } : {}),
        ...(reply.modelHash ? { modelHash: reply.modelHash } : {}) } });
      this.#event({ kind: 'response', attemptId, source, calls: calls.map(call => ({ callId: call.id, name: call.name, argumentsHash: sha256(JSON.stringify(call.arguments)) })) });
    });
    this.#inflight = null;
    for (const call of calls) this.#calls.set(call.id, call);
    if (this.#usageTokens() > this.#budget.maxTotalTokens) this.stop('budget-exhausted');
    else if (reply.stop === 'error') this.#terminal('failed');
    else if (!calls.length && !this.status().inputs.some(input => input.state === 'received' && input.mode === 'steer')) {
      this.#terminal(reply.stop === 'length' ? 'needs-input' : 'completed');
    }
  }
  continue(eventId: string, text: string, mode: 'steer' | 'queue' = 'steer'): AgentRun {
    check(this.status().terminal === 'completed' && !this.#followed, 'run-continuation-not-admissible');
    const next = new AgentRun(this.#store, this.#activity, this.#host, this.#route, this.#budget,
      { executionMode: this.#executionMode, recovery: { relatedRunId: this.runId, acceptDuplicateRisk: false } });
    next.receive(eventId, text, mode);
    this.#followed = true;
    return next;
  }
  followUp(): AgentRun | null {
    const state = this.status();
    if (state.terminal !== 'completed' || this.#followed) return null;
    const pending = state.inputs.filter(input => input.mode === 'follow-up' && input.state === 'received');
    if (!pending.length) return null;
    const next = new AgentRun(this.#store, this.#activity, this.#host, this.#route, this.#budget,
      { executionMode: this.#executionMode, recovery: { relatedRunId: this.runId, acceptDuplicateRisk: false } });
    this.#followed = true;
    for (const [index, input] of pending.entries()) next.receive(input.source.eventId, this.#host.source.read(input.source).text, index === 0 ? 'steer' : 'follow-up');
    return next;
  }
  fail(): void {
    const ledger = this.#store.requestStatus(this.#activity, this.runId);
    // A started attempt that this live run has not handed to transport is settled by stop().
    this.stop(ledger.attempts.some(attempt => attempt.outcome === 'unknown-sent' && (attempt.attemptId !== this.#inflight || this.#sent))
      || this.status().tools.some(tool => tool.started && !tool.result) ? 'blocked-unknown' : 'failed');
  }
  timeoutTool(callId: string): void {
    if (this.status().terminal) return;
    this.#result(callId, 'unknown', 'Tool timed out; completion unknown.', 'timeout');
    this.stop('blocked-unknown');
  }
  cancel(): void { this.stop('cancelled'); }
  stop(terminal: Exclude<RunTerminal, 'completed'>): void {
    if (this.status().terminal) return;
    try {
      this.#store.revokeRequestRun(this.#activity, this.runId);
      if (this.#inflight && !this.#sent) this.#store.finishRequestAttempt(this.#activity, { attemptId: this.#inflight, outcome: 'cancelled-before-send' });
      for (const tool of this.status().tools.filter(tool => !tool.result)) {
        this.#result(tool.callId, tool.started ? 'unknown' : terminal === 'deadline' ? 'timeout' : 'cancelled',
          tool.started ? 'Completion unknown; an effect may have occurred.' : 'Not started.', terminal, undefined, 'termination');
      }
      this.#terminal(terminal);
    } finally { this.#abort.abort(); }
  }
  toolBatchMode(): 'parallel-safe' | 'sequential' {
    return this.#executionMode === 'parallel-safe' && this.pendingTools().every(call => call.name === 'controlled.echo')
      ? 'parallel-safe' : 'sequential';
  }
  pendingTools(): ToolCall[] {
    if (this.status().terminal) return [];
    return this.status().tools.filter(tool => !tool.result).map(tool => structuredClone(this.#calls.get(tool.callId)!));
  }
  startTool(callId: string): ToolCall | null {
    if (!this.#active()) return null;
    if (this.#fileGuidanceDirty) { this.#result(callId, 'unavailable', 'file-guidance-refresh-required', 'guidance-changed'); return null; }
    this.#checkGuidance(this.#inflightGuidanceHash);
    this.#checkRetrieval();
    const state = this.status();
    if (state.tools.filter(tool => tool.started || tool.result).length >= this.#budget.maxToolCalls
      || this.#usageTokens() + 1024 > this.#budget.maxTotalTokens) { this.stop('budget-exhausted'); return null; }
    const call = this.#calls.get(callId);
    check(call, 'unknown-tool-call');
    const retrieval = ['source.search', 'source.expand', 'memory.search'].includes(call.name)
      || call.name === 'skill.search' && Boolean(this.#host.guidance);
    const correction = this.#host.memoryCorrections && ['memory.inspect', 'memory.preview', 'memory.commit', 'memory.cancel'].includes(call.name);
    if (correction || retrieval) this.#store.assertToolAdmission(this.#activity, this.runId);
    if (call.name !== 'controlled.echo' && !correction && !retrieval) {
      const file = state.files.find(item => item.admission.callId === callId);
      if (!this.#host.files || !file || (call.name === 'file.write' && !file.approved)) {
        this.#result(callId, 'unavailable', 'Tool unavailable or approval missing', 'capability-unavailable'); return null;
      }
      this.fileContext(callId);
      this.#host.source.read(file.admission.source);
      if (file.approvalSource) this.#host.source.read(file.approvalSource);
      check(file.admission.capabilityHash === sha256(JSON.stringify(this.#host.files)), 'file-capability-stale');
      const intent = this.#store.readIntent(this.#activity);
      check(intent?.eventId === file.admission.intentEventId && intent.hash === file.admission.intentHash, 'file-intent-stale');
    }
    if (call.name === 'controlled.echo') {
      if (Object.keys(call.arguments).length !== 1 || typeof call.arguments.text !== 'string' || call.arguments.text.length > 1024) {
        this.#result(callId, 'failure', 'Invalid tool arguments', 'invalid-arguments'); return null;
      }
    }
    this.#event({ kind: 'tool-started', callId });
    this.#store.assertDispatchBoundary();
    return structuredClone(call);
  }
  fileContext(callId: string): { capability: FileCapability; call: ToolCall; parts: string[] } {
    check(this.#active() && this.#host.files, 'file-capability-unavailable');
    const call = this.#calls.get(callId);
    const tool = this.status().tools.find(tool => tool.callId === callId);
    check(call && tool && !tool.started && !tool.result, 'file-not-admissible');
    this.#store.assertToolAdmission(this.#activity, this.runId);
    if (this.isProjectRule) this.#checkGuidance(this.#inflightGuidanceHash);
    const parsed = parseFileCall(call);
    const guidance = this.#host.guidance;
    if (guidance?.selectFiles) {
      const path = join(this.#host.files.root.path, ...parsed.parts);
      const before = this.#guidance()!;
      if (!guidance.targets.some(target => target.path === path)) {
        guidance.targets.push({ projectId: requireProject(this.#host.binding), path });
      }
      guidance.operation = { name: parsed.operation === 'file.write' ? 'synthetic.write' : 'synthetic.read', targets: [path] };
      const after = this.#guidance()!;
      this.#fileGuidanceDirty ||= after.snapshotHash !== before.snapshotHash;
      this.#inflightGuidanceHash = after.snapshotHash;
      // A call chosen without the newly discovered local rules must be reconsidered by the model before I/O.
      check(!this.#fileGuidanceDirty, 'file-guidance-refresh-required');
    }
    validateFileCapability(this.#host.files, this.#host.binding);
    this.#host.source.read(this.#host.files.source);
    const stream = this.#store.readStream(this.#activity, this.#activity.streamId);
    check(stream.principalId === this.#host.binding.ownerId && stream.projectId === this.#host.binding.projectId
      && stream.originHostId === this.#host.binding.hostId, 'file-resource-owner-mismatch');
    return structuredClone({ capability: this.#host.files, call, parts: parsed.parts });
  }
  presentFile(callId: string, target: FileTarget): FilePresentation | null {
    const { capability, call, parts } = this.fileContext(callId);
    check(target.path === join(capability.root.path, ...parts)
      && target.parent.path === join(capability.root.path, ...parts.slice(0, -1)), 'file-target-mismatch');
    const intent = this.#store.readIntent(this.#activity)!;
    const token = sourceEventId('file-presentation', this.runId, callId);
    const presentation: FilePresentation = { token, callId, path: target.path, existingIdentity: target.identity, content: String(call.arguments.content ?? '') };
    const before = call.name === 'file.write' && relative(join(capability.root.path, 'AGENTS.md'), target.path) === '' ? this.#rootRules() : undefined;
    const added = before !== undefined && presentation.content.startsWith(before)
      ? /^(?:\r?\n)*([^\r\n]+)(?:\r?\n)?$/u.exec(presentation.content.slice(before.length))?.[1] : undefined;
    const ruleHash = added && presentation.content.split(/\r?\n/u).includes(added) && !before!.split(/\r?\n/u).includes(added) ? sha256(added) : undefined;
    if (ruleHash) {
      const used = this.#store.requestStatus(this.#activity, this.runId).assemblies.at(-1)!.usedMemories;
      const exact = used.filter(m => m.contentHash === ruleHash);
      presentation.ruleMemoryIds = this.isProjectRule ? this.#store.localProjectRuleSources(this.#activity, ruleHash)
        : [...new Set((exact.length ? exact : used).map(m => m.recordId))];
    }
    const source = this.#appendOutput(token, JSON.stringify({ kind: 'file-presentation', ...presentation }), 'tool');
    this.#event({ kind: 'file-prepared', admission: { callId, presentationId: token, capabilityHash: sha256(JSON.stringify(capability)),
      intentEventId: intent.eventId, intentHash: intent.hash, epoch: this.#activity.epoch,
      operation: call.name as 'file.read' | 'file.write', rawPath: String(call.arguments.path), parts,
      root: capability.root, target: structuredClone(target), cleanup: 'host-project-resource', ...(ruleHash ? { ruleHash, ruleMemoryIds: presentation.ruleMemoryIds } : {}), source } });
    return call.name === 'file.write' ? presentation : null;
  }
  decideFile(presentation: FilePresentation, decision: FileDecision): void {
    this.fileContext(presentation.callId);
    const file = this.status().files.find(file => file.admission.callId === presentation.callId);
    check(file && file.admission.presentationId === presentation.token
      && this.#host.source.read(file.admission.source).text === JSON.stringify({ kind: 'file-presentation', ...presentation }), 'file-approval-mismatch');
    check(['approved', 'rejected', 'unavailable'].includes(decision), 'file-approval-invalid');
    if (decision !== 'approved') { this.rejectFile(presentation.callId, `file-approval-${decision}`); return; }
    const source = this.#host.source.append(sourceEventId('file-approval', presentation.token), JSON.stringify({ kind: 'file-owner-approval', token: presentation.token,
      callId: presentation.callId, ownerId: this.#host.binding.ownerId, decision }), 'user');
    this.#event({ kind: 'file-approved', callId: presentation.callId, presentationId: presentation.token, source });
  }
  rejectFile(callId: string, reason: string): void {
    if (!this.status().terminal) this.#result(callId, 'unavailable', reason, 'file-admission-denied');
  }
  failFile(callId: string): void {
    if (!this.status().terminal) { this.#result(callId, 'unknown', 'File completion unknown; inspect the registered project resource before retrying.', 'file-io-unknown'); this.stop('blocked-unknown'); }
  }
  finishFileFailure(callId: string, reason: FileFailureReason): void {
    check(['file-output-too-large', 'file-invalid-utf8', 'file-create-conflict', 'file-create-denied'].includes(reason), 'file-failure-evidence-invalid');
    if (this.status().terminal) {
      const source = this.#appendOutput(sourceEventId('file-reconciliation', this.runId, callId), JSON.stringify({ callId, failureReason: reason }), 'tool');
      this.#event({ kind: 'file-reconciled', callId, source, failureReason: reason });
    } else this.#result(callId, 'failure', reason, reason);
  }
  finishFile(callId: string, receipt: FileReceipt): void {
    const file = this.status().files.find(file => file.admission.callId === callId);
    check(file && Number.isSafeInteger(receipt.byteLength) && receipt.byteLength >= 0 && receipt.byteLength <= 4096
      && /^\d+$/.test(receipt.identity.dev) && /^\d+$/.test(receipt.identity.ino)
      && (!file.admission.target.identity || JSON.stringify(file.admission.target.identity) === JSON.stringify(receipt.identity)), 'file-receipt-mismatch');
    const text = JSON.stringify(receipt);
    if (this.status().terminal) {
      const id = sourceEventId('file-reconciliation', this.runId, callId);
      if (typeof receipt.text === 'string') this.#store.reserveFileDelivery(this.#activity, this.runId, callId, id, text, receipt);
      const source = this.#appendOutput(id, text, 'tool');
      this.#event({ kind: 'file-reconciled', callId, source, receipt: structuredClone(receipt) });
    } else this.#result(callId, 'success', text, null, receipt);
  }
  finishTool(callId: string, modelResult: string, outcome: 'success' | 'failure' = 'success'): void {
    check(typeof modelResult === 'string', 'invalid-tool-result');
    this.#result(callId, outcome, modelResult, outcome === 'failure' ? 'tool-error' : null);
  }
  #appendOutput(eventId: string, text: string, role: 'assistant' | 'tool'): SourceAck {
    // Reserve the access dependency before appending bytes, including lost archive acknowledgements.
    const sourceGrantIds = [...this.#sourceGrantIds].filter(id => id !== this.#host.discoveryGrantId);
    if (this.#host.discoveryGrantId || sourceGrantIds.length) this.#event({ kind: 'source-access', sourceEventId: eventId,
      binding: this.#host.binding, discoveryGrantId: this.#host.discoveryGrantId ?? null,
      ...(sourceGrantIds.length ? { sourceGrantIds } : {}) });
    this.#store.assertDispatchBoundary();
    return this.#host.source.append(eventId, text, role);
  }
  #result(callId: string, outcome: ToolResult['outcome'], modelResult: string, errorClass: string | null, file?: FileReceipt, kind = 'tool-result'): void {
    const state = this.status();
    check(!state.terminal, 'late-tool-result');
    const tool = state.tools.find(tool => tool.callId === callId);
    check(tool && !tool.result, 'tool-already-settled');
    check(Buffer.byteLength(modelResult) <= 32768, 'tool-result-too-large');
    let archivedResult = modelResult;
    let archivedOutcome = outcome;
    let archivedErrorClass = errorClass;
    const encode = (value: string, encodedOutcome: ToolResult['outcome']) => JSON.stringify({ callId, outcome: encodedOutcome, modelResult: value,
      ...(encodedOutcome === 'success' && this.#sourceRecoveries.has(callId) ? { sourceRecovery: this.#sourceRecoveries.get(callId) } : {}) });
    if (Buffer.byteLength(encode(archivedResult, archivedOutcome)) > 65535) {
      archivedResult = 'Tool output omitted because its encoded archive exceeded the 64 KiB limit.';
      archivedOutcome = 'failure';
      archivedErrorClass = 'tool-result-truncated';
    }
    const retrieved = this.#retrievalReceipts.get(callId);
    if (retrieved && kind === 'tool-result') check(retrieved.resultHash === sha256(modelResult), 'retrieval-result-mismatch');
    const retrieval: MemoryRetrievalReceipt | undefined = retrieved ? { schema: 'memory-retrieval-tool@1',
      resultHash: sha256(archivedResult), trace: retrieved.trace,
      returned: archivedOutcome === 'success' ? retrieved.trace.candidates.filter(candidate => candidate.decision === 'returned')
        .sort((a, b) => a.returnedOrdinal! - b.returnedOrdinal!).map(candidate => candidate.ordinal) : [] } : undefined;
    const id = sourceEventId(kind, this.runId, callId), bytes = encode(archivedResult, archivedOutcome);
    if (file && typeof file.text === 'string' && archivedOutcome === 'success') this.#store.reserveFileDelivery(this.#activity, this.runId, callId, id, bytes, file);
    const source = this.#appendOutput(id, bytes, 'tool');
    this.#store.withActivity(this.#activity, () => {
      this.#event({ kind: 'tool-result', result: { callId, executionState: tool.started ? 'started' : 'not_started',
        outcome: archivedOutcome, argumentsHash: tool.argumentsHash, errorClass: archivedErrorClass, source,
        ...(file ? { file: structuredClone(file) } : {}), ...(retrieval ? { retrieval } : {}) } });
      if (tool.attemptId && this.status().tools.filter(item => item.attemptId === tool.attemptId).every(item => item.result && item.result.outcome !== 'unknown')) {
        this.#store.queueCaptureBoundary(this.#activity, this.runId, tool.attemptId);
      }
    });
    this.#retrievalReceipts.delete(callId);
    if (this.status().tools.every(item => item.result && item.result.outcome !== 'unknown')) this.#queueHistorian();
  }
  #queueHistorian(): void {
    if (!this.#host.historian) return;
    try { this.#store.queueHistorianBoundary(this.#activity, this.runId, this.#host.historian.bounds); }
    catch (error) { this.#host.historian.onError(error); }
  }
  #terminal(terminal: RunTerminal): void {
    const ownIntent = this.isProjectRule ? this.#store.readIntent(this.#activity) : null;
    const closeIntent = ownIntent?.status === 'active' && ownIntent.goalInput.eventId === this.status().inputs[0]?.source.eventId;
    const settled = closeIntent ? this.status().tools[0]?.result?.source
      ?? this.#appendOutput(sourceEventId('project-rule-terminal', this.runId), JSON.stringify({ terminal }), 'tool') : null;
    this.#store.withActivity(this.#activity, () => {
      this.#event({ kind: 'terminal', terminal });
      this.#store.sealRequestRun(this.#activity, this.runId);
      if (settled) this.#store.transitionIntent(this.#activity, ownIntent!.eventId, settled, { status: 'completed', step: 'owner-project-rule-settled' });
      if (terminal === 'completed' && !this.isProjectRule) this.#store.queueCaptureBoundary(this.#activity, this.runId);
    });
    if (terminal === 'completed') this.#queueHistorian();
  }
}
