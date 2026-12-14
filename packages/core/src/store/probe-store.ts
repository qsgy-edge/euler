import { applyLogicalPurge, inspectPurgeLines, inspectProjectRuleRanges, planPurge } from './logical-purge.ts';
import type { PurgeCarrier, PurgeCarrierSelection, PurgeCompletion, PurgeContinuation, PurgeIncomplete, PurgeInput, PurgePresentation, PurgeReceipt, PurgeLineOwner } from './logical-purge.ts';
import { isLiveMemoryOperation, matchesMemoryApproval, memoryOperationSummary, parseCorrectionCommand } from '../context/memory-correction.ts';
import { parseAnalysisArtifact } from '../context/analysis-artifacts.ts';
import { assertHistorianReply, compartmentBody, isCompartmentEvidenceGap } from '../context/historian.ts';
import type { Compartment, CompartmentBody, HistorianBounds } from '../context/historian.ts';
import type { AnalysisHeader, ExportSelection } from '../context/analysis-artifacts.ts';
import { assertPolicyRef, policyMessage, validatePolicyText } from '../context/active-policy.ts';
import type { PolicyArtifact, PolicyRef } from '../context/active-policy.ts';
import { replayAgent, responseInputIds, runTerminals } from '../context/agent-state.ts';
import type { AgentEvent, AgentStatus, ModelReply, ToolResult } from '../context/agent-state.ts';
import { isUntypedRemember, parseMemoryProposal, parseOwnerAgreement, parseOwnerStatement } from '../context/owner-memory.ts';
import type { OwnerMemoryStatement } from '../context/owner-memory.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { userInfo } from 'node:os';
import { DatabaseSync, backup } from 'node:sqlite';
import { restrictShadowWrites } from './shadow-writes.ts';
import { checkSqliteSnapshot, deleteSnapshot, inspectSnapshotFiles, removeSnapshotFiles, snapshotBytes, snapshotDataHash, snapshotDirectoryExists, syncSnapshotDirectory, syncSnapshotFile, verifiedSnapshotBytes, verifySnapshot, writeSnapshotFile } from './snapshots.ts';
import type { SnapshotFile, StoreSnapshot, SnapshotCleanupManifest } from './snapshots.ts';
import { auditFileEvidence, fileProvenanceDDL, fileVersion, physicalVersions } from './file-provenance.ts';
import { checkStoreConstraints, checkStoreSchema, probeSchemaVersion, recoveryReadDDL } from './recovery-schema.ts';
import { copyRecoveryHistory, ownerIssueDigest, recoveryOwnerKey, ownerRecoveryReceipt, sealRecoveryOwner, storedReads, limitRecoveryReadCoverage, recoveryReadDigest, writeRecoveryReads, frozenRecoveryOwners, freezeSourceReads, recoverySourceOwners, recoveryAllowsRead, recoveryFileNames, recoveryReadProject, recoveryReceipts, readRecoveryPlanMetadata, restoreFile } from './snapshot-recovery.ts';
import type { RecoverySourceReads, SnapshotRecoveryPlan, SnapshotRecoveryPreparation, SnapshotRecoveryReceipt } from './snapshot-recovery.ts';
import type { ControlledFile, FileReceipt } from '../context/file-contract.ts';
import { API_VERSION, check, localProjects, localScope, requireProject, sameBinding, sha256, sourceEventId, uuid, validateBudget } from '../contracts.ts';
import type { Binding, ProbeBudget, SourceAck, SourceExcerpt } from '../contracts.ts';
import { REQUEST_POLICY_HASH, REQUEST_ENCODING, REQUEST_HASH_ALGORITHM, assemblyIdentityHash, captureToolEventId, chargedRequestTokens, deriveAssemblyState, freezeRequestPayload } from './request-ledger.ts';
import { MEMORY_QUERY_TOKENIZER, MEMORY_INDEX_TOKENIZER, MEMORY_RANKING_VERSION, SINGLE_HAN_QUERY_TOKENIZER, SINGLE_HAN_RANKING_VERSION,
  assertMemoryRetrievalReceipt, measureRetrievalResult, memoryDelivery, rankMemoryCandidates, retrievalResultHash } from './memory-retrieval.ts';
import type { MemoryRank, MemorySearchTrace } from './memory-retrieval.ts';
import type { CaptureStep, RequestAssembly, RequestAssemblyInput, RequestAssemblyState, AssemblyMemoryUse, RequestAttempt, RequestEvent, RequestEventKind, RequestRun, RequestStatus, RequestReconciliation } from './request-ledger.ts';

// Older ProbeSession and AgentRun attempts shared the API version as their transport tag.
function legacyCountingAttempt(attempt: RequestAttempt, ledger: RequestStatus): boolean {
  if (attempt.adapterVersion !== API_VERSION) return false;
  const assembly = ledger.assemblies.find(item => item.assemblyId === attempt.assemblyId);
  return !!assembly && isCountingAssembly(assembly);
}

function isCountingAssembly(assembly: RequestAssembly): boolean {
  return assembly.route === 'local-counting' && assembly.model === 'none'
    && assembly.policyHash === REQUEST_POLICY_HASH && !assembly.context;
}

function cleanupPlanHash(progress: PurgeContinuation) {
  const plans = [...progress.sourceCleanup ?? [], ...progress.hostCleanup ?? []].map(({ index, plan }) => ({ index, plan }));
  return plans.length ? sha256(JSON.stringify(plans)) : null;
}

function requestEpoch(c: Record<string, unknown>) {
  return {
    windowId: String(c.window_id), cacheEpoch: String(c.cache_epoch), prefixHash: String(c.prefix_hash), operationHash: String(c.operation_hash),
    ...(c.policy_version !== null ? { policyVersion: Number(c.policy_version), policyContentHash: String(c.policy_content_hash) } : {}),
    ...(c.guidance_run_id !== null ? { guidanceRunId: String(c.guidance_run_id) } : {}),
    ...(c.discovery_grant_id !== null ? { discoveryGrantId: String(c.discovery_grant_id) } : {}),
  };
}

function requestFacts(kind: RequestEventKind, payload: Record<string, unknown>) {
  const agent = kind === 'agent/event@v1' ? payload.event as AgentEvent : null;
  const step = kind === 'capture/step@v1' ? payload as Record<string, unknown> & CaptureStep : null;
  const usage = kind === 'model/request-attempt-finished@v1'
    ? payload.usage as { inputTokens?: number; outputTokens?: number; finishReason?: string } | null : null;
  const source = step ? step.source
    : agent?.kind === 'tool-result' ? agent.result.source : agent?.kind === 'response' ? agent.source : null;
  return {
    assembly_id: kind === 'context/assembly@v1' ? payload.assemblyId as string : null,
    input_tokens: usage?.inputTokens ?? null, output_tokens: usage?.outputTokens ?? null, finish_reason: usage?.finishReason ?? null,
    step_phase: step?.phase ?? null, step_kind: step?.kind ?? null, step_outcome: step?.outcome ?? null,
    step_claim_head_id: step?.claimHeadEventId ?? null, step_call_id: step?.callId ?? null,
    step_fallback_ordinal: step?.fallbackOrdinal ?? null,
    agent_kind: agent?.kind ?? null,
    agent_terminal: agent?.kind === 'terminal' ? agent.terminal : null,
    response_stop: agent?.kind === 'response' ? agent.stop : null,
    agent_route: agent?.kind === 'opened' ? agent.route.route : null,
    file_observed: agent?.kind === 'tool-result' ? Number(typeof agent.result.file?.text === 'string') : null,
    tool_outcome: agent?.kind === 'tool-result' ? agent.result.outcome : null,
    source_owner: agent?.kind === 'source-access' ? agent.binding.sessionId : source?.binding.sessionId ?? null,
    source_event_id: agent?.kind === 'source-access' ? agent.sourceEventId : source?.eventId ?? null,
    discovery_grant_id: agent?.kind === 'opened' || agent?.kind === 'cache-epoch-opened' || agent?.kind === 'source-access' ? agent.discoveryGrantId ?? null : null,
    cache_epoch: agent?.kind === 'cache-epoch-opened' || agent?.kind === 'cache-epoch-invalidated' ? agent.cacheEpoch : null,
    guidance_run_id: agent?.kind === 'opened' || agent?.kind === 'cache-epoch-opened' ? agent.guidanceRunId ?? null : null,
    window_id: agent?.kind === 'cache-epoch-opened' || agent?.kind === 'window-opened' ? agent.windowId : null,
    prefix_hash: agent?.kind === 'cache-epoch-opened' ? agent.prefixHash : null,
    operation_hash: agent?.kind === 'cache-epoch-opened' ? agent.operationHash : null,
    policy_version: agent?.kind === 'cache-epoch-opened' ? agent.policyVersion ?? null : null,
    policy_content_hash: agent?.kind === 'cache-epoch-opened' ? agent.policyContentHash ?? null : null,
    guidance_only: kind === 'run-authorized' ? Number(payload.purpose === 'guidance-only') : null,
    reconciliation: kind === 'model/request-attempt-reconciled@v1' ? (payload.evidence as RequestReconciliation).outcome : null,
  };
}

function captureOutputId(attemptId: string, callId: string | null): string {
  return callId === null ? attemptId : captureToolEventId(attemptId, callId);
}

function captureRouteFacts(route: string) {
  const frozen = JSON.parse(route);
  check(['proposer','verifier','historian'].includes(frozen?.role) && Number.isInteger(frozen.fallbackOrdinal)
    && frozen.fallbackOrdinal >= 0 && frozen.fallbackOrdinal <= 2, 'capture-route-mismatch');
  return { phase: frozen.role as CaptureStep['phase'], ordinal: frozen.fallbackOrdinal as number };
}

function checkRequestFacts(row: Record<string, unknown>, payload: Record<string, unknown>) {
  const kind = String(row.kind);
  const expectedSchema = kind === 'agent/event@v1' ? undefined
    : ['run-authorized','run-revoked','run-sealed','run-recovery-gap'].includes(kind) ? `${kind}@1` : kind;
  check(payload.schema === expectedSchema && (kind === 'agent/event@v1') === (payload.event !== undefined), 'ledger-evidence-gap');
  const facts = requestFacts(kind as RequestEventKind, payload);
  if (kind === 'capture/step@v1') {
    check(row.attempt_id === payload.attemptId && row.step_call_id === payload.callId
      && row.step_claim_head_id === payload.claimHeadEventId, 'ledger-evidence-gap');
    const outputId = captureOutputId(String(row.attempt_id), row.step_call_id as string | null);
    check(row.source_event_id === outputId, 'ledger-evidence-gap');
  }
  if (facts.agent_kind === 'response') {
    const response = payload.event as Extract<AgentEvent, { kind: 'response' }>;
    check(row.attempt_id === response.attemptId && row.source_event_id === response.attemptId && Array.isArray(response.calls)
      && (response.calls.length > 0) === (facts.response_stop === 'tools'), 'ledger-evidence-gap');
  }
  check(Object.entries(facts).every(([key, value]) => row[key] === value), 'ledger-evidence-gap');
}

export interface FileIdentity { dev: string; ino: string }
export interface BoundFile { path: string; identity: FileIdentity }
export interface BoundSource { binding: Binding; source: BoundFile }
export interface SessionProject { projectId: string; root: BoundFile | null; confirmation: SourceAck | null }
export interface StoreResources { root: BoundFile; source: BoundFile; store: BoundFile }

export function fileIdentity(path: string): FileIdentity {
  const stat = lstatSync(path, { bigint: true });
  check(!stat.isSymbolicLink() && (stat.isDirectory() || stat.nlink === 1n), 'unsafe-file-identity');
  return { dev: String(stat.dev), ino: String(stat.ino) };
}
export function sameFile(path: string, identity: FileIdentity): void {
  const actual = fileIdentity(path);
  check(actual.dev === identity.dev && actual.ino === identity.ino, 'file-identity-changed');
}

export interface Activity {
  id: string;
  pid: number;
  incarnation: string;
  startedAt: string;
  epoch: number;
  root: BoundFile;
  streamId: string;
}
export interface ExecutionOwner {
  kind: 'session' | 'job' | 'maintenance' | 'migration';
  id: string;
  authorizationId: string;
}
export interface ExecutionStream {
  streamId: string; ownerKind: 'session' | 'job' | 'maintenance' | 'migration'; ownerId: string;
  principalId: string; originHostId: string; projectId: string | null;
  authorization: { kind: 'synthetic-host-command'; id: string }; replayable: boolean;
}
export interface AttemptOwnership {
  attemptId: string; runId: string; streamId: string; ownerKind: ExecutionStream['ownerKind']; ownerId: string;
}
export type MemoryType = 'fact' | 'preference' | 'decision' | 'insight' | 'episode';
export type MemoryLifecycle = 'candidate' | 'active' | 'superseded' | 'rejected' | 'tombstoned';
export type MemoryVerification = 'unverified' | 'verified' | 'conflicted' | 'stale';
export type MemoryScopeKind = 'project' | 'workspace' | 'personal' | 'session';
export interface MemoryScope { kind: MemoryScopeKind; id: string; resolved: boolean }
export interface MemoryCaptureOptions { type: MemoryType; scope: MemoryScope; appliesTo: string[]; claimKey?: string;
  validFrom?: string; validUntil?: string }
export interface MemoryRecord {
  schema: 'memory-record@1'; recordId: string; revisionId: string; revision: number; claimKey: string;
  content: string; contentHash: string; type: MemoryType; lifecycle: MemoryLifecycle;
  verification: MemoryVerification; scope: MemoryScope; appliesTo: string[]; source: SourceAck;
  validFrom: string | null; validUntil: string | null;
  conflictSetId: string | null; verificationRunId: string | null; headEventId: string; hash: string;
}
export type MemoryChange = { kind: 'correct'; input: SourceAck; content: string }
  | { kind: 'forget' | 'restore' }
  | { kind: 'rollback'; batchId: string; eventIds: string[] };
export interface MemoryPresentation {
  schema: 'memory-presentation@1'; presentationId: string; operationId: string | null; token: string;
  sessionId: string; branchId: string; epoch: number; ordinal: number; kind: 'inspect' | MemoryChange['kind'];
  originatingPresentationId: string | null; supersedesOperationId: string | null;
  targets: MemoryRecord[]; input: SourceAck | null; content: string | null;
  batchId: string | null; eventIds: string[]; updateEventIds: string[]; batchPayload: string | null; batchDigest: string | null; hash: string;
}
export interface MemoryOperationResult {
  status: 'pending' | 'committed' | 'superseded' | 'cancelled' | 'stale' | 'no_op' | 'unavailable' | 'error' | 'settled' | 'invalid_identity';
  operationId: string | null; receiptIds: string[]; expected: MemoryRecord[]; current: MemoryRecord[]; reason: string | null;
}
export interface OwnerReceipt {
  schema: 'owner-receipt@1'; receiptId: string; operationId: string; kind: string; subjectRef: string;
  beforeRevision: number | null; afterRevision: number; outcome: 'committed';
}
export interface ActivationBatch {
  schema: 'activation-batch@1'; batchId: string; ownerId: string; scope: MemoryScope;
  events: { eventId: string; recordId: string; kind: 'activate' | 'auto-revise' | 'rollback'; before: MemoryRecord; after: MemoryRecord }[];
  payload: string; digest: string;
}
export interface MemoryOperation { status: 'committed' | 'no_op'; record: MemoryRecord; eventId: string | null }
export interface MemoryPromotion {
  status: 'activated' | 'no_op' | 'blocked'; record: MemoryRecord; batchId: string | null; reason: string | null;
}
const memoryRelations = ['same-claim', 'distinct', 'supersedes', 'superseded-by', 'conflict'] as const;
export interface MemoryComparison {
  schema: 'memory-comparison@1'; key: string; relation: typeof memoryRelations[number]; candidate: MemoryRecord; peer: MemoryRecord; feedback: SourceAck[];
}
class MissingDiscoveryArchive extends Error {
  readonly ref: SourceAck;
  constructor(ref: SourceAck, cause: Error) { super('source-evidence-gap', { cause }); this.ref = ref; }
}
interface DiscoverySources {
  activity: Activity;
  projects: readonly string[];
  assertRead(ref: SourceAck, publishedProject?: string): void;
}
interface MemorySourceCheck {
  records: Map<string, 'checking' | 'checked'>;
  discovery?: DiscoverySources;
}

interface CaptureScopeResolution {
  schema: 'capture-scope-resolution@1'; jobId: string; sessionId: string; scope: MemoryScope;
  range: SourceAck[]; recordId: string | null; originalHeadId: string | null;
  revisionId: string | null; eventId: string | null;
}
function sameClaimCandidate(input: MemoryComparison | undefined, result: unknown): { recordId: string; headEventId: string } | null {
  return result === 'pass' && input?.relation === 'same-claim'
    && input.peer.lifecycle === 'candidate' && input.peer.verification === 'verified'
    ? { recordId: input.peer.recordId, headEventId: input.peer.headEventId } : null;
}

function replacementPeer(input: MemoryComparison | undefined, result: unknown): { recordId: string; headEventId: string } | null {
  return result === 'pass' && input?.relation === 'supersedes'
    ? { recordId: input.peer.recordId, headEventId: input.peer.headEventId } : null;
}

function memoryEventFacts(kind: string, data: Record<string, unknown>) {
  const comparison = kind === 'comparison' ? data.comparison as MemoryComparisonState : null;
  const input = comparison ? data.input as MemoryComparison | undefined : undefined;
  const sameClaim = comparison ? sameClaimCandidate(input, data.result) : null;
  const replacement = comparison ? replacementPeer(input, data.result) : null;
  return {
    verification_run_id: kind === 'verify' || kind === 'auto-revise' || comparison ? (data.runId as string | undefined) ?? null : null,
    comparison_origin_id: comparison?.originHeadId ?? null,
    comparison_relation: input?.relation ?? null,
    same_claim_candidate_id: sameClaim?.recordId ?? null,
    same_claim_candidate_head_id: sameClaim?.headEventId ?? null,
    replacement_peer_id: replacement?.recordId ?? null,
    replacement_peer_head_id: replacement?.headEventId ?? null,
    comparison_job_id: comparison?.jobId ?? null,
    comparison_peer_id: input?.peer.recordId ?? null,
    comparison_peer_revision_id: input?.peer.revisionId ?? null,
    comparison_peer_head_id: input?.peer.headEventId ?? null,
    comparison_peer_index: comparison ? comparison.peerIndex : null,
    comparison_next_relation: comparison ? comparison.relation : null,
    comparison_event_id: (data.comparisonEventId as string | undefined) ?? null,
    duplicate_of: kind === 'reject' && data.reason === 'duplicate-claim' ? data.corroborates as string : null,
    superseded_by: kind === 'supersede' ? data.supersededBy as string : null,
    feedback_id: (data.feedbackId as string | undefined) ?? null,
    lane: ['capture','resolve-scope','verify','activate'].includes(kind) ? (data.lane as string | null | undefined) ?? null : null,
    automatic: Number(data.automatic === true),
  };
}

function checkMemoryEventFacts(event: Record<string, unknown>, data: Record<string, unknown>) {
  const facts = memoryEventFacts(String(event.kind), data);
  check(Object.entries(facts).every(([key, value]) => event[key] === value), 'memory-evidence-gap');
}

interface MemoryComparisonState {
  schema: 'memory-comparison-state@1'; jobId: string; candidate: MemoryRecord; peers: MemoryRecord[]; peerIndex: number;
  relation: MemoryComparison['relation']; replacements: string[]; conflicts: string[]; originHeadId: string;
}
export interface CaptureJob {
  jobId: string; consumer: 'memory' | 'historian'; ownerId: string; scope: MemoryScope; source: SourceAck; range: SourceAck[];
  stage: 'pending' | 'captured' | 'proposing' | 'verifying' | 'comparing' | 'complete' | 'blocked' | 'unknown'; reason: string | null; record: MemoryRecord | null;
}
export interface CaptureLease { jobId: string; activity: Activity; token: string; generation: number; expiresAt: number }
export interface ProposedMemory { type: MemoryType; content: string; appliesTo?: string[]; validFrom?: string; validUntil?: string }
export interface RebuildCaptureEnvelope {
  snapshotDigest: string;
  mappingPolicyDigest: string;
  originalSourceIdentity: string;
  eventId: string;
  rawHash: string;
  contentHash: string;
  ownerId: string;
  projectId: string;
  origin: string;
  locator: string;
  mappingReason: string;
}

export interface CaptureSourcePage {
  status: 'ready' | 'dirty' | 'unavailable'; results: { ref: SourceAck; preview: string; offset: number; end: number; unitId?: string }[];
  truncated: boolean; nextCursor: string | null; coverage: { rawEvents: number; published: SourceSearchPage['coverage'] };
}
type InspectedCaptureSource = SourceAck & { unitId?: string };
export interface CaptureVerification { result: 'pass' | 'block' | 'evidence-gap'; evidence: SourceAck[]; reason?: string }
// Fast lane (I05-I07): Core derives type/content/range from durable owner bytes;
// the request carries no model hint, owner, scope, source or verification field.
export interface RememberRequest { input: SourceAck; hostInfo: 'durable' | 'unavailable'; noActiveProject?: true }
export interface RememberVerification { runId: string; verifier: 'synthetic-harness@1' | 'owner-fast-lane@1' | 'independent-verifier@1';
  result: 'pass' | 'block' | 'evidence-gap'; reason: string | null; evidence: SourceAck[] }
export interface RememberResult {
  status: 'activated' | 'blocked' | 'no_op'; stage: 'candidate' | 'verified' | MemoryLifecycle; reason: string | null;
  record: MemoryRecord; batchId: string | null; range: SourceAck[]; verification: RememberVerification | null;
}
// Host-owned durable Info state (Ticket 14): the frozen batch digest is copied from
// activation_batches; delivery and read only move forward.
export interface HostInfo {
  schema: 'host-info@1'; batchId: string; digest: string; scope: MemoryScope; memberCount: number;
  delivery: 'pending' | 'delivered'; entryId: string | null; entryHash: string | null; deliveredAt: string | null;
  read: 'unread' | 'read'; readAt: string | null;
}
export interface HostInfoDelivery { batchId: string; digest: string; entryId: string; entryHash: string }
export interface HostInfoView {
  info: HostInfo; batch: ActivationBatch;
  members: { recordId: string; eventId: string; current: MemoryRecord | null; changed: boolean; unavailable: string | null }[];
}
export interface SearchTarget { agent?: string; platform?: string; component?: string }
export interface MemoryDiscoveryApproval {
  schema: 'memory-discovery-approval@1'; intentId: string; goalEventId: string;
  projectIds: string[]; targets: Record<string, SearchTarget>; maxResults: number; maxBytes: number;
}
export interface SourceAppend {
  eventId: string; binding: Binding; bytes: string; offset: number; prefixHash: string;
}
export interface SourceUnitInput {
  ref: SourceAck; kind: 'source' | 'report-section' | 'handoff'; projectId: string;
  offset: number; length: number; supersedes?: string; approval: SourceAck;
}
export interface SourceUnit {
  schema: 'source-unit@1'; unitId: string; ref: SourceAck; kind: SourceUnitInput['kind']; projectId: string;
  offset: number; length: number; contentHash: string; version: number; supersedes: string | null; approval: SourceAck;
}
function sameSourceAck(left: SourceAck | undefined, right: SourceAck | undefined): boolean {
  return !!left && !!right && left.schema === right.schema && left.status === right.status
    && sameBinding(left.binding, right.binding) && left.eventId === right.eventId
    && left.locator === right.locator && left.hash === right.hash
    && left.byteLength === right.byteLength && left.contentHash === right.contentHash;
}
export interface SourceSearchRequest { query: string; limit?: number; byteBudget?: number; cursor?: string; grantId?: string;
  queryId?: string; mode?: 'single-han' }
export interface SourceSearchHit { unitId: string; locator: string; kind: SourceUnitInput['kind'] | 'proposal'; projectId: string;
  sourceProjectId: string | null; version: number; contentHash: string; range: { offset: number; end: number; total: number };
  status: 'available' | 'inert'; preview: string }
export interface SourceSearchPage { status: 'ready' | 'dirty' | 'unavailable'; results: SourceSearchHit[];
  coverage: SearchPage['coverage']; truncated: boolean; nextCursor: string | null }
export type SourceExpandRequest = { ref: SourceAck; offset: number; limit: number }
  | { unitId: string; offset: number; limit: number; grantId?: string; queryId?: string };
export interface SourceUnitExcerpt { unitId: string; locator: string; kind: SourceSearchHit['kind']; version: number;
  projectId: string; sourceProjectId: string | null; sourceOwnerId: string; sourceSessionId: string;
  contentHash: string; text: string; offset: number; end: number; total: number; truncated: boolean; excerptHash: string }
export interface SearchRequest { query: string; limit?: number; byteBudget?: number; cursor?: string; grantId?: string;
  noActiveProject?: true; target?: SearchTarget; mode?: 'single-han' }
export type SearchResult = { kind: 'memory'; unitId: string; record: MemoryRecord; exposureMode: 'normal' | 'reference_only'; rank: number;
  projectId: string; targetProjectId: string; target: SearchTarget; applicability: 'applicable' | 'needs-verification' }
  | { kind: 'status'; unitId: string; claimRef: string; verification: MemoryVerification;
    reason: 'stale' | 'conflicted' | 'expired' | 'not-yet-valid'; conflictSetId: string | null;
    projectId: string; targetProjectId: string; target: SearchTarget; exposureMode: 'status_only'; rank: null };
export interface SearchPage { status: 'ready' | 'dirty' | 'unavailable'; results: SearchResult[];
  coverage: { allowedProjects: string[]; inspectedProjects: string[]; unavailableProjects: string[];
    unavailableReasons?: Record<string, string>; candidateCount: number | null; complete: false; reason: string | null };
  truncated: boolean; nextCursor: string | null; retrieval?: MemorySearchTrace }
export interface SearchProjectionReceipt { jobId: string; eventId: string; status: 'done' | 'failed'; generation: number; reason: string | null }
export interface ConflictOperation { status: 'committed' | 'no_op'; left: MemoryOperation; right: MemoryOperation; conflictSetId: string | null }
export interface EvolutionProposalInput {
  target: string; expectedChange: string; owner: string; scope: MemoryScope; evidenceRefs: SourceAck[]; sourceUnits?: string[];
  evaluation: { schema: 'evaluation-contract@1'; level: 'L0' | 'L1' | 'L2' | 'L3'; assertions: string[] };
  supersedes?: string;
  targetType?: 'guidance' | 'skill' | 'code' | 'policy';
  risk?: 'low' | 'high';
}
export interface EvolutionProposal {
  schema: 'evolution-proposal@1'; proposalId: string; version: number; target: string;
  expectedChange: string; owner: string; scope: MemoryScope; evidenceRefs: SourceAck[]; sourceUnits?: string[]; input: SourceAck;
  targetType: 'guidance' | 'skill' | 'code' | 'policy'; risk: 'low' | 'high';
  evaluation: EvolutionProposalInput['evaluation']; supersedes: string | null; inert: true; hash: string;
}
const processIdentity = Object.freeze({ pid: process.pid, incarnation: randomUUID(), startedAt: new Date(performance.timeOrigin).toISOString() });
export interface Intent {
  schema: 'intent@1';
  intentId: string;
  eventId: string;
  version: number;
  binding: Binding;
  goal: string;
  constraints: string[];
  step: string;
  status: 'active' | 'paused' | 'completed' | 'needs-input';
  input: SourceAck;
  goalInput: SourceAck;
  hash: string;
}
export type IntentTransition = Pick<Intent, 'step' | 'status'>;
interface Fence {
  store_id: string;
  state: 'open' | 'closing' | 'exclusive' | 'cleaning';
  health: 'healthy' | 'failed';
  epoch: number;
  coordinator: string | null;
  coordinator_pid: number | null;
  coordinator_incarnation: string | null;
  coordinator_started_at: string | null;
  coordinator_stream: string | null;
  coordinator_activity: string | null;
}

// Shared pre-LIMIT filter for pending work. A damaged candidate cannot starve an unrelated job.
const runnableCaptureJob = `NOT EXISTS(SELECT 1 FROM store_recovered_owners WHERE kind='job' AND owner_id=j.job_id)
  AND NOT EXISTS(SELECT 1 FROM store_recovery_owner_seals WHERE owner_key=euler_job_key(j.job_id))
  AND (NOT EXISTS(SELECT 1 FROM store_recovery_events) OR EXISTS(SELECT 1 FROM store_owner_issues i WHERE i.kind='job'
    AND i.owner_id=j.job_id AND i.operation_id=(SELECT operation_id FROM store_recovery_events ORDER BY rowid DESC LIMIT 1)
    AND i.purpose='worker' AND i.digest=euler_job_issue_digest(j.job_id,i.operation_id)))`;

function sourceInvalidated(error: unknown): boolean {
  const diagnostic = error instanceof Error ? error.message : '';
  return diagnostic.startsWith('source-') || diagnostic.startsWith('archive-')
    || ['file-identity-changed','unsafe-file-identity'].includes(diagnostic)
    || ['ENOENT','EACCES','EPERM'].includes((error as NodeJS.ErrnoException)?.code ?? '');
}

const SEARCH_PROJECTION_BATCH = 32;
const memoryProjectionSql = {
  canonical: `JOIN memory_records r ON r.record_id=h.record_id
  JOIN memory_revisions v ON v.revision_id=h.revision_id
  LEFT JOIN search_documents d ON d.record_id=h.record_id AND d.owner_kind='memory'`,
  active: "h.lifecycle='active' AND h.scope_resolved=1 AND h.verification IN ('verified','stale','conflicted')",
  indexLag: `d.unit_id IS NULL OR d.unit_id!=h.record_id OR d.owner_id!=r.owner_id
      OR d.project_id!=(CASE WHEN h.scope_kind='project' THEN h.scope_id ELSE v.source_project_id END)
      OR d.scope_kind!=h.scope_kind OR d.scope_id!=h.scope_id OR d.content_hash!=v.content_hash
      OR d.tokenizer_version!='latin-cjk@3' OR d.source_seq!=v.revision
      OR d.projection_generation IS NOT (SELECT seq FROM memory_events WHERE event_id=h.head_event_id)
      OR d.exposure_mode!=CASE WHEN h.verification='verified' AND h.conflict_set_id IS NULL THEN 'normal' ELSE 'status_only' END
      OR d.revision_id!=h.revision_id OR d.lifecycle!=h.lifecycle OR d.verification!=h.verification`,
};
const searchFTS = "fts5(content, content='search_documents', content_rowid='rowid')";
const budgetColumns = `
  context_limit INTEGER CHECK(context_limit>0 AND context_limit<=1000000),
  output_reserve INTEGER CHECK(output_reserve>0 AND output_reserve<=1000000),
  safety_margin INTEGER CHECK(safety_margin>0 AND safety_margin<=1000000),
  max_model_attempts INTEGER CHECK(max_model_attempts>0 AND max_model_attempts<=1000000),
  max_tool_calls INTEGER CHECK(max_tool_calls>0 AND max_tool_calls<=1000000),
  max_total_tokens INTEGER CHECK(max_total_tokens>0 AND max_total_tokens<=1000000),
  wall_clock_ms INTEGER CHECK(wall_clock_ms>0 AND wall_clock_ms<=1000000),
  tool_timeout_ms INTEGER CHECK(tool_timeout_ms>0 AND tool_timeout_ms<=1000000)`;

const DDL = `
CREATE TABLE schema_meta (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), store_id TEXT NOT NULL REFERENCES owner_fences(store_id),
  schema_version INTEGER NOT NULL CHECK(schema_version=${probeSchemaVersion}), ddl_hash TEXT NOT NULL,
  app_id TEXT NOT NULL, os_user TEXT NOT NULL
) STRICT;
CREATE TABLE owner_fences (
  store_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, host_id TEXT NOT NULL,
  root_path TEXT NOT NULL, root_dev TEXT NOT NULL, root_ino TEXT NOT NULL,
  store_path TEXT NOT NULL, store_dev TEXT NOT NULL, store_ino TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('open','closing','exclusive','cleaning')),
  health TEXT NOT NULL DEFAULT 'healthy' CHECK(health IN ('healthy','failed')),
  epoch INTEGER NOT NULL CHECK(epoch > 0), coordinator TEXT, coordinator_pid INTEGER,
  coordinator_incarnation TEXT, coordinator_started_at TEXT,
  coordinator_stream TEXT REFERENCES execution_streams(stream_id), coordinator_activity TEXT REFERENCES owner_activities(id),
  CHECK((state='open' AND coordinator IS NULL AND coordinator_pid IS NULL AND coordinator_incarnation IS NULL AND coordinator_started_at IS NULL AND coordinator_activity IS NULL)
    OR (state!='open' AND coordinator IS NOT NULL AND coordinator_pid IS NOT NULL AND coordinator_pid>0 AND coordinator_incarnation IS NOT NULL
      AND coordinator_started_at IS NOT NULL AND coordinator_stream IS NOT NULL AND coordinator_activity IS NOT NULL)),
  UNIQUE(store_id, root_path, root_dev, root_ino)
) STRICT;
CREATE TABLE store_snapshots (
  snapshot_id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('daily','migration')),
  day TEXT NOT NULL, created_at TEXT NOT NULL, directory TEXT NOT NULL UNIQUE, dev TEXT, ino TEXT,
  state TEXT NOT NULL CHECK(state IN ('staging','ready','retired','deleted')), manifest TEXT, digest TEXT,
  activity_id TEXT NOT NULL REFERENCES owner_activities(id), cleanup TEXT, cleanup_digest TEXT,
  data_hash TEXT CHECK(length(data_hash)=64),
  CHECK((cleanup IS NULL)=(cleanup_digest IS NULL)), CHECK((dev IS NULL)=(ino IS NULL)),
  CHECK(state='staging' OR dev IS NOT NULL),
  CHECK(state='deleted' OR (state='staging')=(data_hash IS NULL))
) STRICT;
CREATE UNIQUE INDEX one_daily_snapshot ON store_snapshots(day) WHERE kind='daily' AND data_hash IS NOT NULL;
CREATE TABLE store_recovery_events (
  operation_id TEXT PRIMARY KEY, receipt TEXT NOT NULL, digest TEXT NOT NULL, purged_owners_hash TEXT
) STRICT;
CREATE TABLE store_recovered_owners (
  kind TEXT NOT NULL, owner_id TEXT NOT NULL, operation_id TEXT NOT NULL REFERENCES store_recovery_events(operation_id),
  PRIMARY KEY(kind,owner_id)
) STRICT;
CREATE TABLE store_restores (
  operation_id TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('preparing','prepared','complete','cancelled')),
  payload TEXT NOT NULL, digest TEXT NOT NULL, cleanup TEXT, cleanup_digest TEXT,
  original_deleted INTEGER NOT NULL DEFAULT 0 CHECK(original_deleted IN (0,1)),
  CHECK((cleanup IS NULL)=(cleanup_digest IS NULL)), CHECK(original_deleted=0 OR state IN ('complete','cancelled'))
) STRICT;
CREATE UNIQUE INDEX one_pending_restore ON store_restores((1)) WHERE state IN ('preparing','prepared');
CREATE TABLE maintenance_residuals (
  store_id TEXT NOT NULL REFERENCES owner_fences(store_id), path TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('expected','unexpected','unknown')), observed_at TEXT NOT NULL,
  dev TEXT, ino TEXT, reason TEXT NOT NULL, PRIMARY KEY(store_id,path)
) STRICT;
CREATE TABLE execution_streams (
  stream_id TEXT PRIMARY KEY, store_id TEXT NOT NULL REFERENCES owner_fences(store_id),
  owner_kind TEXT NOT NULL CHECK(owner_kind IN ('session','job','maintenance','migration')), owner_id TEXT NOT NULL,
  principal_id TEXT NOT NULL, origin_host_id TEXT NOT NULL, project_id TEXT REFERENCES projects(project_id),
  authorization_kind TEXT NOT NULL CHECK(authorization_kind='synthetic-host-command'), authorization_id TEXT NOT NULL,
  redacted INTEGER NOT NULL DEFAULT 0 CHECK(redacted IN (0,1)),
  UNIQUE(store_id,owner_kind,owner_id,project_id), UNIQUE(store_id,stream_id)
) STRICT;
CREATE UNIQUE INDEX unbound_execution_owner ON execution_streams(store_id,owner_kind,owner_id) WHERE project_id IS NULL;
CREATE TABLE execution_events (
  event_id TEXT PRIMARY KEY, stream_id TEXT NOT NULL REFERENCES execution_streams(stream_id),
  seq INTEGER NOT NULL CHECK(seq>0), kind TEXT NOT NULL CHECK(kind='attempt-bound'),
  attempt_id TEXT NOT NULL UNIQUE, run_id TEXT NOT NULL, activity_id TEXT NOT NULL REFERENCES owner_activities(id),
  created_at TEXT NOT NULL, UNIQUE(stream_id,seq)
) STRICT;
CREATE TRIGGER execution_run_owner BEFORE INSERT ON execution_events
WHEN EXISTS(SELECT 1 FROM execution_events WHERE run_id=NEW.run_id AND stream_id!=NEW.stream_id)
BEGIN SELECT RAISE(ABORT,'run-owner-conflict'); END;
CREATE TABLE owner_activities (
  id TEXT PRIMARY KEY, store_id TEXT NOT NULL,
  pid INTEGER CHECK(pid>0), incarnation TEXT, started_at TEXT, epoch INTEGER NOT NULL CHECK(epoch>0),
  parent_id TEXT REFERENCES owner_activities(id), launch_pid INTEGER CHECK(launch_pid>0),
  root_path TEXT NOT NULL, root_dev TEXT NOT NULL, root_ino TEXT NOT NULL,
  stream_id TEXT NOT NULL,
  stop_state TEXT CHECK(stop_state IN ('alive','absent','unknown')), stop_observed_at TEXT, stop_method TEXT,
  projection_until INTEGER CHECK(projection_until>0), projection_token TEXT,
  CHECK((projection_token IS NULL)=(projection_until IS NULL)),
  CHECK((pid IS NULL AND incarnation IS NULL AND started_at IS NULL AND parent_id IS NOT NULL)
    OR (pid IS NOT NULL AND incarnation IS NOT NULL AND started_at IS NOT NULL)),
  CHECK(launch_pid IS NULL OR (parent_id IS NOT NULL AND (pid IS NULL OR pid=launch_pid))),
  CHECK((stop_state IS NULL AND stop_observed_at IS NULL AND stop_method IS NULL)
    OR (stop_state IS NOT NULL AND stop_observed_at IS NOT NULL AND stop_method IS NOT NULL)),
  FOREIGN KEY(store_id,stream_id) REFERENCES execution_streams(store_id,stream_id),
  FOREIGN KEY(store_id, root_path, root_dev, root_ino) REFERENCES owner_fences(store_id, root_path, root_dev, root_ino)
) STRICT;
CREATE UNIQUE INDEX projection_worker ON owner_activities(store_id,epoch) WHERE projection_until IS NOT NULL;
CREATE TABLE owner_policies (
  version INTEGER PRIMARY KEY CHECK(version>0), store_id TEXT NOT NULL REFERENCES owner_fences(store_id),
  owner_id TEXT NOT NULL, content_hash TEXT NOT NULL, body TEXT NOT NULL
) STRICT;
CREATE TRIGGER immutable_owner_policy_update BEFORE UPDATE ON owner_policies BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER immutable_owner_policy_delete BEFORE DELETE ON owner_policies
WHEN euler_purge_writer()!=1 OR OLD.version=(SELECT MAX(version) FROM owner_policies)
BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY, branch_id TEXT NOT NULL, store_id TEXT NOT NULL REFERENCES owner_fences(store_id),
  owner_id TEXT NOT NULL, host_id TEXT NOT NULL, project_id TEXT REFERENCES projects(project_id),
  source_path TEXT NOT NULL UNIQUE, source_dev TEXT NOT NULL, source_ino TEXT NOT NULL,
  UNIQUE(session_id,branch_id), UNIQUE(session_id,branch_id,project_id)
) STRICT;
CREATE TABLE intent_tasks (
  task_ordinal INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL, branch_id TEXT NOT NULL,
  content_state TEXT NOT NULL DEFAULT 'intact' CHECK(content_state IN ('intact','purged')),
  UNIQUE(session_id,task_id), UNIQUE(session_id,branch_id,task_id),
  FOREIGN KEY(session_id,branch_id) REFERENCES sessions(session_id,branch_id)
) STRICT;
CREATE INDEX intent_tasks_current ON intent_tasks(session_id,task_ordinal DESC);
CREATE TRIGGER immutable_intent_tasks_update BEFORE UPDATE ON intent_tasks
WHEN euler_purge_writer()!=1 OR NEW.task_ordinal IS NOT OLD.task_ordinal OR NEW.task_id IS NOT OLD.task_id
  OR NEW.session_id IS NOT OLD.session_id OR NEW.branch_id IS NOT OLD.branch_id
  OR OLD.content_state!='intact' OR NEW.content_state!='purged'
BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER immutable_intent_tasks_delete BEFORE DELETE ON intent_tasks BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TABLE session_project_bindings (
  session_id TEXT PRIMARY KEY REFERENCES sessions(session_id), project_id TEXT NOT NULL REFERENCES projects(project_id),
  confirmation TEXT NOT NULL, confirmation_hash TEXT NOT NULL, root_json TEXT,
  task_id TEXT, source_cut INTEGER NOT NULL CHECK(source_cut>=0), authority_hash TEXT NOT NULL,
  FOREIGN KEY(session_id,task_id) REFERENCES intent_tasks(session_id,task_id)
) STRICT;
CREATE VIEW session_scopes AS SELECT s.session_id,s.branch_id,s.store_id,s.owner_id,s.host_id,
  coalesce(s.project_id,b.project_id) AS project_id,s.source_path,s.source_dev,s.source_ino
  FROM sessions s LEFT JOIN session_project_bindings b ON s.session_id=b.session_id;
CREATE TABLE intent_events (
  event_id TEXT PRIMARY KEY, intent_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>0),
  session_id TEXT NOT NULL, branch_id TEXT NOT NULL,
  input_event_id TEXT NOT NULL, expected_event_id TEXT REFERENCES intent_events(event_id),
  status TEXT NOT NULL CHECK(status IN ('active','paused','completed','needs-input')),
  input_hash TEXT NOT NULL, input_content_hash TEXT NOT NULL, input_locator TEXT NOT NULL, input_bytes INTEGER NOT NULL CHECK(input_bytes > 0),
  goal_input_event_id TEXT NOT NULL, goal_input_hash TEXT NOT NULL, goal_input_content_hash TEXT NOT NULL,
  goal_input_locator TEXT NOT NULL, goal_input_bytes INTEGER NOT NULL CHECK(goal_input_bytes > 0),
  transition_hash TEXT NOT NULL, snapshot TEXT NOT NULL, hash TEXT NOT NULL, request_json TEXT NOT NULL,
  UNIQUE(session_id, branch_id, version), UNIQUE(session_id, branch_id, input_event_id),
  UNIQUE(session_id,branch_id,event_id), FOREIGN KEY(session_id,branch_id) REFERENCES sessions(session_id,branch_id),
  FOREIGN KEY(session_id,branch_id,expected_event_id) REFERENCES intent_events(session_id,branch_id,event_id),
  FOREIGN KEY(session_id,branch_id,intent_id) REFERENCES intent_tasks(session_id,branch_id,task_id)
) STRICT;
CREATE INDEX intent_events_task ON intent_events(session_id,intent_id);
CREATE TABLE intent_heads (
  session_id TEXT NOT NULL, branch_id TEXT NOT NULL,
  event_id TEXT NOT NULL REFERENCES intent_events(event_id), PRIMARY KEY(session_id, branch_id),
  FOREIGN KEY(session_id,branch_id,event_id) REFERENCES intent_events(session_id,branch_id,event_id)
) STRICT;
CREATE TRIGGER intent_sequence BEFORE INSERT ON intent_events
WHEN NEW.version!=(SELECT COALESCE(MAX(version),0)+1 FROM intent_events WHERE session_id=NEW.session_id AND branch_id=NEW.branch_id)
  OR (NEW.expected_event_id IS NOT (SELECT event_id FROM intent_events WHERE session_id=NEW.session_id AND branch_id=NEW.branch_id ORDER BY version DESC LIMIT 1)
    AND NOT (NEW.expected_event_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM intent_heads WHERE session_id=NEW.session_id AND branch_id=NEW.branch_id)
      AND EXISTS(SELECT 1 FROM intent_tasks erased JOIN intent_tasks fresh ON fresh.task_id=NEW.intent_id
        WHERE erased.session_id=NEW.session_id AND erased.content_state='purged' AND erased.task_ordinal<fresh.task_ordinal
          AND erased.task_ordinal>=coalesce((SELECT t.task_ordinal FROM intent_events e JOIN intent_tasks t ON t.task_id=e.intent_id
            WHERE e.session_id=NEW.session_id AND e.branch_id=NEW.branch_id ORDER BY e.version DESC LIMIT 1),0))))
BEGIN SELECT RAISE(ABORT,'intent-sequence-conflict'); END;
CREATE TRIGGER immutable_intent_update BEFORE UPDATE ON intent_events BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER immutable_intent_delete BEFORE DELETE ON intent_events WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TABLE request_runs (
  run_id TEXT PRIMARY KEY, stream_id TEXT NOT NULL REFERENCES execution_streams(stream_id), owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL, authorization_id TEXT NOT NULL, activity_id TEXT NOT NULL REFERENCES owner_activities(id),
  epoch INTEGER NOT NULL, budget TEXT NOT NULL, budget_hash TEXT,
  ${budgetColumns},
  intent_event_id TEXT, intent_hash TEXT, related_run_id TEXT,
  authorized_at TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('authorized','revoked','sealed')),
  redacted INTEGER NOT NULL DEFAULT 0 CHECK(redacted IN (0,1)),
  CHECK((redacted=1 AND budget_hash IS NULL AND context_limit IS NULL AND output_reserve IS NULL AND safety_margin IS NULL
    AND max_model_attempts IS NULL AND max_tool_calls IS NULL AND max_total_tokens IS NULL AND wall_clock_ms IS NULL AND tool_timeout_ms IS NULL)
    OR (redacted=0 AND budget_hash IS NOT NULL AND context_limit IS NOT NULL AND output_reserve IS NOT NULL AND safety_margin IS NOT NULL
      AND max_model_attempts IS NOT NULL AND max_tool_calls IS NOT NULL AND max_total_tokens IS NOT NULL
      AND wall_clock_ms IS NOT NULL AND tool_timeout_ms IS NOT NULL AND output_reserve+safety_margin<context_limit))
) STRICT;
CREATE TABLE request_events (
  event_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES request_runs(run_id),
  seq INTEGER NOT NULL CHECK(seq>0),
  kind TEXT NOT NULL CHECK(kind IN ('capture/step@v1','agent/event@v1','run-authorized','run-revoked','run-sealed','run-recovery-gap','model/request-attempt-reconciled@v1','context/assembly@v1','model/request-attempt-started@v1','model/request-attempt-finished@v1')),
  attempt_id TEXT, activity_id TEXT NOT NULL REFERENCES owner_activities(id),
  created_at TEXT NOT NULL, payload TEXT, hash TEXT,
  agent_kind TEXT CHECK(agent_kind IN ('opened','source-access','window-opened','cache-epoch-opened','cache-epoch-invalidated',
    'input','admitted','bound','response','project-rule','file-prepared','file-approved','file-reconciled','tool-started','tool-result','terminal')),
  agent_terminal TEXT CHECK(agent_terminal IN ('${runTerminals.join("','")}')), agent_route TEXT,
  step_phase TEXT CHECK(step_phase IN ('proposer','verifier','historian')),
  step_kind TEXT CHECK(step_kind IN ('response','tool')),
  step_outcome TEXT CHECK(step_outcome IN ('response','protocol','temporary-unavailable')),
  step_claim_head_id TEXT REFERENCES memory_events(event_id), step_call_id TEXT,
  step_fallback_ordinal INTEGER CHECK(step_fallback_ordinal BETWEEN 0 AND 2),
  response_stop TEXT CHECK(response_stop IN ('end','tools','length','error')),
  assembly_id TEXT UNIQUE REFERENCES request_assemblies(assembly_id),
  finish_reason TEXT CHECK(finish_reason IN ('end','tools','length','error')),
  input_tokens INTEGER CHECK(input_tokens BETWEEN 0 AND 1000000),
  output_tokens INTEGER CHECK(output_tokens BETWEEN 0 AND 1000000),
  file_observed INTEGER CHECK(file_observed IN (0,1)),
  tool_outcome TEXT CHECK(tool_outcome IN ('success','failure','cancelled','timeout','unavailable','unknown')),
  source_owner TEXT, source_event_id TEXT, discovery_grant_id TEXT, cache_epoch TEXT,
  guidance_run_id TEXT, window_id TEXT, prefix_hash TEXT, operation_hash TEXT, policy_version INTEGER, policy_content_hash TEXT,
  guidance_only INTEGER CHECK(guidance_only IN (0,1)), reconciliation TEXT CHECK(reconciliation IN ('received','not-received')),
  UNIQUE(run_id,seq), CHECK((payload IS NULL)=(hash IS NULL)),
  FOREIGN KEY(run_id,attempt_id) REFERENCES request_attempts(run_id,attempt_id),
  CHECK((attempt_id IS NOT NULL)=(agent_kind IS 'response' OR (kind='capture/step@v1' AND payload IS NOT NULL)
    OR kind IN ('model/request-attempt-started@v1','model/request-attempt-finished@v1','model/request-attempt-reconciled@v1'))),
  CHECK((assembly_id IS NOT NULL)=(kind='context/assembly@v1' AND payload IS NOT NULL)),
  CHECK((finish_reason IS NULL AND input_tokens IS NULL AND output_tokens IS NULL)
    OR (kind='model/request-attempt-finished@v1' AND payload IS NOT NULL)),
  CHECK((step_phase IS NOT NULL)=(kind='capture/step@v1' AND payload IS NOT NULL)),
  CHECK((step_kind IS NULL)=(step_phase IS NULL) AND (step_outcome IS NULL)=(step_phase IS NULL)
    AND (step_fallback_ordinal IS NULL)=(step_phase IS NULL)),
  CHECK((step_claim_head_id IS NOT NULL)=(step_phase IS 'verifier')),
  CHECK((step_call_id IS NOT NULL)=(step_kind IS 'tool')),
  CHECK(step_kind IS NOT 'tool' OR (step_phase IS 'verifier' AND step_outcome IS 'response'
    AND substr(source_event_id,15,1) IS '8')),
  CHECK((response_stop IS NOT NULL)=(agent_kind IS 'response')),
  CHECK((agent_kind IS NOT NULL)=(kind='agent/event@v1' AND payload IS NOT NULL)),
  CHECK((agent_terminal IS NOT NULL)=(agent_kind IS 'terminal')),
  CHECK((agent_route IS NOT NULL)=(agent_kind IS 'opened')),
  CHECK((file_observed IS NOT NULL)=(agent_kind IS 'tool-result')),
  CHECK((tool_outcome IS NOT NULL)=(agent_kind IS 'tool-result')),
  CHECK((source_owner IS NULL)=(source_event_id IS NULL)),
  CHECK((source_owner IS NOT NULL)=((kind='capture/step@v1' AND payload IS NOT NULL)
    OR coalesce(agent_kind IN ('response','tool-result','source-access'),0))),
  CHECK(discovery_grant_id IS NULL OR agent_kind IS 'opened' OR agent_kind IS 'source-access' OR agent_kind IS 'cache-epoch-opened'),
  CHECK(guidance_run_id IS NULL OR agent_kind IS 'opened' OR agent_kind IS 'cache-epoch-opened'),
  CHECK((window_id IS NOT NULL)=(agent_kind IS 'window-opened' OR agent_kind IS 'cache-epoch-opened')),
  CHECK((prefix_hash IS NOT NULL)=(agent_kind IS 'cache-epoch-opened')),
  CHECK((operation_hash IS NOT NULL)=(agent_kind IS 'cache-epoch-opened')),
  CHECK((policy_version IS NULL)=(policy_content_hash IS NULL) AND (policy_version IS NULL OR agent_kind IS 'cache-epoch-opened')),
  CHECK((cache_epoch IS NOT NULL)=(agent_kind IS 'cache-epoch-opened' OR agent_kind IS 'cache-epoch-invalidated')),
  CHECK((guidance_only IS NOT NULL)=(kind='run-authorized' AND payload IS NOT NULL)),
  CHECK((reconciliation IS NOT NULL)=(kind='model/request-attempt-reconciled@v1' AND payload IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX request_attempt_event_once ON request_events(attempt_id,kind)
  WHERE kind IN ('model/request-attempt-started@v1','model/request-attempt-finished@v1','model/request-attempt-reconciled@v1');
CREATE UNIQUE INDEX request_response_once ON request_events(attempt_id) WHERE agent_kind='response' OR step_kind='response';
CREATE UNIQUE INDEX request_capture_tool_once ON request_events(attempt_id,step_call_id) WHERE step_kind='tool';
CREATE TRIGGER request_capture_tool_owner BEFORE INSERT ON request_events
WHEN NEW.step_kind='tool' AND NOT EXISTS (
  SELECT 1 FROM request_events r WHERE r.attempt_id=NEW.attempt_id AND r.run_id=NEW.run_id
    AND r.step_kind='response' AND r.step_phase='verifier' AND r.step_outcome='response'
    AND r.source_owner=NEW.source_owner AND r.seq<NEW.seq
) BEGIN SELECT RAISE(ABORT,'capture-output-identity'); END;
CREATE INDEX request_source_access ON request_events(source_owner,source_event_id) WHERE agent_kind='source-access';
CREATE TABLE request_assemblies (
  assembly_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES request_runs(run_id), epoch INTEGER NOT NULL,
  route TEXT, model TEXT, policy_hash TEXT, estimator TEXT,
  identity_hash TEXT, payload_hash TEXT, byte_length INTEGER NOT NULL CHECK(byte_length>0),
  estimated_tokens INTEGER NOT NULL CHECK(estimated_tokens>0), budget TEXT, sources TEXT,
  used_memories TEXT,
  intent_event_id TEXT, intent_hash TEXT, zones TEXT, selection TEXT, degradation TEXT,
  state TEXT NOT NULL CHECK(state IN ('not-dispatched','unknown-sent','finished')),
  claim_head_event_id TEXT REFERENCES memory_events(event_id), context TEXT,
  capture_phase TEXT CHECK(capture_phase IN ('proposer','verifier','historian')),
  fallback_ordinal INTEGER CHECK(fallback_ordinal BETWEEN 0 AND 2),
  CHECK((capture_phase IS NULL)=(fallback_ordinal IS NULL)),
  UNIQUE(run_id,identity_hash)
) STRICT;
CREATE TABLE request_assembly_contexts (
  assembly_id TEXT PRIMARY KEY REFERENCES request_assemblies(assembly_id),
  selection_hash TEXT NOT NULL CHECK(length(selection_hash)=64),
  window_id TEXT NOT NULL, cache_epoch TEXT NOT NULL, prefix_hash TEXT NOT NULL CHECK(length(prefix_hash)=64),
  operation_hash TEXT NOT NULL CHECK(length(operation_hash)=64),
  policy_version INTEGER REFERENCES owner_policies(version) DEFERRABLE INITIALLY DEFERRED, policy_content_hash TEXT CHECK(length(policy_content_hash)=64),
  guidance_run_id TEXT REFERENCES request_runs(run_id), guidance_assembly_id TEXT REFERENCES request_assemblies(assembly_id),
  discovery_grant_id TEXT REFERENCES memory_discovery_grants(grant_id) DEFERRABLE INITIALLY DEFERRED,
  CHECK((policy_version IS NULL)=(policy_content_hash IS NULL)),
  CHECK((guidance_run_id IS NULL)=(guidance_assembly_id IS NULL))
) STRICT;
CREATE TABLE request_assembly_sources (
  assembly_id TEXT NOT NULL REFERENCES request_assemblies(assembly_id), ordinal INTEGER NOT NULL CHECK(ordinal>=0),
  session_id TEXT NOT NULL, branch_id TEXT NOT NULL, project_id TEXT REFERENCES projects(project_id),
  event_id TEXT NOT NULL, locator TEXT NOT NULL,
  hash TEXT NOT NULL CHECK(length(hash)=64), byte_length INTEGER NOT NULL CHECK(byte_length>0),
  content_hash TEXT NOT NULL CHECK(length(content_hash)=64),
  PRIMARY KEY(assembly_id,ordinal), FOREIGN KEY(session_id,branch_id) REFERENCES sessions(session_id,branch_id)
) STRICT;
CREATE TABLE request_assembly_memories (
  assembly_id TEXT NOT NULL REFERENCES request_assemblies(assembly_id),
  ordinal INTEGER NOT NULL CHECK(ordinal>=0),
  record_id TEXT NOT NULL REFERENCES memory_records(record_id),
  revision_id TEXT NOT NULL REFERENCES memory_revisions(revision_id),
  head_event_id TEXT NOT NULL REFERENCES memory_events(event_id),
  hash TEXT NOT NULL CHECK(length(hash)=64), content_hash TEXT NOT NULL CHECK(length(content_hash)=64),
  reason TEXT NOT NULL CHECK(reason IN ('selected-memory','retrieved-memory')),
  PRIMARY KEY(assembly_id,ordinal),
  UNIQUE(assembly_id,record_id),
  FOREIGN KEY(record_id,head_event_id,revision_id) REFERENCES memory_events(record_id,event_id,revision_id)
) STRICT;
CREATE INDEX request_assembly_memory_lookup ON request_assembly_memories(record_id,assembly_id);
CREATE TABLE request_attempts (
  attempt_id TEXT PRIMARY KEY REFERENCES execution_events(attempt_id),
  assembly_id TEXT NOT NULL REFERENCES request_assemblies(assembly_id),
  run_id TEXT NOT NULL REFERENCES request_runs(run_id), ordinal INTEGER NOT NULL CHECK(ordinal>0),
  payload_hash TEXT, byte_length INTEGER NOT NULL CHECK(byte_length>0), encoding TEXT,
  hash_algorithm TEXT, adapter_version TEXT, started_at TEXT NOT NULL, finished_at TEXT,
  outcome TEXT NOT NULL CHECK(outcome IN ('unknown-sent','received','cancelled-before-send')),
  UNIQUE(assembly_id,ordinal), UNIQUE(run_id,attempt_id)
) STRICT;
CREATE TABLE projects (project_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL) STRICT;
${fileProvenanceDDL}
CREATE TABLE project_rule_publications (
  publication_id TEXT PRIMARY KEY, rule_hash TEXT NOT NULL, binding_json TEXT NOT NULL, memory_refs TEXT NOT NULL,
  project_id TEXT NOT NULL, dev TEXT, ino TEXT, CHECK((dev IS NULL)=(ino IS NULL))
) STRICT;
CREATE TABLE project_resources (
  project_id TEXT NOT NULL REFERENCES projects(project_id), path TEXT NOT NULL, dev TEXT NOT NULL, ino TEXT NOT NULL,
  PRIMARY KEY(project_id,path)
) STRICT;
CREATE TABLE memory_discovery_grants (
  grant_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(session_id),
  intent_id TEXT NOT NULL, consent TEXT NOT NULL, consent_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('active','revoked')),
  max_results INTEGER NOT NULL CHECK(max_results>0 AND max_results<=128),
  used_results INTEGER NOT NULL DEFAULT 0 CHECK(used_results>=0 AND used_results<=max_results),
  max_bytes INTEGER NOT NULL CHECK(max_bytes>0 AND max_bytes<=1000000),
  used_bytes INTEGER NOT NULL DEFAULT 0 CHECK(used_bytes>=0 AND used_bytes<=max_bytes),
  max_queries INTEGER NOT NULL CHECK(max_queries>0 AND max_queries<=128),
  used_queries INTEGER NOT NULL DEFAULT 0 CHECK(used_queries>=0 AND used_queries<=max_queries),
  UNIQUE(session_id,intent_id)
) STRICT;
CREATE TABLE memory_discovery_projects (
  grant_id TEXT NOT NULL REFERENCES memory_discovery_grants(grant_id), project_id TEXT NOT NULL REFERENCES projects(project_id),
  PRIMARY KEY(grant_id,project_id)
) STRICT;
CREATE TABLE memory_discovery_targets (
  grant_id TEXT NOT NULL, project_id TEXT NOT NULL, agent TEXT, platform TEXT, component TEXT,
  CHECK(agent IS NOT NULL OR platform IS NOT NULL OR component IS NOT NULL),
  PRIMARY KEY(grant_id,project_id),
  FOREIGN KEY(grant_id,project_id) REFERENCES memory_discovery_projects(grant_id,project_id)
) STRICT;
CREATE TRIGGER immutable_discovery_targets_update BEFORE UPDATE ON memory_discovery_targets BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER immutable_discovery_targets_delete BEFORE DELETE ON memory_discovery_targets WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER immutable_discovery_grant BEFORE UPDATE ON memory_discovery_grants
WHEN NEW.grant_id!=OLD.grant_id OR NEW.owner_id!=OLD.owner_id OR NEW.session_id!=OLD.session_id
  OR NEW.intent_id!=OLD.intent_id OR NEW.consent!=OLD.consent OR NEW.consent_hash!=OLD.consent_hash
  OR NEW.max_results!=OLD.max_results OR NEW.max_bytes!=OLD.max_bytes OR (OLD.state='revoked' AND NEW.state!='revoked')
  OR NEW.used_results<OLD.used_results OR NEW.used_bytes<OLD.used_bytes
BEGIN SELECT RAISE(ABORT,'discovery-grant-immutable'); END;
CREATE TRIGGER immutable_discovery_projects_update BEFORE UPDATE ON memory_discovery_projects BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER immutable_discovery_projects_delete BEFORE DELETE ON memory_discovery_projects WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TABLE request_source_grants (
  event_id TEXT NOT NULL REFERENCES request_events(event_id), ordinal INTEGER NOT NULL CHECK(ordinal>=0),
  grant_id TEXT NOT NULL REFERENCES memory_discovery_grants(grant_id),
  PRIMARY KEY(event_id,ordinal), UNIQUE(event_id,grant_id)
) STRICT;
CREATE TABLE source_query_receipts (
  grant_id TEXT NOT NULL REFERENCES memory_discovery_grants(grant_id), query_id TEXT NOT NULL,
  request_hash TEXT NOT NULL, page_hash TEXT NOT NULL, result_count INTEGER NOT NULL CHECK(result_count>=0),
  byte_length INTEGER NOT NULL CHECK(byte_length>=0), receipt_hash TEXT NOT NULL, result_refs TEXT NOT NULL,
  PRIMARY KEY(grant_id,query_id)
) STRICT;
CREATE TABLE workspaces (workspace_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL) STRICT;
CREATE TABLE workspace_projects (
  workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), project_id TEXT NOT NULL UNIQUE REFERENCES projects(project_id),
  PRIMARY KEY(workspace_id,project_id)
) STRICT;
CREATE TABLE memory_scopes (
  kind TEXT NOT NULL CHECK(kind IN ('project','workspace','personal','session')), scope_id TEXT NOT NULL,
  resolved INTEGER NOT NULL CHECK(resolved IN (0,1)), owner_id TEXT NOT NULL,
  project_id TEXT REFERENCES projects(project_id), session_id TEXT REFERENCES sessions(session_id), workspace_id TEXT REFERENCES workspaces(workspace_id),
  CHECK((kind='project' AND scope_id=project_id AND project_id IS NOT NULL AND session_id IS NULL AND workspace_id IS NULL AND resolved=1)
    OR (kind='workspace' AND scope_id=workspace_id AND workspace_id IS NOT NULL AND project_id IS NULL AND session_id IS NULL AND resolved=1)
    OR (kind='personal' AND scope_id=owner_id AND project_id IS NULL AND session_id IS NULL AND workspace_id IS NULL AND resolved=1)
    OR (kind='session' AND scope_id=session_id AND session_id IS NOT NULL AND project_id IS NULL AND workspace_id IS NULL AND resolved=0)),
  PRIMARY KEY(kind,scope_id), UNIQUE(kind,scope_id,resolved)
) STRICT;
CREATE TABLE memory_records (
  record_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, claim_key TEXT NOT NULL, source_lineage TEXT NOT NULL, created_at TEXT NOT NULL
) STRICT;
CREATE TABLE memory_revisions (
  revision_id TEXT PRIMARY KEY, record_id TEXT NOT NULL REFERENCES memory_records(record_id), revision INTEGER NOT NULL CHECK(revision > 0),
  content TEXT NOT NULL, content_hash TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('fact','preference','decision','insight','episode')),
  valid_from TEXT, valid_until TEXT, source_project_id TEXT REFERENCES projects(project_id),
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('project','workspace','personal','session')), scope_id TEXT NOT NULL,
  scope_resolved INTEGER NOT NULL CHECK(scope_resolved IN (0,1)), source_json TEXT NOT NULL,
  source_event_id TEXT NOT NULL, source_hash TEXT NOT NULL, source_content_hash TEXT NOT NULL, source_locator TEXT NOT NULL,
  UNIQUE(record_id, revision), UNIQUE(record_id,revision_id),
  FOREIGN KEY(scope_kind,scope_id,scope_resolved) REFERENCES memory_scopes(kind,scope_id,resolved)
) STRICT;
CREATE TABLE memory_applicability (
  revision_id TEXT NOT NULL REFERENCES memory_revisions(revision_id), ordinal INTEGER NOT NULL CHECK(ordinal>=0), value TEXT NOT NULL,
  PRIMARY KEY(revision_id,ordinal), UNIQUE(revision_id,value)
) STRICT;
CREATE TABLE capture_jobs (
  job_id TEXT PRIMARY KEY, source_event_id TEXT NOT NULL, record_id TEXT UNIQUE REFERENCES memory_records(record_id),
  status TEXT NOT NULL CHECK(status IN ('pending','captured','complete')), payload TEXT NOT NULL, payload_hash TEXT NOT NULL, created_at TEXT NOT NULL,
  source_owner TEXT NOT NULL REFERENCES sessions(session_id), consumer TEXT NOT NULL DEFAULT 'memory' CHECK(consumer IN ('memory','historian')),
  task_id TEXT, task_input_event_id TEXT,
  source_project_id TEXT, scope_kind TEXT NOT NULL CHECK(scope_kind IN ('personal','workspace','project','session')),
  scope_id TEXT NOT NULL, scope_resolved INTEGER NOT NULL CHECK(scope_resolved IN (0,1)),
  boundary_run_id TEXT, end_response INTEGER CHECK(end_response>0), original_source_identity TEXT UNIQUE,
  lane TEXT CHECK(lane IS NULL OR lane IN ('normal-capture','historian','reverification','owner-untyped','owner-fast-lane','synthetic-fresh-rebuild')),
  target_record_id TEXT REFERENCES memory_records(record_id),
  expected_head_id TEXT REFERENCES memory_events(event_id),
  CHECK((consumer='historian')=(end_response IS NOT NULL)), CHECK((consumer='historian')=(lane IS 'historian')),
  CHECK(end_response IS NULL OR boundary_run_id IS NOT NULL),
  CHECK(record_id IS NULL OR target_record_id IS record_id),
  CHECK((expected_head_id IS NOT NULL)=(lane IS 'reverification')),
  CHECK(expected_head_id IS NULL OR target_record_id IS NOT NULL),
  UNIQUE(source_owner,source_event_id,consumer), CHECK((status='pending')=(record_id IS NULL)),
  CHECK(task_input_event_id IS NULL OR task_id IS NOT NULL),
  FOREIGN KEY(scope_kind,scope_id,scope_resolved) REFERENCES memory_scopes(kind,scope_id,resolved),
  FOREIGN KEY(source_owner,task_id) REFERENCES intent_tasks(session_id,task_id),
  FOREIGN KEY(source_owner,task_input_event_id) REFERENCES source_appends(source_owner,source_event_id),
  FOREIGN KEY(target_record_id,expected_head_id) REFERENCES memory_events(record_id,event_id)
) STRICT;
CREATE INDEX capture_jobs_consumer ON capture_jobs(source_owner,consumer,boundary_run_id);
CREATE INDEX capture_jobs_task ON capture_jobs(source_owner,consumer,task_id);
CREATE TABLE capture_job_sources (
  job_id TEXT NOT NULL REFERENCES capture_jobs(job_id), ordinal INTEGER NOT NULL CHECK(ordinal>=0),
  source_owner TEXT NOT NULL REFERENCES sessions(session_id), source_event_id TEXT NOT NULL,
  ref_json TEXT NOT NULL, digest TEXT NOT NULL,
  PRIMARY KEY(job_id,ordinal), UNIQUE(job_id,source_owner,source_event_id)
) STRICT;
CREATE TABLE compartments (
  job_id TEXT PRIMARY KEY REFERENCES capture_jobs(job_id), source_json TEXT NOT NULL,
  attempt_id TEXT NOT NULL REFERENCES request_attempts(attempt_id), hash TEXT NOT NULL
) STRICT;
CREATE TABLE capture_scope_resolutions (
  job_id TEXT PRIMARY KEY REFERENCES capture_jobs(job_id), session_id TEXT NOT NULL REFERENCES session_project_bindings(session_id),
  project_id TEXT NOT NULL REFERENCES projects(project_id), record_id TEXT REFERENCES memory_records(record_id),
  original_head_id TEXT REFERENCES memory_events(event_id), resolution_event_id TEXT REFERENCES memory_events(event_id) DEFERRABLE INITIALLY DEFERRED,
  payload TEXT NOT NULL, payload_hash TEXT NOT NULL, UNIQUE(job_id,session_id)
) STRICT;
CREATE TABLE capture_scope_sources (
  job_id TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK(ordinal>=0), source_owner TEXT NOT NULL, source_event_id TEXT NOT NULL,
  PRIMARY KEY(job_id,ordinal), UNIQUE(job_id,source_owner,source_event_id),
  FOREIGN KEY(job_id,source_owner) REFERENCES capture_scope_resolutions(job_id,session_id),
  FOREIGN KEY(source_owner,source_event_id) REFERENCES source_appends(source_owner,source_event_id)
) STRICT;
CREATE INDEX capture_scope_source_lookup ON capture_scope_sources(source_owner,source_event_id);
CREATE TABLE capture_work (
  job_id TEXT PRIMARY KEY REFERENCES capture_jobs(job_id), stage TEXT NOT NULL CHECK(stage IN ('pending','proposing','verifying','comparing','complete','blocked','unknown')),
  reason TEXT, record_id TEXT REFERENCES memory_records(record_id), expected_head_id TEXT REFERENCES memory_events(event_id),
  lease_token TEXT, lease_activity TEXT REFERENCES owner_activities(id), lease_until INTEGER NOT NULL,
  generation INTEGER NOT NULL CHECK(generation>0), budget TEXT, budget_hash TEXT,
  ${budgetColumns},
  deadline INTEGER NOT NULL,
  source_calls INTEGER NOT NULL DEFAULT 0 CHECK(source_calls>=0), source_bytes INTEGER NOT NULL DEFAULT 0 CHECK(source_bytes>=0),
  run_id TEXT UNIQUE REFERENCES request_runs(run_id), config_hash TEXT,
  comparison_event_id TEXT REFERENCES memory_events(event_id),
  CHECK(stage!='comparing' OR (record_id IS NOT NULL AND expected_head_id IS NOT NULL AND comparison_event_id IS NOT NULL)),
  CHECK(comparison_event_id IS NULL OR record_id IS NOT NULL),
  CHECK((lease_token IS NULL)=(lease_activity IS NULL)),
  CHECK((budget IS NULL AND run_id IS NULL AND lease_token IS NULL AND deadline=0
    AND budget_hash IS NULL AND context_limit IS NULL AND output_reserve IS NULL AND safety_margin IS NULL
    AND max_model_attempts IS NULL AND max_tool_calls IS NULL AND max_total_tokens IS NULL AND wall_clock_ms IS NULL AND tool_timeout_ms IS NULL)
    OR (budget IS NOT NULL AND budget_hash IS NOT NULL AND context_limit IS NOT NULL AND output_reserve IS NOT NULL AND safety_margin IS NOT NULL
      AND max_model_attempts IS NOT NULL AND max_tool_calls IS NOT NULL AND max_total_tokens IS NOT NULL
      AND wall_clock_ms IS NOT NULL AND tool_timeout_ms IS NOT NULL AND output_reserve+safety_margin<context_limit))
) STRICT;
CREATE TABLE capture_work_sources (
  job_id TEXT NOT NULL REFERENCES capture_work(job_id), ordinal INTEGER NOT NULL CHECK(ordinal>=0),
  source_owner TEXT NOT NULL REFERENCES sessions(session_id), source_event_id TEXT NOT NULL,
  unit_id TEXT REFERENCES source_units(unit_id),
  start_offset INTEGER NOT NULL CHECK(start_offset>=0), end_offset INTEGER NOT NULL CHECK(end_offset>start_offset),
  expanded INTEGER NOT NULL DEFAULT 0 CHECK(expanded IN (0,1)),
  expanded_offset INTEGER, expanded_limit INTEGER,
  ref_json TEXT NOT NULL, digest TEXT NOT NULL, expanded_hash TEXT,
  PRIMARY KEY(job_id,ordinal),
  UNIQUE(job_id,source_owner,source_event_id,start_offset,end_offset),
  CHECK((expanded=0 AND expanded_offset IS NULL AND expanded_limit IS NULL AND expanded_hash IS NULL)
    OR (expanded=1 AND expanded_offset IS NOT NULL AND expanded_limit IS NOT NULL
      AND expanded_offset>=start_offset AND expanded_offset<end_offset
      AND expanded_limit>0 AND expanded_limit<=4096 AND expanded_hash IS NOT NULL))
) STRICT;
CREATE TABLE provenance_refs (
  ref_id TEXT PRIMARY KEY, record_id TEXT NOT NULL REFERENCES memory_records(record_id), revision_id TEXT NOT NULL REFERENCES memory_revisions(revision_id),
  owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, source_json TEXT NOT NULL, source_event_id TEXT NOT NULL, locator TEXT NOT NULL,
  content_hash TEXT NOT NULL, payload TEXT NOT NULL, payload_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('source','context','corroboration')),
  FOREIGN KEY(record_id,revision_id) REFERENCES memory_revisions(record_id,revision_id)
) STRICT;
CREATE TABLE memory_heads (
  record_id TEXT PRIMARY KEY REFERENCES memory_records(record_id), revision_id TEXT NOT NULL REFERENCES memory_revisions(revision_id),
  lifecycle TEXT NOT NULL CHECK(lifecycle IN ('candidate','active','superseded','rejected','tombstoned')),
  verification TEXT NOT NULL CHECK(verification IN ('unverified','verified','conflicted','stale')),
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('project','workspace','personal','session')), scope_id TEXT NOT NULL,
  scope_resolved INTEGER NOT NULL CHECK(scope_resolved IN (0,1)), head_event_id TEXT NOT NULL,
  snapshot TEXT NOT NULL, snapshot_hash TEXT NOT NULL, conflict_set_id TEXT REFERENCES conflict_sets(conflict_set_id),
  verification_run_id TEXT,
  CHECK(verification!='verified' OR verification_run_id IS NOT NULL),
  FOREIGN KEY(record_id,revision_id,verification_run_id) REFERENCES verification_runs(record_id,revision_id,run_id),
  FOREIGN KEY(conflict_set_id,record_id) REFERENCES conflict_members(conflict_set_id,record_id),
  FOREIGN KEY(record_id,revision_id) REFERENCES memory_revisions(record_id,revision_id),
  FOREIGN KEY(record_id,head_event_id,revision_id) REFERENCES memory_events(record_id,event_id,revision_id),
  FOREIGN KEY(scope_kind,scope_id,scope_resolved) REFERENCES memory_scopes(kind,scope_id,resolved)
) STRICT;
CREATE TABLE memory_events (
  event_id TEXT PRIMARY KEY, record_id TEXT REFERENCES memory_records(record_id), seq INTEGER CHECK(seq > 0), kind TEXT NOT NULL CHECK(kind IN ('capture','resolve-scope','verify','activate','correct','auto-revise','forget','restore','conflict','rollback','comparison','corroborate','reject','supersede','stale','purge-logical-commit','purge-cleanup-incomplete')),
  revision_id TEXT REFERENCES memory_revisions(revision_id), before_snapshot TEXT, after_snapshot TEXT,
  request_hash TEXT UNIQUE, origin_host_id TEXT, origin_seq INTEGER CHECK(origin_seq>0),
  batch_id TEXT REFERENCES activation_batches(batch_id) DEFERRABLE INITIALLY DEFERRED,
  target_event_id TEXT,
  verification_run_id TEXT UNIQUE, comparison_origin_id TEXT, same_claim_candidate_id TEXT REFERENCES memory_records(record_id),
  same_claim_candidate_head_id TEXT REFERENCES memory_events(event_id),
  replacement_peer_id TEXT REFERENCES memory_records(record_id),
  replacement_peer_head_id TEXT REFERENCES memory_events(event_id),
  comparison_job_id TEXT REFERENCES capture_jobs(job_id),
  comparison_peer_id TEXT REFERENCES memory_records(record_id),
  comparison_peer_revision_id TEXT REFERENCES memory_revisions(revision_id),
  comparison_peer_head_id TEXT REFERENCES memory_events(event_id),
  comparison_peer_index INTEGER CHECK(comparison_peer_index>=0),
  comparison_next_relation TEXT CHECK(comparison_next_relation IN ('same-claim','distinct','supersedes','superseded-by','conflict')),
  comparison_event_id TEXT REFERENCES memory_events(event_id), duplicate_of TEXT REFERENCES memory_records(record_id),
  superseded_by TEXT REFERENCES memory_records(record_id),
  feedback_id TEXT REFERENCES feedback_events(feedback_id),
  comparison_relation TEXT CHECK(comparison_relation IN ('same-claim','distinct','supersedes','superseded-by','conflict')),
  lane TEXT CHECK(lane IS NULL OR lane IN ('normal-capture','historian','reverification','owner-untyped','owner-fast-lane','synthetic-fresh-rebuild')),
  automatic INTEGER NOT NULL DEFAULT 0 CHECK(automatic IN (0,1)),
  payload TEXT, payload_hash TEXT, source_event_id TEXT, created_at TEXT NOT NULL,
  batch_ordinal INTEGER CHECK(batch_ordinal>=0),
  operation_id TEXT REFERENCES pending_operations(operation_id), receipt_id TEXT UNIQUE, receipt_payload TEXT, receipt_hash TEXT,
  CHECK((record_id IS NOT NULL AND seq IS NOT NULL AND revision_id IS NOT NULL AND after_snapshot IS NOT NULL
    AND request_hash IS NOT NULL AND origin_host_id IS NOT NULL AND origin_seq IS NOT NULL
    AND payload IS NOT NULL AND payload_hash IS NOT NULL AND source_event_id IS NOT NULL AND kind NOT IN ('purge-logical-commit','purge-cleanup-incomplete'))
    OR (record_id IS NULL AND seq IS NULL AND revision_id IS NULL AND before_snapshot IS NULL AND after_snapshot IS NULL
      AND request_hash IS NULL AND origin_host_id IS NULL AND origin_seq IS NULL AND payload IS NULL AND payload_hash IS NULL
      AND source_event_id IS NULL AND batch_id IS NULL AND target_event_id IS NULL AND receipt_id IS NOT NULL
      AND kind IN ('correct','forget','restore','rollback','purge-logical-commit','purge-cleanup-incomplete'))),
  CHECK((batch_id IS NULL)=(batch_ordinal IS NULL)),
  CHECK((comparison_origin_id IS NOT NULL)=(kind='comparison')),
  CHECK((comparison_job_id IS NOT NULL)=(kind='comparison')),
  CHECK((comparison_peer_index IS NOT NULL)=(kind='comparison')),
  CHECK((comparison_next_relation IS NOT NULL)=(kind='comparison')),
  CHECK(verification_run_id IS NULL OR kind IN ('verify','auto-revise','comparison')),
  CHECK(kind NOT IN ('verify','auto-revise') OR verification_run_id IS NOT NULL),
  CHECK((comparison_relation IS NOT NULL)=(kind='comparison' AND verification_run_id IS NOT NULL)),
  CHECK((comparison_peer_id IS NOT NULL)=(kind='comparison' AND verification_run_id IS NOT NULL)),
  CHECK((comparison_peer_revision_id IS NOT NULL)=(comparison_peer_id IS NOT NULL)),
  CHECK((comparison_peer_head_id IS NOT NULL)=(comparison_peer_id IS NOT NULL)),
  CHECK(same_claim_candidate_id IS NULL OR comparison_relation IS 'same-claim'),
  CHECK((same_claim_candidate_head_id IS NOT NULL)=(same_claim_candidate_id IS NOT NULL)),
  CHECK(same_claim_candidate_id IS NULL OR (same_claim_candidate_id=comparison_peer_id AND same_claim_candidate_head_id=comparison_peer_head_id)),
  CHECK((replacement_peer_id IS NOT NULL)=(replacement_peer_head_id IS NOT NULL)),
  CHECK(replacement_peer_id IS NULL OR (comparison_relation IS 'supersedes' AND replacement_peer_id=comparison_peer_id AND replacement_peer_head_id=comparison_peer_head_id)),
  CHECK(duplicate_of IS NULL OR (kind='reject' AND comparison_event_id IS NOT NULL)),
  CHECK((superseded_by IS NOT NULL)=(kind='supersede')),
  CHECK(lane IS NULL OR kind IN ('capture','resolve-scope','verify','activate')),
  CHECK(record_id IS NOT NULL OR (comparison_event_id IS NULL AND feedback_id IS NULL AND lane IS NULL AND automatic=0 AND superseded_by IS NULL)),
  FOREIGN KEY(record_id,revision_id,verification_run_id) REFERENCES verification_runs(record_id,revision_id,run_id),
  FOREIGN KEY(record_id,comparison_origin_id) REFERENCES memory_events(record_id,event_id),
  FOREIGN KEY(comparison_peer_id,comparison_peer_head_id,comparison_peer_revision_id) REFERENCES memory_events(record_id,event_id,revision_id),
  FOREIGN KEY(same_claim_candidate_id,same_claim_candidate_head_id) REFERENCES memory_events(record_id,event_id),
  FOREIGN KEY(replacement_peer_id,replacement_peer_head_id) REFERENCES memory_events(record_id,event_id),
  CHECK((receipt_id IS NULL AND receipt_payload IS NULL AND receipt_hash IS NULL AND operation_id IS NULL)
    OR (receipt_id IS NOT NULL AND receipt_payload IS NOT NULL AND receipt_hash IS NOT NULL)),
  UNIQUE(batch_id,batch_ordinal), UNIQUE(batch_id,record_id), UNIQUE(record_id, seq),
  UNIQUE(origin_host_id,origin_seq),
  UNIQUE(record_id,event_id,revision_id), UNIQUE(record_id,event_id),
  FOREIGN KEY(record_id,target_event_id) REFERENCES memory_events(record_id,event_id),
  FOREIGN KEY(record_id,revision_id) REFERENCES memory_revisions(record_id,revision_id)
) STRICT;
CREATE TABLE comparison_peers (
  event_id TEXT NOT NULL REFERENCES memory_events(event_id),
  ordinal INTEGER NOT NULL CHECK(ordinal>=0),
  peer_record_id TEXT NOT NULL REFERENCES memory_records(record_id),
  peer_revision_id TEXT NOT NULL REFERENCES memory_revisions(revision_id),
  peer_head_id TEXT NOT NULL REFERENCES memory_events(event_id),
  PRIMARY KEY(event_id,ordinal),
  UNIQUE(event_id,peer_record_id),
  FOREIGN KEY(peer_record_id,peer_head_id,peer_revision_id) REFERENCES memory_events(record_id,event_id,revision_id)
) STRICT;
CREATE TRIGGER comparison_peers_checkpoint BEFORE INSERT ON comparison_peers
WHEN NOT EXISTS (SELECT 1 FROM memory_events WHERE event_id=NEW.event_id AND kind='comparison' AND verification_run_id IS NULL)
BEGIN SELECT RAISE(ABORT,'comparison-evidence-gap'); END;
CREATE TABLE host_presentations (
  presentation_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, branch_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK(ordinal>0), epoch INTEGER NOT NULL CHECK(epoch>0), token TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK(kind IN ('inspect','correct','forget','restore','rollback')),
  operation_id TEXT UNIQUE REFERENCES pending_operations(operation_id) DEFERRABLE INITIALLY DEFERRED,
  originating_id TEXT REFERENCES host_presentations(presentation_id), supersedes_operation_id TEXT REFERENCES pending_operations(operation_id),
  batch_id TEXT REFERENCES activation_batches(batch_id), batch_digest TEXT,
  payload TEXT NOT NULL, payload_hash TEXT NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0 CHECK(acknowledged IN (0,1)),
  CHECK((kind='inspect' AND operation_id IS NULL AND originating_id IS NULL) OR (kind!='inspect' AND operation_id IS NOT NULL AND originating_id IS NOT NULL)),
  CHECK((batch_id IS NULL)=(batch_digest IS NULL)),
  FOREIGN KEY(session_id,branch_id) REFERENCES sessions(session_id,branch_id),
  FOREIGN KEY(session_id,originating_id) REFERENCES host_presentations(session_id,presentation_id),
  FOREIGN KEY(session_id,supersedes_operation_id) REFERENCES pending_operations(session_id,operation_id),
  UNIQUE(session_id,ordinal), UNIQUE(session_id,presentation_id), UNIQUE(operation_id,presentation_id)
) STRICT;
CREATE TABLE presentation_targets (
  presentation_id TEXT NOT NULL REFERENCES host_presentations(presentation_id), ordinal INTEGER NOT NULL CHECK(ordinal>=0),
  record_id TEXT NOT NULL, revision_id TEXT NOT NULL, head_event_id TEXT NOT NULL,
  lifecycle TEXT NOT NULL, verification TEXT NOT NULL, scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL,
  selected_event_id TEXT, snapshot TEXT NOT NULL, snapshot_hash TEXT NOT NULL, update_event_id TEXT UNIQUE,
  PRIMARY KEY(presentation_id,ordinal), UNIQUE(presentation_id,record_id),
  FOREIGN KEY(record_id,head_event_id,revision_id) REFERENCES memory_events(record_id,event_id,revision_id),
  FOREIGN KEY(record_id,selected_event_id) REFERENCES memory_events(record_id,event_id),
  FOREIGN KEY(scope_kind,scope_id) REFERENCES memory_scopes(kind,scope_id)
) STRICT;
CREATE TRIGGER presentation_event_reservation BEFORE INSERT ON presentation_targets
WHEN (SELECT kind='inspect' FROM host_presentations WHERE presentation_id=NEW.presentation_id) != (NEW.update_event_id IS NULL)
BEGIN SELECT RAISE(ABORT,'presentation-event-mismatch'); END;
CREATE TABLE purge_receipts (
  operation_id TEXT PRIMARY KEY REFERENCES pending_operations(operation_id),
  store_id TEXT NOT NULL REFERENCES owner_fences(store_id), epoch INTEGER NOT NULL CHECK(epoch>0),
  receipt_hash TEXT NOT NULL CHECK(length(receipt_hash)=64), UNIQUE(store_id,epoch)
) STRICT;
CREATE TABLE pending_operations (
  operation_id TEXT PRIMARY KEY, session_id TEXT, presentation_id TEXT UNIQUE,
  state TEXT NOT NULL CHECK(state IN ('pending','committed','superseded','cancelled','stale','no_op','unavailable','error','cleaning')),
  result TEXT, result_hash TEXT, presentation_hash TEXT,
  kind TEXT NOT NULL DEFAULT 'memory' CHECK(kind IN ('memory','purge')), continuation TEXT, continuation_hash TEXT,
  cleanup_plan_hash TEXT CHECK(cleanup_plan_hash IS NULL OR (length(cleanup_plan_hash)=64 AND cleanup_phase IS 'external-cleanup')),
  cleanup_set_hash TEXT CHECK(length(cleanup_set_hash)=64),
  cleanup_phase TEXT CHECK(cleanup_phase IN ('external-cleanup','sqlite-maintenance')),
  CHECK((cleanup_set_hash IS NOT NULL)=(cleanup_phase IS 'external-cleanup')),
  CHECK((state='cleaning')=(cleanup_phase IS NOT NULL)),
  CHECK(cleanup_phase IS NULL OR (cleanup_phase='external-cleanup')=(presentation_hash IS NOT NULL)),
  CHECK((kind='memory' AND session_id IS NOT NULL AND presentation_id IS NOT NULL AND presentation_hash IS NOT NULL
    AND state!='cleaning' AND continuation IS NULL AND continuation_hash IS NULL)
    OR (kind='purge' AND session_id IS NULL AND presentation_id IS NULL
      AND ((state='cleaning' AND continuation IS NOT NULL AND continuation_hash IS NOT NULL)
        OR (state='committed' AND continuation IS NULL AND continuation_hash IS NULL AND presentation_hash IS NULL)))),
  CHECK((state='pending' AND result IS NULL AND result_hash IS NULL) OR (state!='pending' AND result IS NOT NULL AND result_hash IS NOT NULL)),
  FOREIGN KEY(session_id,presentation_id) REFERENCES host_presentations(session_id,presentation_id),
  UNIQUE(session_id,operation_id),
  FOREIGN KEY(operation_id,presentation_id) REFERENCES host_presentations(operation_id,presentation_id)
) STRICT;
CREATE TABLE host_operation_delivery (
  operation_id TEXT PRIMARY KEY REFERENCES pending_operations(operation_id), summary_event_id TEXT NOT NULL UNIQUE CHECK(substr(summary_event_id,15,1)='8'),
  owner_ack INTEGER NOT NULL DEFAULT 0 CHECK(owner_ack IN (0,1)),
  approval_source TEXT, approval_hash TEXT, model_source TEXT, model_hash TEXT,
  CHECK((approval_source IS NULL)=(approval_hash IS NULL)), CHECK((model_source IS NULL)=(model_hash IS NULL))
) STRICT;
CREATE TRIGGER operation_delivery_monotonic BEFORE UPDATE ON host_operation_delivery
WHEN NEW.operation_id IS NOT OLD.operation_id OR NEW.summary_event_id IS NOT OLD.summary_event_id OR NEW.owner_ack<OLD.owner_ack
  OR (OLD.approval_source IS NOT NULL AND (NEW.approval_source IS NOT OLD.approval_source OR NEW.approval_hash IS NOT OLD.approval_hash))
  OR (OLD.model_source IS NOT NULL AND (NEW.model_source IS NOT OLD.model_source OR NEW.model_hash IS NOT OLD.model_hash))
BEGIN SELECT RAISE(ABORT,'operation-delivery-monotonic'); END;
CREATE TRIGGER immutable_operation_delivery_delete BEFORE DELETE ON host_operation_delivery WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER operation_event_target BEFORE INSERT ON memory_events
WHEN NEW.operation_id IS NOT NULL AND NEW.kind NOT IN ('purge-logical-commit','purge-cleanup-incomplete') AND NOT EXISTS (
  SELECT 1 FROM pending_operations o JOIN host_presentations p ON p.presentation_id=o.presentation_id
  JOIN presentation_targets t ON t.presentation_id=p.presentation_id
  WHERE o.operation_id=NEW.operation_id AND o.state='pending' AND p.kind=NEW.kind AND o.presentation_hash=p.payload_hash
    AND t.record_id=NEW.record_id AND t.snapshot=NEW.before_snapshot AND t.update_event_id=NEW.event_id
    AND t.selected_event_id IS NEW.target_event_id
)
BEGIN SELECT RAISE(ABORT,'operation-target-mismatch'); END;
CREATE UNIQUE INDEX session_pending ON pending_operations(session_id) WHERE state='pending';
CREATE TRIGGER settled_operation_immutable BEFORE UPDATE ON pending_operations
WHEN (OLD.state!='pending' AND NOT (euler_purge_writer()=1 AND OLD.kind='purge' AND OLD.state='cleaning'
    AND NEW.kind=OLD.kind AND NEW.state IN ('cleaning','committed') AND NEW.result IS OLD.result AND NEW.result_hash IS OLD.result_hash))
  OR NEW.operation_id IS NOT OLD.operation_id OR NEW.session_id IS NOT OLD.session_id OR NEW.presentation_id IS NOT OLD.presentation_id
  OR (NEW.presentation_hash IS NOT OLD.presentation_hash AND NOT (euler_purge_writer()=1 AND OLD.kind='purge'
    AND OLD.state='cleaning' AND NEW.presentation_hash IS NULL))
BEGIN SELECT RAISE(ABORT,'settled-operation-immutable'); END;
CREATE TABLE activation_batches (
  batch_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL,
  member_count INTEGER NOT NULL CHECK(member_count>0 AND member_count<=32), payload TEXT NOT NULL, payload_hash TEXT NOT NULL,
  FOREIGN KEY(scope_kind,scope_id) REFERENCES memory_scopes(kind,scope_id)
) STRICT;
CREATE TABLE projection_jobs (
  job_id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('search','host-info')), event_id TEXT NOT NULL REFERENCES memory_events(event_id),
  owner_id TEXT NOT NULL, scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL, batch_id TEXT,
  payload TEXT NOT NULL, payload_hash TEXT NOT NULL, UNIQUE(kind,event_id)
) STRICT;
CREATE TABLE host_info_batches (
  batch_id TEXT PRIMARY KEY REFERENCES activation_batches(batch_id), job_id TEXT NOT NULL UNIQUE REFERENCES projection_jobs(job_id),
  owner_id TEXT NOT NULL, scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL, digest TEXT NOT NULL,
  member_count INTEGER NOT NULL CHECK(member_count>0 AND member_count<=32),
  delivery TEXT NOT NULL CHECK(delivery IN ('pending','delivered')), entry_id TEXT, entry_hash TEXT, delivered_at TEXT,
  read_state TEXT NOT NULL CHECK(read_state IN ('unread','read')), read_at TEXT, registered_at TEXT NOT NULL,
  CHECK((delivery='pending' AND entry_id IS NULL AND entry_hash IS NULL AND delivered_at IS NULL)
    OR (delivery='delivered' AND entry_id IS NOT NULL AND entry_hash IS NOT NULL AND delivered_at IS NOT NULL)),
  CHECK((read_state='unread' AND read_at IS NULL) OR (read_state='read' AND read_at IS NOT NULL AND delivery='delivered'))
) STRICT;
CREATE TABLE source_appends (
  ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
  source_owner TEXT NOT NULL REFERENCES sessions(session_id), source_event_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','durable')), payload TEXT NOT NULL, payload_hash TEXT NOT NULL,
  task_id TEXT, task_hash TEXT NOT NULL,
  UNIQUE(source_owner,source_event_id),
  FOREIGN KEY(source_owner,task_id) REFERENCES intent_tasks(session_id,task_id)
) STRICT;
CREATE UNIQUE INDEX one_source_append_pending ON source_appends(source_owner) WHERE status='pending';
CREATE TRIGGER immutable_source_appends_update BEFORE UPDATE ON source_appends
WHEN NEW.source_owner IS NOT OLD.source_owner OR NEW.source_event_id IS NOT OLD.source_event_id
  OR NEW.ordinal IS NOT OLD.ordinal OR NEW.task_id IS NOT OLD.task_id OR NEW.task_hash IS NOT OLD.task_hash
  OR OLD.status!='pending' OR NEW.status!='durable'
BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER immutable_source_appends_delete BEFORE DELETE ON source_appends WHEN euler_purge_writer()!=1
BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TABLE source_units (
  unit_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(project_id),
  source_owner TEXT NOT NULL REFERENCES sessions(session_id), source_event_id TEXT NOT NULL,
  source_host_id TEXT NOT NULL, source_project_id TEXT NOT NULL REFERENCES projects(project_id), source_branch_id TEXT NOT NULL,
  source_locator TEXT NOT NULL, source_hash TEXT NOT NULL, source_byte_length INTEGER NOT NULL CHECK(source_byte_length>0),
  source_content_hash TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('source','report-section','handoff')), version INTEGER NOT NULL CHECK(version>0),
  supersedes TEXT REFERENCES source_units(unit_id), offset INTEGER NOT NULL CHECK(offset>=0),
  length INTEGER NOT NULL CHECK(length>0 AND length<=4096), content_hash TEXT NOT NULL,
  approval_event_id TEXT NOT NULL, approval_locator TEXT NOT NULL, approval_hash TEXT NOT NULL,
  approval_byte_length INTEGER NOT NULL CHECK(approval_byte_length>0), approval_content_hash TEXT NOT NULL,
  payload TEXT NOT NULL, payload_hash TEXT NOT NULL, request_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
) STRICT;
CREATE INDEX source_units_project ON source_units(owner_id,project_id,unit_id);
CREATE INDEX source_units_source ON source_units(source_owner,source_event_id);
CREATE TRIGGER immutable_source_units_update BEFORE UPDATE ON source_units BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER immutable_source_units_delete BEFORE DELETE ON source_units WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TABLE source_projection_jobs (
  job_id TEXT PRIMARY KEY, owner_kind TEXT NOT NULL CHECK(owner_kind IN ('session','proposal')),
  unit_id TEXT NOT NULL, owner_id TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(project_id),
  generation INTEGER NOT NULL CHECK(generation>0), content_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','done','failed')),
  created_at TEXT NOT NULL, processed_at TEXT, reason TEXT,
  UNIQUE(owner_kind,unit_id,generation)
) STRICT;
CREATE INDEX source_projection_pending ON source_projection_jobs(status,project_id,owner_kind,unit_id);
CREATE TRIGGER source_projection_job_guard BEFORE UPDATE ON source_projection_jobs
WHEN NEW.job_id IS NOT OLD.job_id OR NEW.owner_kind IS NOT OLD.owner_kind OR NEW.unit_id IS NOT OLD.unit_id
  OR NEW.owner_id IS NOT OLD.owner_id OR NEW.project_id IS NOT OLD.project_id OR NEW.generation IS NOT OLD.generation
  OR NEW.content_hash IS NOT OLD.content_hash OR NEW.created_at IS NOT OLD.created_at
  OR (OLD.status='done' AND NEW.status!='done') OR (OLD.status='failed' AND NOT (NEW.status='done' AND NEW.reason='rebuild'))
  OR (OLD.status='pending' AND NEW.status NOT IN ('done','failed'))
BEGIN SELECT RAISE(ABORT,'source-projection-job-immutable'); END;
CREATE TRIGGER immutable_source_projection_jobs_delete BEFORE DELETE ON source_projection_jobs WHEN euler_purge_writer()!=1
BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TABLE search_documents (
  unit_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, record_id TEXT NOT NULL UNIQUE,
  revision_id TEXT NOT NULL, project_id TEXT NOT NULL, scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL,
  lifecycle TEXT NOT NULL, verification TEXT NOT NULL, exposure_mode TEXT NOT NULL CHECK(exposure_mode IN ('normal','status_only')),
  content TEXT NOT NULL, content_hash TEXT NOT NULL, source_seq INTEGER NOT NULL, tokenizer_version TEXT NOT NULL,
  projection_generation INTEGER NOT NULL CHECK(projection_generation > 0),
  owner_kind TEXT NOT NULL CHECK(owner_kind IN ('memory','session','proposal'))
) STRICT;
CREATE TABLE source_projection_health (
  project_id TEXT PRIMARY KEY REFERENCES projects(project_id), dirty INTEGER NOT NULL CHECK(dirty IN (0,1))
) STRICT;
CREATE TRIGGER source_document_insert AFTER INSERT ON search_documents
WHEN NEW.owner_kind IN ('session','proposal') BEGIN
  INSERT OR REPLACE INTO source_projection_health VALUES (NEW.project_id,1);
END;
CREATE TRIGGER source_document_update AFTER UPDATE ON search_documents BEGIN
  INSERT OR REPLACE INTO source_projection_health SELECT OLD.project_id,1 WHERE OLD.owner_kind IN ('session','proposal');
  INSERT OR REPLACE INTO source_projection_health SELECT NEW.project_id,1 WHERE NEW.owner_kind IN ('session','proposal');
END;
CREATE TRIGGER source_document_delete AFTER DELETE ON search_documents
WHEN OLD.owner_kind IN ('session','proposal') BEGIN
  INSERT OR REPLACE INTO source_projection_health VALUES (OLD.project_id,1);
END;
CREATE VIRTUAL TABLE search_fts USING ${searchFTS};
CREATE TABLE search_projection_jobs (
  job_id TEXT PRIMARY KEY REFERENCES projection_jobs(job_id), status TEXT NOT NULL CHECK(status IN ('done','failed')),
  processed_generation INTEGER NOT NULL CHECK(processed_generation > 0), processed_at TEXT NOT NULL, reason TEXT
) STRICT;
CREATE TABLE feedback_events (
  feedback_id TEXT PRIMARY KEY, record_id TEXT NOT NULL, head_event_id TEXT NOT NULL, revision_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('retrieved','source_revalidated','user_helpful','user_wrong','user_stale','task_outcome','negative_transfer','safety_violation')),
  payload TEXT NOT NULL, payload_hash TEXT NOT NULL, identity_hash TEXT NOT NULL UNIQUE, observing_project_id TEXT,
  FOREIGN KEY(record_id,head_event_id,revision_id) REFERENCES memory_events(record_id,event_id,revision_id)
) STRICT;
CREATE TABLE verification_runs (
  run_id TEXT PRIMARY KEY, record_id TEXT NOT NULL REFERENCES memory_records(record_id), revision_id TEXT NOT NULL REFERENCES memory_revisions(revision_id),
  result TEXT NOT NULL CHECK(result IN ('pass','block','evidence-gap')), evidence_json TEXT NOT NULL, evidence_hash TEXT NOT NULL, created_at TEXT NOT NULL,
  verifier TEXT NOT NULL CHECK(verifier IN ('synthetic-harness@1','owner-fast-lane@1','independent-verifier@1')),
  reason TEXT CHECK((result='pass')=(reason IS NULL) AND (reason IS NULL OR length(reason) BETWEEN 1 AND 128)),
  UNIQUE(record_id,revision_id,run_id),
  FOREIGN KEY(record_id,revision_id) REFERENCES memory_revisions(record_id,revision_id)
) STRICT;
CREATE TABLE conflict_sets (conflict_set_id TEXT PRIMARY KEY, created_at TEXT NOT NULL) STRICT;
CREATE TABLE conflict_members (
  conflict_set_id TEXT NOT NULL REFERENCES conflict_sets(conflict_set_id), record_id TEXT NOT NULL REFERENCES memory_records(record_id),
  PRIMARY KEY(conflict_set_id, record_id)
) STRICT;
CREATE TABLE evolution_proposals (
  proposal_id TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK(version > 0), target TEXT NOT NULL, expected_change TEXT NOT NULL,
  owner TEXT NOT NULL, scope_json TEXT NOT NULL, evidence_json TEXT NOT NULL, evaluation_json TEXT NOT NULL,
  supersedes TEXT REFERENCES evolution_proposals(proposal_id), payload TEXT NOT NULL, payload_hash TEXT NOT NULL, created_at TEXT NOT NULL,
  scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL, scope_resolved INTEGER NOT NULL,
  request_hash TEXT NOT NULL UNIQUE, target_type TEXT NOT NULL, risk TEXT NOT NULL, request_json TEXT NOT NULL,
  UNIQUE(owner,scope_kind,scope_id,target,version),
  FOREIGN KEY(scope_kind,scope_id,scope_resolved) REFERENCES memory_scopes(kind,scope_id,resolved)
) STRICT;
CREATE TABLE verification_evidence (
  run_id TEXT NOT NULL REFERENCES verification_runs(run_id), ordinal INTEGER NOT NULL,
  source_owner TEXT NOT NULL, source_event_id TEXT NOT NULL, locator TEXT NOT NULL, hash TEXT NOT NULL, content_hash TEXT NOT NULL,
  PRIMARY KEY(run_id,ordinal)
) STRICT;
CREATE TABLE verification_source_units (
  run_id TEXT NOT NULL REFERENCES verification_runs(run_id), ordinal INTEGER NOT NULL CHECK(ordinal>=0),
  unit_id TEXT NOT NULL REFERENCES source_units(unit_id), PRIMARY KEY(run_id,ordinal), UNIQUE(run_id,unit_id)
) STRICT;
CREATE TABLE proposal_evidence (
  proposal_id TEXT NOT NULL REFERENCES evolution_proposals(proposal_id), ordinal INTEGER NOT NULL,
  source_owner TEXT NOT NULL, source_event_id TEXT NOT NULL, locator TEXT NOT NULL, hash TEXT NOT NULL, content_hash TEXT NOT NULL,
  PRIMARY KEY(proposal_id,ordinal)
) STRICT;
CREATE TABLE proposal_source_units (
  proposal_id TEXT NOT NULL REFERENCES evolution_proposals(proposal_id), ordinal INTEGER NOT NULL,
  unit_id TEXT NOT NULL REFERENCES source_units(unit_id), PRIMARY KEY(proposal_id,ordinal), UNIQUE(proposal_id,unit_id)
) STRICT;
CREATE INDEX verification_source ON verification_evidence(source_owner,source_event_id);
CREATE INDEX proposal_source ON proposal_evidence(source_owner,source_event_id);
CREATE TRIGGER immutable_memory_records_update BEFORE UPDATE ON memory_records BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER immutable_memory_records_delete BEFORE DELETE ON memory_records WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER immutable_memory_revisions_update BEFORE UPDATE ON memory_revisions BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER immutable_memory_revisions_delete BEFORE DELETE ON memory_revisions WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER immutable_memory_events_update BEFORE UPDATE ON memory_events WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER immutable_memory_events_delete BEFORE DELETE ON memory_events WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER immutable_verification_runs_update BEFORE UPDATE ON verification_runs BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER immutable_verification_runs_delete BEFORE DELETE ON verification_runs WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER immutable_compartments_update BEFORE UPDATE ON compartments BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER immutable_compartments_delete BEFORE DELETE ON compartments WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER immutable_capture_jobs_update BEFORE UPDATE ON capture_jobs BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER immutable_capture_jobs_delete BEFORE DELETE ON capture_jobs WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER immutable_provenance_refs_update BEFORE UPDATE ON provenance_refs BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER immutable_provenance_refs_delete BEFORE DELETE ON provenance_refs WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER immutable_evolution_proposals_update BEFORE UPDATE ON evolution_proposals BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER immutable_evolution_proposals_delete BEFORE DELETE ON evolution_proposals WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER immutable_search_projection_jobs_update BEFORE UPDATE ON search_projection_jobs BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER immutable_search_projection_jobs_delete BEFORE DELETE ON search_projection_jobs WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE INDEX memory_same_claim ON memory_events(record_id,comparison_origin_id,seq) WHERE same_claim_candidate_id IS NOT NULL;
CREATE INDEX memory_corroboration ON provenance_refs(owner_id,source_event_id) WHERE role='corroboration';
CREATE INDEX rule_file_lookup ON project_rule_publications(project_id,dev,ino);
CREATE INDEX memory_heads_eligibility ON memory_heads(lifecycle, verification, scope_kind, scope_id, scope_resolved);
PRAGMA user_version=${probeSchemaVersion};
` + ['project_rule_publications','capture_scope_sources','capture_job_sources','capture_scope_resolutions','session_project_bindings','workspaces','workspace_projects','memory_discovery_projects','memory_discovery_targets','presentation_targets','activation_batches','schema_meta','sessions','execution_streams','execution_events','memory_applicability','comparison_peers','request_events','request_source_grants','request_assembly_memories','request_assembly_contexts','request_assembly_sources','purge_receipts','projects','project_resources','memory_scopes','conflict_sets','conflict_members','verification_evidence','verification_source_units','proposal_evidence','proposal_source_units','projection_jobs','feedback_events','source_query_receipts','store_recovery_events','store_recovered_owners'].map(table => `
CREATE TRIGGER immutable_${table}_update BEFORE UPDATE ON ${table} ${['request_events','execution_events','execution_streams','store_recovery_events'].includes(table) ? 'WHEN euler_purge_writer()!=1 ' : ''}BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER immutable_${table}_delete BEFORE DELETE ON ${table} WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT,'append-only'); END;
`).join('') + ['owner_policies','project_rule_publications','capture_scope_sources','intent_tasks','capture_scope_resolutions','session_project_bindings','memory_heads','intent_heads','owner_fences','host_operation_delivery','workspaces','workspace_projects','host_presentations','pending_operations','presentation_targets','activation_batches','schema_meta','sessions','intent_events','owner_activities','maintenance_residuals','execution_streams','execution_events','request_runs','request_events','request_source_grants','request_assemblies','request_assembly_memories','request_assembly_contexts','request_assembly_sources','purge_receipts','request_attempts','memory_records','memory_revisions','memory_events','comparison_peers','memory_applicability','capture_jobs','capture_job_sources','provenance_refs',
  'verification_runs','verification_evidence','verification_source_units','proposal_evidence','proposal_source_units','projection_jobs','feedback_events','search_projection_jobs','source_projection_jobs','conflict_sets','conflict_members','evolution_proposals','memory_discovery_grants','memory_discovery_targets','source_appends','source_units','source_query_receipts','host_info_batches','capture_work','capture_work_sources','compartments','store_snapshots','store_restores','store_recovery_events','store_recovered_owners'].map(table => `
CREATE TRIGGER owned_${table}_insert BEFORE INSERT ON ${table}
WHEN euler_store_writer()!=1 BEGIN SELECT RAISE(ABORT,'store-owned-identity'); END;
`).join('') + ['memory_heads','intent_heads','owner_fences','host_operation_delivery','memory_discovery_grants','host_presentations','pending_operations','owner_activities','maintenance_residuals','request_runs','request_assemblies','request_attempts','source_appends','source_projection_jobs','host_info_batches','capture_work','capture_work_sources','store_snapshots','store_restores'].flatMap(table => ['UPDATE','DELETE'].map(operation => `
CREATE TRIGGER owned_${table}_${operation.toLowerCase()} BEFORE ${operation} ON ${table}
WHEN euler_store_writer()!=1 BEGIN SELECT RAISE(ABORT,'store-owned-identity'); END;
`)).join('') + `
CREATE TRIGGER immutable_presentation_delete BEFORE DELETE ON host_presentations WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER immutable_host_info_delete BEFORE DELETE ON host_info_batches WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER guarded_host_info_update BEFORE UPDATE ON host_info_batches
WHEN NEW.batch_id IS NOT OLD.batch_id OR NEW.job_id IS NOT OLD.job_id OR NEW.owner_id IS NOT OLD.owner_id
  OR NEW.scope_kind IS NOT OLD.scope_kind OR NEW.scope_id IS NOT OLD.scope_id OR NEW.digest IS NOT OLD.digest
  OR NEW.member_count IS NOT OLD.member_count OR NEW.registered_at IS NOT OLD.registered_at
  OR (OLD.delivery='delivered' AND (NEW.delivery IS NOT OLD.delivery OR NEW.entry_id IS NOT OLD.entry_id
    OR NEW.entry_hash IS NOT OLD.entry_hash OR NEW.delivered_at IS NOT OLD.delivered_at))
  OR (OLD.read_state='read' AND (NEW.read_state IS NOT OLD.read_state OR NEW.read_at IS NOT OLD.read_at))
BEGIN SELECT RAISE(ABORT,'host-info-state-monotonic'); END;
CREATE TRIGGER guarded_cleanup_set BEFORE UPDATE ON pending_operations
WHEN OLD.cleanup_phase IS 'external-cleanup' AND NEW.cleanup_phase IS 'external-cleanup'
  AND NEW.cleanup_set_hash IS NOT OLD.cleanup_set_hash BEGIN SELECT RAISE(ABORT,'immutable-cleanup-set'); END;
CREATE TRIGGER immutable_pending_delete BEFORE DELETE ON pending_operations WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER immutable_presentation_update BEFORE UPDATE ON host_presentations
WHEN NEW.acknowledged<OLD.acknowledged OR ${['presentation_id','session_id','branch_id','ordinal','epoch','token','kind','operation_id',
  'originating_id','supersedes_operation_id','batch_id','batch_digest','payload','payload_hash'].map(column => `NEW.${column} IS NOT OLD.${column}`).join(' OR ')}
BEGIN SELECT RAISE(ABORT,'append-only'); END;
` + recoveryReadDDL;
export const probeSchemaDigest = sha256(DDL);
// Fixed bounds (Ticket 08/14): the pinned next-turn delta and one Info registration chunk.
const PINNED_DELTA_LIMIT = 16;
const HOST_INFO_REGISTER_LIMIT = 32;
const HOST_INFO_SELECT = `SELECT b.*, a.payload AS batch_payload, a.payload_hash AS batch_hash FROM host_info_batches b
  JOIN activation_batches a ON a.batch_id=b.batch_id`;

// P0 disposable schema; not migrations/001-initial.sql and not the execution ledger.
export class ProbeStore {
  readonly #liveCapturePumps = new Map<string, { lease: CaptureLease; runId: string }>();
  readonly #liveAgentPumps = new Map<string, string>();
  #db: DatabaseSync;
  readonly #storeId: string;
  readonly #binding: Binding;
  readonly #resources: StoreResources;
  readonly #appId: string;
  readonly #queryRequest: ((attempt: RequestAttempt, legacyCounting: boolean) => RequestReconciliation) | undefined;
  readonly #readSource: ((input: SourceAck) => { text: string; role?: 'user' | 'assistant' | 'tool' }) | undefined;
  #depth = 0;
  #verifiedAgentVersion: number | undefined;
  #verifiedAssemblyMemoriesVersion: number | undefined;
  #auditingSources = false;
  #committingOperation: string | null = null;
  #purging = false;
  readonly #purgePreviews = new Map<string, { presentation: PurgePresentation; epoch: number; coordinator: string; presented: boolean }>();
  readonly #purgeInputs = new WeakMap<PurgeInput, { text: string; tokens: Set<string>; epoch: number; coordinator: string }>();

  constructor(resources: StoreResources, storeId: string, binding: Binding, initialize = false,
    readSource?: (input: SourceAck) => { text: string; role?: 'user' | 'assistant' | 'tool' }, appId = 'euler', queryRequest?: (attempt: RequestAttempt, legacyCounting: boolean) => RequestReconciliation) {
    this.#appId = appId;
    this.#queryRequest = queryRequest;
    this.#readSource = readSource;
    this.#storeId = storeId;
    this.#binding = structuredClone(binding);
    this.#resources = structuredClone(resources);
    this.#verifyResources();
    // Even closing an unused writer can checkpoint an interrupted prior format.
    // Keep the authoritative check on the writer as well as this read-only preflight.
    if (!initialize && existsSync(resources.store.path + '-wal')) {
      const reader = new DatabaseSync(resources.store.path, { readOnly: true, timeout: 2000 });
      try { checkStoreSchema(reader, probeSchemaDigest, storeId, appId, userInfo().username); }
      finally { reader.close(); }
    }
    this.#db = new DatabaseSync(resources.store.path);
    try {
      this.#registerSqlFunctions();
      this.#db.exec('PRAGMA busy_timeout=2000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
      const version = this.#db.prepare('PRAGMA user_version').get()!.user_version;
      if (initialize) {
        check(version === 0, 'already-initialized');
        this.#db.exec('PRAGMA journal_mode=WAL;');
        this.#transaction(() => {
          this.#db.exec(DDL);
          this.#db.prepare(`INSERT INTO owner_fences
            (store_id,owner_id,host_id,root_path,root_dev,root_ino,store_path,store_dev,store_ino,state,epoch)
            VALUES (?,?,?,?,?,?,?,?,?,'open',1)`)
            .run(storeId, binding.ownerId, binding.hostId, resources.root.path, resources.root.identity.dev, resources.root.identity.ino,
              resources.store.path, resources.store.identity.dev, resources.store.identity.ino);
          this.#insertSession(binding, resources.source);
          this.#db.prepare('INSERT INTO schema_meta VALUES (1,?,?,?,?,?)')
            .run(storeId, probeSchemaVersion, probeSchemaDigest, appId, userInfo().username);
        });
      } else {
        check(this.#db.prepare('PRAGMA journal_mode').get()!.journal_mode === 'wal', 'invalid-journal-mode');
      }
      checkStoreSchema(this.#db, probeSchemaDigest, storeId, appId, userInfo().username);
      const row = this.#db.prepare('SELECT * FROM owner_fences WHERE store_id=?').get(storeId);
      check(row && row.owner_id === binding.ownerId && row.host_id === binding.hostId, 'store-binding-mismatch');
      check(JSON.stringify(this.sessionSource(binding)) === JSON.stringify(resources.source), 'store-binding-mismatch');
      this.#binding.projectId = this.currentBinding(binding.sessionId).projectId;
      this.fence();
      if (this.#appId.startsWith('euler-t25-')) restrictShadowWrites(this.#db);
    } catch (error) { this.#db.close(); throw error; }
  }

  static async recoverFromSnapshot(resources: StoreResources, storeId: string, binding: Binding, appId: string, snapshotId: string,
    read: (source: BoundFile, ref: SourceAck) => { text: string; role?: 'user' | 'assistant' | 'tool' }) {
    const store: ProbeStore = new ProbeStore(resources, storeId, binding, false, ref => read(store.sessionSource(ref.binding), ref), appId);
    const coordinator = randomUUID();
    try {
      // Only the existing approval for this backup can be resumed under its old fence.
      const approvals = store.#db.prepare('SELECT * FROM store_restores WHERE cleanup IS NOT NULL').all();
      if (approvals.length) {
        const pending = approvals[0]!;
        check(approvals.length === 1 && pending.snapshot_id === snapshotId && pending.original_deleted === 0
          && (pending.state === 'preparing' || pending.state === 'complete') && store.fence().state !== 'open', 'snapshot-cleanup-in-progress');
        store.#selectedRecoverySnapshot(snapshotId);
        store.beginMaintenance(coordinator);
        check(store.acquireMaintenance(coordinator).acquired, 'maintenance-residuals-or-participants');
        const manifest = store.recoveryCleanupManifest(coordinator, String(pending.operation_id));
        const plan = pending.state === 'preparing' ? store.#readRecoveryPreparation(pending) : store.#readRecoveryPlan(pending);
        check(manifest.recoveryId === plan.operationId && manifest.snapshotId === snapshotId
          && JSON.stringify(manifest.directory) === JSON.stringify(plan.original)
          && plan.original.path === join(resources.root.path, 'recovery-' + plan.operationId), 'snapshot-cleanup-evidence-gap');
        store.#finishApprovedRecoveryCleanup(coordinator, manifest);
      }
      store.beginSnapshotRecovery(coordinator, snapshotId);
      check(store.acquireMaintenance(coordinator).acquired, 'maintenance-residuals-or-participants');
      return await store.restoreSnapshot(coordinator, snapshotId);
    } finally { store.close(); }
  }

  #registerSourceOwner(db: DatabaseSync, binding: Binding, source: BoundFile, fresh = false): void {
    for (const [key, value] of Object.entries(binding)) if (key !== 'projectId' || value !== null) uuid(value);
    check(Object.keys(binding).length === 5 && binding.ownerId === this.#binding.ownerId
      && binding.hostId === this.#binding.hostId, 'store-binding-mismatch');
    check(dirname(source.path) === this.#resources.root.path, 'store-resource-mismatch');
    sameFile(source.path, source.identity);
    if (binding.projectId !== null) {
      const project = db.prepare('SELECT owner_id FROM projects WHERE project_id=?').get(binding.projectId);
      check(!project || project.owner_id === binding.ownerId, 'store-binding-mismatch');
      db.prepare('INSERT OR IGNORE INTO projects VALUES (?,?)').run(binding.projectId, binding.ownerId);
    }
    const columns = 'session_id,branch_id,store_id,owner_id,host_id,project_id,source_path,source_dev,source_ino';
    db.prepare(fresh ? `INSERT INTO sessions (${columns},registered_after_recovery) VALUES (?,?,?,?,?,?,?,?,?,
      (SELECT operation_id FROM store_recovery_events ORDER BY rowid DESC LIMIT 1))`
      : `INSERT INTO sessions (${columns}) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(binding.sessionId, binding.branchId, this.#storeId, binding.ownerId, binding.hostId, binding.projectId,
        source.path, source.identity.dev, source.identity.ino);
  }

  #insertSession(binding: Binding, source: BoundFile): void {
    this.#registerSourceOwner(this.#db, binding, source, true);
    if (binding.projectId !== null) {
      this.#db.prepare('INSERT OR IGNORE INTO project_resources VALUES (?,?,?,?)')
        .run(binding.projectId, this.#resources.root.path, this.#resources.root.identity.dev, this.#resources.root.identity.ino);
      this.#db.prepare('INSERT OR IGNORE INTO memory_scopes(kind,scope_id,resolved,owner_id,project_id,session_id) VALUES (?,?,?,?,?,?)')
        .run('project', binding.projectId, 1, binding.ownerId, binding.projectId, null);
    }
    this.#db.prepare(`INSERT OR IGNORE INTO memory_scopes(kind,scope_id,resolved,owner_id,project_id,session_id)
      VALUES (?,?,?,?,?,?), (?,?,?,?,?,?)`)
      .run('personal', binding.ownerId, 1, binding.ownerId, null, null,
        'session', binding.sessionId, 0, binding.ownerId, null, binding.sessionId);
  }

  // Trusted synthetic Host registration; no model tool exposes identity mutation.
  bindSession(activity: Activity, binding: Binding, source: BoundFile): void {
    this.withActivity(activity, () => this.#insertSession(binding, source));
  }

  currentBinding(sessionId = this.#binding.sessionId): Binding {
    const row = this.#db.prepare('SELECT * FROM session_scopes WHERE session_id=? AND store_id=? AND owner_id=? AND host_id=?')
      .get(sessionId, this.#storeId, this.#binding.ownerId, this.#binding.hostId);
    check(row, 'store-binding-mismatch');
    return { ownerId: this.#binding.ownerId, hostId: this.#binding.hostId, projectId: row.project_id === null ? null : String(row.project_id),
      sessionId, branchId: String(row.branch_id) };
  }

  #policyArtifact(row: Record<string, unknown>): PolicyArtifact {
    const { body, owner_id, store_id, version, content_hash } = row;
    check(typeof body === 'string' && owner_id === this.#binding.ownerId && store_id === this.#storeId
      && typeof version === 'number' && Number.isSafeInteger(version) && version > 0
      && typeof content_hash === 'string' && content_hash === sha256(body), 'policy-evidence-gap');
    validatePolicyText(body);
    return { ownerId: owner_id, storeId: store_id, version, contentHash: content_hash, text: body };
  }

  #activePolicy(): PolicyArtifact | null {
    const row = this.#db.prepare('SELECT * FROM owner_policies ORDER BY version DESC LIMIT 1').get();
    return row ? this.#policyArtifact(row) : null;
  }

  activePolicy(activity: Activity): PolicyArtifact | null {
    return this.withActivity(activity, () => this.#activePolicy());
  }

  activatePolicy(activity: Activity, ownerId: string, text: string): Omit<PolicyArtifact, 'text'> {
    check(this.#depth === 0, 'policy-activation-inside-transaction');
    return this.withActivity(activity, () => {
      const stream = this.#readStream(activity.streamId);
      check(stream.ownerKind === 'session' && ownerId === this.#binding.ownerId, 'policy-owner-required');
      this.#assertStreamNotRecovered(activity.streamId);
      validatePolicyText(text);
      const prior = this.#activePolicy(), contentHash = sha256(text);
      const receipt = { ownerId, storeId: this.#storeId, version: prior?.version ?? 0, contentHash };
      if (prior?.text === text) return receipt;
      receipt.version++;
      this.#db.prepare('INSERT INTO owner_policies(version,store_id,owner_id,content_hash,body) VALUES (?,?,?,?,?)')
        .run(receipt.version, receipt.storeId, ownerId, contentHash, text);
      this.#verifyAgentIndex();
      // Select only the last epoch transition of each still-dispatchable run, across sessions in this store.
      const epochs = this.#db.prepare(`SELECT e.* FROM request_runs r JOIN request_events e
        ON e.run_id=r.run_id AND e.seq=(SELECT max(t.seq) FROM request_events t WHERE t.run_id=r.run_id
          AND t.agent_kind IN ('cache-epoch-opened','cache-epoch-invalidated','terminal'))
        WHERE r.state='authorized' AND r.redacted=0 AND e.agent_kind='cache-epoch-opened'`).all();
      for (const row of epochs) {
        const runId = String(row.run_id), payload = String(row.payload);
        check(sha256(payload) === row.hash, 'ledger-evidence-gap');
        checkRequestFacts(row, JSON.parse(payload));
        const cacheEpoch = String(row.cache_epoch);
        uuid(cacheEpoch);
        this.#requestEvent(runId, 'agent/event@v1', null, JSON.stringify({ runId,
          event: { kind: 'cache-epoch-invalidated', cacheEpoch, reason: 'owner-policy-activated' } }), activity.id);
      }
      return receipt;
    });
  }

  sessionProject(activity: Activity): SessionProject | null {
    return this.withActivity(activity, () => {
      const row = this.#db.prepare('SELECT * FROM session_project_bindings WHERE session_id=?').get(this.#binding.sessionId);
      if (!row) return this.#binding.projectId === null ? null : { projectId: this.#binding.projectId, root: null, confirmation: null };
      check(this.#confirmationHash(String(row.confirmation), row.root_json === null ? null : String(row.root_json)) === row.confirmation_hash, 'session-project-evidence-gap');
      const confirmation = JSON.parse(String(row.confirmation)) as SourceAck;
      const root = row.root_json === null ? null : JSON.parse(String(row.root_json)) as BoundFile;
      this.#checkConfirmation(confirmation, String(row.project_id), root);
      return { projectId: String(row.project_id), root, confirmation };
    });
  }

  #confirmationHash(confirmation: string, root: string | null): string {
    return sha256(JSON.stringify([confirmation, root]));
  }

  #checkConfirmation(confirmation: SourceAck, projectId: string, root: BoundFile | null, binding = this.#binding) {
    check(sameBinding(confirmation.binding, { ...binding, projectId: null }), 'project-confirmation-required');
    const source = this.#archiveRef(confirmation);
    check(source.role === 'user' && source.text.startsWith('/bind '), 'project-confirmation-required');
    const command = JSON.parse(source.text.slice(6)) as { projectId: string; root: string | null };
    check(command && Object.keys(command).sort().join(',') === 'projectId,root' && command.projectId === projectId, 'invalid-project-binding');
    uuid(projectId);
    check(command.root === null && root === null || typeof command.root === 'string' && root
      && isAbsolute(command.root) && typeof root.path === 'string' && isAbsolute(root.path)
      && /^\d+$/.test(root.identity?.dev) && /^\d+$/.test(root.identity?.ino), 'project-root-mismatch');
    if (root) {
      const data = realpathSync.native(this.#resources.root.path);
      for (const distance of [relative(data, root.path), relative(root.path, data)]) {
        check(distance === '..' || distance.startsWith('..' + sep) || isAbsolute(distance), 'file-product-root-overlap');
      }
    }
    return command;
  }

  #assertStreamModelIdle(activity: Activity): void {
    for (const run of this.#db.prepare("SELECT run_id FROM request_runs WHERE stream_id=? AND state='authorized'").iterate(activity.streamId)) {
      check(this.#guidanceOnly(String(run.run_id)), 'project-binding-run-active');
    }
  }

  confirmSessionProject(activity: Activity, confirmation: SourceAck, projectId: string, root: BoundFile | null): void {
    this.withActivity(activity, () => {
      const previous = this.#db.prepare('SELECT * FROM session_project_bindings WHERE session_id=?').get(this.#binding.sessionId);
      if (previous) {
        const command = this.#archiveRef(confirmation), original = this.#archiveRef(JSON.parse(String(previous.confirmation)));
        check(command.role === 'user' && command.text === original.text && previous.project_id === projectId
          && previous.root_json === (root ? JSON.stringify(root) : null), 'session-project-already-bound');
        this.#bindingAuthority(this.#binding.sessionId);
        return;
      }
      check(this.#binding.projectId === null, 'session-project-already-bound');
      this.#requestRecoveryGate(activity, null);
      const command = this.#checkConfirmation(confirmation, projectId, root);
      if (root) {
        check(realpathSync.native(command.root!) === root.path, 'project-root-mismatch');
        sameFile(root.path, root.identity);
        check(lstatSync(root.path).isDirectory(), 'project-directory-required');
      }
      this.#assertStreamModelIdle(activity);
      const project = this.#db.prepare('SELECT owner_id FROM projects WHERE project_id=?').get(projectId);
      check(!project || project.owner_id === this.#binding.ownerId, 'store-binding-mismatch');
      this.#db.prepare('INSERT OR IGNORE INTO projects VALUES (?,?)').run(projectId, this.#binding.ownerId);
      this.#db.prepare('INSERT OR IGNORE INTO memory_scopes(kind,scope_id,resolved,owner_id,project_id,session_id) VALUES (?,?,?,?,?,?)')
        .run('project', projectId, 1, this.#binding.ownerId, projectId, null);
      const payload = JSON.stringify(confirmation), rootJson = root ? JSON.stringify(root) : null;
      const task = this.#currentCaptureTask(this.#binding.sessionId);
      const cut = Number(this.#db.prepare('SELECT coalesce(max(ordinal),0) AS cut FROM source_appends WHERE source_owner=?')
        .get(this.#binding.sessionId)!.cut);
      this.#db.prepare('INSERT INTO session_project_bindings VALUES (?,?,?,?,?,?,?,?)')
        .run(this.#binding.sessionId, projectId, payload, this.#confirmationHash(payload, rootJson), rootJson, task, cut,
          sha256(JSON.stringify([this.#binding.sessionId, projectId, payload, rootJson, task, cut])));
    });
  }

  guidanceMembership(activity: Activity, projectIds: string[]): { ownerId: string; projects: { projectId: string; workspaceId: string | null }[] } {
    return this.withActivity(activity, () => {
      check(this.#binding.projectId !== null || !projectIds.length, 'project-unbound');
      check(projectIds.length <= 32 && new Set(projectIds).size === projectIds.length, 'guidance-scope-unresolved');
      return { ownerId: this.#binding.ownerId, projects: projectIds.map(projectId => this.#projectMembership(projectId)) };
    });
  }

  observedRulePublications(activity: Activity, projectId: string, file: { locator: string; version: string; text: string }): string[] {
    return this.withActivity(activity, () => {
      this.#projectMembership(projectId);
      const [dev, ino] = file.version.split(':');
      if (!dev || !ino) return [];
      const rows = this.#db.prepare(`SELECT publication_id,rule_hash,binding_json FROM project_rule_publications
        WHERE project_id=? AND dev=? AND ino=? ORDER BY publication_id`).all(projectId, dev, ino);
      const lines = file.text.split(/\r?\n/u).map(line => sha256(line));
      return rows.flatMap(row => {
        const binding = JSON.parse(String(row.binding_json));
        check(binding.projectId === projectId && binding.identity?.dev === dev && binding.identity?.ino === ino,
          'file-cleanup-evidence-gap');
        if (binding.ownerId !== this.#binding.ownerId || relative(binding.path, file.locator) !== ''
          || !binding.publicationReceipt || !lines.some(line => sha256(row.publication_id + ':' + line) === row.rule_hash)) return [];
        return [sourceEventId('observed-rule', String(row.publication_id), binding.publicationReceipt.completedEventId, file.version)];
      });
    });
  }

  #projectMembership(projectId: string): { projectId: string; workspaceId: string | null } {
    const row = this.#db.prepare(`SELECT p.owner_id,w.workspace_id,w.owner_id AS workspace_owner
      FROM projects p LEFT JOIN workspace_projects m ON m.project_id=p.project_id
      LEFT JOIN workspaces w ON w.workspace_id=m.workspace_id WHERE p.project_id=?`).get(projectId);
    check(row?.owner_id === this.#binding.ownerId
      && (row.workspace_id === null || row.workspace_owner === this.#binding.ownerId), 'guidance-scope-unresolved');
    return { projectId, workspaceId: row.workspace_id === null ? null : String(row.workspace_id) };
  }

  // Host-only synthetic owner decision; a search request or model text cannot create this grant.
  authorizeMemoryDiscovery(activity: Activity, consent: SourceAck, projectIds: string[], maxResults: number,
    targets: Record<string, SearchTarget> = {}, maxBytes = 131072): { grantId: string } {
    return this.withActivity(activity, () => {
      check(!this.#requestRecoveryStatus('session', this.#binding.sessionId).recovery, 'discovery-not-authorized');
      const intent = this.readIntent(activity);
      check(intent?.status === 'active' && !this.#discoveryTaskCompleted(intent.intentId), 'discovery-consent-required');
      const approval = this.#readDiscoveryApproval(consent, intent);
      check(JSON.stringify(approval.projectIds) === JSON.stringify(projectIds) && approval.maxResults === maxResults
        && approval.maxBytes === maxBytes && JSON.stringify(approval.targets) === JSON.stringify(targets), 'discovery-consent-required');
      check(Array.isArray(projectIds) && projectIds.length > 0 && projectIds.length <= 32
        && new Set(projectIds).size === projectIds.length && Number.isSafeInteger(maxResults)
        && maxResults > 0 && maxResults <= 128 && Number.isSafeInteger(maxBytes)
        && maxBytes > 0 && maxBytes <= 1000000, 'invalid-discovery-grant');
      for (const projectId of projectIds) {
        uuid(projectId);
        check(this.#db.prepare('SELECT 1 FROM projects WHERE project_id=? AND owner_id=?')
          .get(projectId, this.#binding.ownerId), 'discovery-project-unavailable');
      }
      check(validDiscoveryTargets(targets, projectIds), 'invalid-discovery-target');
      const payload = JSON.stringify(consent);
      const previous = this.#db.prepare('SELECT grant_id,consent_hash,state FROM memory_discovery_grants WHERE session_id=? AND intent_id=?')
        .get(this.#binding.sessionId, intent.intentId);
      if (previous) {
        check(previous.consent_hash === sha256(payload) && previous.state === 'active', 'discovery-already-authorized');
        return { grantId: String(previous.grant_id) };
      }
      const grantId = randomUUID();
      this.#db.prepare(`INSERT INTO memory_discovery_grants
        (grant_id,owner_id,session_id,intent_id,consent,consent_hash,state,max_results,max_bytes,max_queries)
        VALUES (?,?,?,?,?,?,'active',?,?,?)`)
        .run(grantId, this.#binding.ownerId, this.#binding.sessionId, intent.intentId, payload, sha256(payload),
          maxResults, maxBytes, Math.min(128, Math.max(8, maxResults * 4)));
      for (const projectId of projectIds) this.#db.prepare('INSERT INTO memory_discovery_projects VALUES (?,?)').run(grantId, projectId);
      for (const [projectId, target] of Object.entries(targets)) this.#db.prepare('INSERT INTO memory_discovery_targets VALUES (?,?,?,?,?)')
        .run(grantId, projectId, target.agent ?? null, target.platform ?? null, target.component ?? null);
      return { grantId };
    });
  }

  #readDiscoveryApproval(consent: SourceAck, intent: Intent, binding: Binding = this.#binding): MemoryDiscoveryApproval {
    check(sameBinding(consent?.binding, binding) && consent.eventId !== intent.goalInput.eventId, 'discovery-consent-required');
    this.#validateRawSource(consent, undefined, localScope(binding), localProjects(binding), binding);
    const source = this.#archiveRef(consent);
    check(source.role === 'user', 'discovery-consent-required');
    const text = source.text;
    check(Buffer.byteLength(text) <= 8192, 'discovery-consent-required');
    let approval: MemoryDiscoveryApproval;
    try { approval = JSON.parse(text) as MemoryDiscoveryApproval; }
    catch { throw new Error('discovery-consent-required'); }
    check(approval?.schema === 'memory-discovery-approval@1' && approval.intentId === intent.intentId
      && approval.goalEventId === intent.goalInput.eventId && Array.isArray(approval.projectIds)
      && approval.projectIds.length > 0 && approval.projectIds.length <= 32
      && new Set(approval.projectIds).size === approval.projectIds.length
      && approval.projectIds.every(id => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id))
      && Number.isSafeInteger(approval.maxResults) && approval.maxResults > 0 && approval.maxResults <= 128
      && Number.isSafeInteger(approval.maxBytes) && approval.maxBytes > 0 && approval.maxBytes <= 1000000
      && validDiscoveryTargets(approval.targets, approval.projectIds)
      && Object.keys(approval).sort().join(',') === ['schema','intentId','goalEventId','projectIds','targets','maxResults','maxBytes'].sort().join(','),
    'discovery-consent-required');
    return approval;
  }

  revokeMemoryDiscovery(activity: Activity, grantId: string): void {
    this.withActivity(activity, () => {
      uuid(grantId);
      const changed = this.#db.prepare(`UPDATE memory_discovery_grants SET state='revoked'
        WHERE grant_id=? AND owner_id=? AND session_id=? AND state='active'`)
        .run(grantId, this.#binding.ownerId, this.#binding.sessionId);
      check(changed.changes === 1, 'discovery-not-authorized');
      this.#verifyAgentIndex();
      const runs = this.#db.prepare(`SELECT DISTINCT r.run_id FROM request_runs r JOIN request_events e ON e.run_id=r.run_id
        WHERE r.stream_id=? AND r.state='authorized' AND e.kind='agent/event@v1'
        AND e.agent_kind='opened' AND e.discovery_grant_id=?`)
        .all(activity.streamId, grantId);
      for (const row of runs) {
        const runId = String(row.run_id), state = this.agentStatus(activity, runId);
        if (state.terminal) continue;
        if (state.cacheEpoch) this.#requestEvent(runId, 'agent/event@v1', null, JSON.stringify({ runId,
          event: { kind: 'cache-epoch-invalidated', cacheEpoch: state.cacheEpoch.cacheEpoch, reason: 'discovery-revoked' } }), activity.id);
        this.revokeRequestRun(activity, runId);
      }
    });
  }

  assertSourceAccess(activity: Activity, ref: SourceAck, grantId?: string): void {
    this.withActivity(activity, () => {
      const projects = grantId ? this.#discoveryProjects(activity, grantId).projects : localProjects(this.#binding);
      this.#validateSource(ref);
      this.#assertRawSourceAccess(activity, ref, projects);
      const artifact = parseAnalysisArtifact(this.#archiveRef(ref).text);
      for (const evidence of artifact?.header.evidence ?? []) if ('grantId' in evidence.request && evidence.request.grantId) {
        check(this.#discoveryProjects(activity, evidence.request.grantId).projects.every(project => projects.includes(project)), 'discovery-not-authorized');
      }
    });
  }

  assertRetrievedMemory(activity: Activity, snapshot: MemoryRecord, grantId?: string, coveredProjects?: readonly string[]): void {
    this.withActivity(activity, () => {
      const allowed = grantId ? this.#discoveryProjects(activity, grantId).projects : localProjects(this.#binding);
      const projects = coveredProjects ?? allowed;
      check(projects.every(project => allowed.includes(project)), 'discovery-not-authorized');
      const current = this.#readMemoryHead(snapshot.recordId, projects);
      check(current.headEventId === snapshot.headEventId && current.hash === snapshot.hash
        && current.lifecycle === 'active' && current.verification === 'verified' && !current.conflictSetId
        && !memoryTemporalStatus(current, Date.now()), 'memory-stale');
      this.#validateMemorySources(current, projects, grantId ? this.#discoverySourceChecks(activity, projects, allowed) : undefined);
      if (!grantId) this.#assertRawSourceAccess(activity, current.source, projects);
    });
  }

  discoveryBudgetBlock(activity: Activity, grantId: string, trace: MemorySearchTrace): 'task-query-budget-exhausted' | 'task-budget-exhausted' | null {
    return this.withActivity(activity, () => {
      const grant = this.#discoveryProjects(activity, grantId);
      if (!grant.remainingQueries) return 'task-query-budget-exhausted';
      if (!grant.remaining || !trace.candidates.some(hit => (hit.decision === 'page-result-limit' || hit.decision === 'page-byte-budget')
        && hit.measurement.byteLength <= grant.remainingBytes)) return 'task-budget-exhausted';
      return null;
    });
  }

  sourceGrantDependencies(activity: Activity, sources: SourceAck[], grantId?: string): string[] {
    return this.withActivity(activity, () => {
      const projects = grantId ? this.#discoveryProjects(activity, grantId).projects : localProjects(this.#binding);
      return [...new Set(sources.flatMap(source => this.#assertRawSourceAccess(activity, source, projects)))];
    });
  }

  assertMemoryDiscovery(activity: Activity, grantId: string): void {
    this.withActivity(activity, () => { this.#discoveryProjects(activity, grantId); });
  }

  #discoveryTaskCompleted(intentId: string): boolean {
    return Boolean(this.#db.prepare(`SELECT 1 FROM intent_events
      WHERE session_id=? AND branch_id=? AND intent_id=? AND status='completed' LIMIT 1`)
      .get(this.#binding.sessionId, this.#binding.branchId, intentId));
  }

  #discoveryProjects(activity: Activity, grantId: string): { projects: string[]; remaining: number; remainingBytes: number;
    remainingQueries: number; targets: Map<string, SearchTarget> } {
    uuid(grantId);
    const row = this.#db.prepare('SELECT * FROM memory_discovery_grants WHERE grant_id=? AND owner_id=? AND session_id=?')
      .get(grantId, this.#binding.ownerId, this.#binding.sessionId);
    check(row?.state === 'active' && !this.#requestRecoveryStatus('session', this.#binding.sessionId).recovery, 'discovery-not-authorized');
    const intent = this.readIntent(activity);
    check(intent?.status === 'active' && intent.intentId === row.intent_id
      && !this.#discoveryTaskCompleted(intent.intentId), 'discovery-not-authorized');
    return this.#readDiscoveryGrant(row, intent);
  }

  #readDiscoveryGrant(row: Record<string, unknown>, intent: Intent): { projects: string[]; remaining: number; remainingBytes: number;
    remainingQueries: number; targets: Map<string, SearchTarget> } {
    const grantId = String(row.grant_id), binding = this.currentBinding(intent.binding.sessionId);
    check(row.owner_id === binding.ownerId && row.session_id === binding.sessionId && row.intent_id === intent.intentId
      && sha256(String(row.consent)) === row.consent_hash, 'discovery-not-authorized');
    const consent = JSON.parse(String(row.consent)) as SourceAck;
    // A later /bind leaves a grant's original session-local owner decision unbound.
    const approval = this.#readDiscoveryApproval(consent, intent,
      consent.binding?.projectId === null ? { ...binding, projectId: null } : binding);
    const projects = this.#db.prepare(`SELECT m.project_id FROM memory_discovery_projects m
      JOIN projects p ON p.project_id=m.project_id AND p.owner_id=? WHERE m.grant_id=? ORDER BY m.project_id`)
      .all(binding.ownerId, grantId).map(project => String(project.project_id));
    check(projects.length > 0 && projects.length <= 32
      && JSON.stringify([...approval.projectIds].sort()) === JSON.stringify(projects)
      && approval.maxResults === row.max_results && approval.maxBytes === row.max_bytes
      && row.max_queries === Math.min(128, Math.max(8, approval.maxResults * 4)), 'discovery-not-authorized');
    const targets = new Map<string, SearchTarget>();
    for (const item of this.#db.prepare('SELECT * FROM memory_discovery_targets WHERE grant_id=?').all(grantId)) {
      check(projects.includes(String(item.project_id)), 'discovery-not-authorized');
      targets.set(String(item.project_id), {
        ...(item.agent === null ? {} : { agent: String(item.agent) }),
        ...(item.platform === null ? {} : { platform: String(item.platform) }),
        ...(item.component === null ? {} : { component: String(item.component) }),
      });
    }
    for (const projectId of projects) for (const key of ['agent','platform','component'] as const) {
      check((targets.get(projectId)?.[key] ?? null) === (approval.targets[projectId]?.[key] ?? null), 'discovery-not-authorized');
    }
    return { projects, targets, remaining: Number(row.max_results) - Number(row.used_results),
      remainingBytes: Number(row.max_bytes) - Number(row.used_bytes),
      remainingQueries: Number(row.max_queries) - Number(row.used_queries) };
  }

  publishSourceUnit(activity: Activity, input: SourceUnitInput): SourceUnit {
    return this.withActivity(activity, () => {
      check(input && Object.keys(input).every(key => ['ref','kind','projectId','offset','length','supersedes','approval'].includes(key))
        && ['source','report-section','handoff'].includes(input.kind), 'invalid-source-unit');
      check(input.supersedes === undefined || typeof input.supersedes === 'string', 'invalid-source-unit');
      const { ref, projectId, kind, offset, length } = input;
      check(sameBinding(ref?.binding, this.#binding), 'source-scope-mismatch');
      uuid(projectId);
      check(this.#db.prepare('SELECT 1 FROM projects WHERE project_id=? AND owner_id=?')
        .get(projectId, this.#binding.ownerId), 'source-project-unavailable');
      check(Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(length) && length > 0 && length <= 4096, 'invalid-range');
      const archive = this.#archiveRef(ref);
      check(!this.#isCaptureOutput(ref), 'source-derived');
      this.#assertRawSourceAccess(activity, ref);
      const points = Array.from(archive.text);
      check(offset + length <= points.length, 'invalid-range');
      const content = points.slice(offset, offset + length).join('');
      check(Buffer.byteLength(content) <= 16384, 'invalid-source-unit');
      this.#analysisReferences(archive.text);
      const prior = input.supersedes === undefined ? null : this.#sourceUnit(input.supersedes).unit;
      check(!prior || prior.projectId === projectId && prior.kind === kind, 'source-version-mismatch');
      check(input.approval, 'source-publication-approval-required');
      const requestHash = this.#sourceUnitRequestHash(input);
      const existing = this.#db.prepare('SELECT unit_id FROM source_units WHERE request_hash=?').get(requestHash);
      if (existing) {
        const existingUnit = this.#sourceUnit(String(existing.unit_id)).unit;
        this.#publicationApproval(existingUnit);
        return existingUnit;
      }
      if (prior) {
        const child = this.#db.prepare('SELECT unit_id FROM source_units WHERE supersedes=? LIMIT 1').get(prior.unitId);
        check(!child, 'source-version-stale');
      }
      const intent = this.readIntent(activity);
      check(intent?.status === 'active', 'source-publication-approval-required');
      const unit: SourceUnit = { schema: 'source-unit@1', unitId: randomUUID(), ref: structuredClone(ref), kind,
        projectId, offset, length, contentHash: sha256(content), version: (prior?.version ?? 0) + 1,
        supersedes: prior?.unitId ?? null, approval: structuredClone(input.approval) };
      this.#publicationApproval(unit, intent);
      const payload = JSON.stringify(unit);
      this.#db.prepare(`INSERT INTO source_units
        (unit_id,owner_id,project_id,source_owner,source_event_id,source_host_id,source_project_id,source_branch_id,
         source_locator,source_hash,source_byte_length,source_content_hash,kind,version,supersedes,offset,length,content_hash,
         approval_event_id,approval_locator,approval_hash,approval_byte_length,approval_content_hash,payload,payload_hash,request_hash,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(unit.unitId, this.#binding.ownerId, projectId, ref.binding.sessionId, ref.eventId, ref.binding.hostId,
          ref.binding.projectId, ref.binding.branchId, ref.locator, ref.hash, ref.byteLength, ref.contentHash, kind, unit.version,
          unit.supersedes, unit.offset, unit.length, unit.contentHash, unit.approval.eventId, unit.approval.locator,
          unit.approval.hash, unit.approval.byteLength, unit.approval.contentHash, payload, sha256(payload), requestHash,
          new Date().toISOString());
      this.#enqueueSourceProjection('session', unit.unitId, unit.ref.binding.sessionId, projectId, unit.version, unit.contentHash);
      return unit;
    });
  }

  #enqueueSourceProjection(ownerKind: 'session' | 'proposal', unitId: string, ownerId: string,
    projectId: string, generation: number, contentHash: string): void {
    this.#db.prepare(`INSERT INTO source_projection_jobs
      (job_id,owner_kind,unit_id,owner_id,project_id,generation,content_hash,status,created_at,processed_at,reason)
      VALUES (?,?,?,?,?,?,?,'pending',?,NULL,NULL)`)
      .run(randomUUID(), ownerKind, unitId, ownerId, projectId, generation, contentHash, new Date().toISOString());
  }

  #sourceAckFromUnitRow(row: Record<string, unknown>, approval: boolean): SourceAck {
    const binding: Binding = { ownerId: String(row.owner_id), hostId: String(row.source_host_id),
      projectId: String(row.source_project_id), sessionId: String(row.source_owner), branchId: String(row.source_branch_id) };
    return { schema: 'cli-source-ack@1', status: 'durable', binding,
      eventId: String(row[approval ? 'approval_event_id' : 'source_event_id']),
      locator: String(row[approval ? 'approval_locator' : 'source_locator']),
      hash: String(row[approval ? 'approval_hash' : 'source_hash']),
      byteLength: Number(row[approval ? 'approval_byte_length' : 'source_byte_length']),
      contentHash: String(row[approval ? 'approval_content_hash' : 'source_content_hash']) };
  }

  #publicationApproval(unit: SourceUnit, intent?: Intent, discovery?: DiscoverySources): void {
    const approval = unit.approval;
    check(approval && sameBinding(approval.binding, unit.ref.binding) && approval.eventId !== unit.ref.eventId,
      'source-publication-approval-required');
    const decision = this.#archiveRef(approval, discovery);
    check(!this.#isCaptureOutput(approval), 'source-derived');
    check(decision.role === 'user' && Buffer.byteLength(decision.text) <= 8192, 'source-publication-approval-required');
    let value: Record<string, unknown>;
    try { value = JSON.parse(decision.text) as Record<string, unknown>; }
    catch { throw new Error('source-publication-approval-required'); }
    check(value?.schema === 'source-publication-approval@1'
      && Object.keys(value).sort().join(',') === 'goalEventId,intentId,kind,length,offset,projectId,ref,schema'
      && JSON.stringify(value.ref) === JSON.stringify(unit.ref) && value.projectId === unit.projectId
      && value.kind === unit.kind && value.offset === unit.offset && value.length === unit.length
      && typeof value.intentId === 'string' && typeof value.goalEventId === 'string', 'source-publication-approval-required');
    if (intent) check(value.intentId === intent.intentId && value.goalEventId === intent.goalInput.eventId
      && approval.eventId !== intent.goalInput.eventId, 'source-publication-approval-required');
    check(this.#db.prepare(`SELECT 1 FROM intent_events WHERE intent_id=? AND goal_input_event_id=?
      AND session_id=? AND branch_id=? LIMIT 1`).get(value.intentId, value.goalEventId,
      unit.ref.binding.sessionId, unit.ref.binding.branchId), 'source-publication-approval-required');
  }

  #sourceUnitRequestHash(input: SourceUnitInput | SourceUnit): string {
    const { ref, projectId, kind, offset, length } = input;
    return sha256(JSON.stringify({ ref, projectId, kind, offset, length,
      supersedes: input.supersedes ?? null, approval: input.approval ?? null }));
  }

  #sourceUnit(unitId: string, discovery?: DiscoverySources, expectedProject?: string): { unit: SourceUnit; text: string } {
    uuid(unitId);
    const row = this.#db.prepare('SELECT * FROM source_units WHERE unit_id=? AND owner_id=?')
      .get(unitId, this.#binding.ownerId);
    check(row && sha256(String(row.payload)) === row.payload_hash, 'source-evidence-gap');
    const stored = row as Record<string, unknown>;
    const ref = this.#sourceAckFromUnitRow(stored, false);
    const approval = this.#sourceAckFromUnitRow(stored, true);
    const unit: SourceUnit = { schema: 'source-unit@1', unitId, ref, kind: String(stored.kind) as SourceUnit['kind'],
      projectId: String(stored.project_id), offset: Number(stored.offset), length: Number(stored.length),
      contentHash: String(stored.content_hash), version: Number(stored.version),
      supersedes: stored.supersedes === null ? null : String(stored.supersedes), approval };
    let encoded: unknown;
    try { encoded = JSON.parse(String(stored.payload)); }
    catch { throw new Error('source-evidence-gap'); }
    check(JSON.stringify(encoded) === JSON.stringify(unit)
      && unit.schema === 'source-unit@1' && unit.unitId === unitId && unit.projectId === stored.project_id
      && unit.kind === stored.kind && unit.version === stored.version && unit.supersedes === stored.supersedes
      && unit.ref.binding.sessionId === stored.source_owner && unit.ref.eventId === stored.source_event_id
      && unit.ref.locator === stored.source_locator && unit.ref.hash === stored.source_hash
      && unit.ref.byteLength === stored.source_byte_length && unit.ref.contentHash === stored.source_content_hash
      && unit.approval.eventId === stored.approval_event_id && unit.approval.locator === stored.approval_locator
      && unit.approval.hash === stored.approval_hash && unit.approval.byteLength === stored.approval_byte_length
      && unit.approval.contentHash === stored.approval_content_hash
      && Number.isSafeInteger(unit.offset) && unit.offset >= 0 && Number.isSafeInteger(unit.length)
      && unit.length > 0 && unit.length <= 4096 && /^[0-9a-f]{64}$/i.test(unit.contentHash), 'source-evidence-gap');
    check(this.#sourceUnitRequestHash(unit) === stored.request_hash, 'source-evidence-gap');
    const project = this.#db.prepare('SELECT owner_id FROM projects WHERE project_id=?').get(unit.projectId);
    check(project?.owner_id === this.#binding.ownerId, 'source-evidence-gap');
    if (expectedProject !== undefined) check(unit.projectId === expectedProject, 'source-scope-mismatch');
    discovery?.assertRead(unit.ref, unit.projectId);
    discovery?.assertRead(unit.approval, unit.projectId);
    this.#publicationApproval(unit, undefined, discovery);
    check(!this.#isCaptureOutput(unit.ref), 'source-evidence-gap');
    const raw = this.#archiveRef(unit.ref, discovery, true).text;
    this.#analysisReferences(raw, discovery, 'published-section');
    const points = Array.from(raw);
    check(unit.offset + unit.length <= points.length, 'source-evidence-gap');
    const text = points.slice(unit.offset, unit.offset + unit.length).join('');
    check(sha256(text) === unit.contentHash && Buffer.byteLength(text) <= 16384, 'source-evidence-gap');
    return { unit, text };
  }

  readonly #checkingAnalysis = new Set<string>();
  #assertAnalysisTask(activity: Activity, header: AnalysisHeader): void {
    const intent = this.readIntent(activity);
    check(intent?.status === 'active' && intent.intentId === header.intentId, 'analysis-task-not-active');
    for (const { request } of header.evidence) if ('unitId' in request && request.grantId) {
      const grant = this.#db.prepare('SELECT state,intent_id,session_id FROM memory_discovery_grants WHERE grant_id=?').get(request.grantId);
      check(grant?.state === 'active' && grant.intent_id === intent.intentId && grant.session_id === this.#binding.sessionId, 'discovery-not-authorized');
    }
  }
  #analysisReferences(text: string, discovery?: DiscoverySources, access: 'full' | 'published-section' = 'full',
    publicationEvidence = access === 'published-section'): void {
    const parsed = parseAnalysisArtifact(text);
    if (!parsed) return;
    if (discovery && access === 'full') this.#assertAnalysisTask(discovery.activity, parsed.header);
    const key = sha256(text);
    check(!this.#checkingAnalysis.has(key) && this.#checkingAnalysis.size < 16, 'analysis-reference-cycle');
    this.#checkingAnalysis.add(key);
    try {
      check(!this.#isCaptureOutput(parsed.header.task), 'source-derived');
      for (const evidence of parsed.header.evidence) {
        const request = evidence.request;
        check(request && Number.isSafeInteger(request.offset) && request.offset >= 0
          && Number.isSafeInteger(request.limit) && request.limit > 0 && request.limit <= 4096, 'analysis-evidence-gap');
        let source: string;
        if ('ref' in request) {
          check(!this.#isCaptureOutput(request.ref), 'source-derived');
          discovery?.assertRead(request.ref);
          source = this.#archiveRef(request.ref, discovery, publicationEvidence).text;
          this.#analysisReferences(source, discovery, 'full', publicationEvidence);
        } else if (this.#db.prepare('SELECT 1 FROM source_units WHERE unit_id=?').get(request.unitId)) source = this.#sourceUnit(request.unitId, discovery).text;
        else {
          this.#proposalForProjects(request.unitId, discovery?.projects ?? this.#registeredProjects(), this.#binding, discovery);
          source = String(this.#db.prepare('SELECT payload FROM evolution_proposals WHERE proposal_id=?').get(request.unitId)!.payload);
        }
        const excerpt = Array.from(source).slice(request.offset, request.offset + request.limit).join('');
        check(sha256(excerpt) === evidence.hash, 'analysis-evidence-gap');
      }
      if (parsed.header.exportInputs) {
        const exported = parsed.header.exportInputs;
        check(!this.#isCaptureOutput(exported.approval), 'source-derived');
        for (const item of exported.selection) {
          const unit = this.#db.prepare('SELECT unit_id FROM source_units WHERE unit_id=?').get(item.unitId);
          if (unit) check(this.#sourceUnit(item.unitId, discovery).unit.contentHash === item.hash, 'analysis-evidence-gap');
          else check(this.#proposalForProjects(item.unitId, discovery?.projects ?? this.#registeredProjects(), this.#binding, discovery).hash === item.hash, 'analysis-evidence-gap');
        }
      }
      if (parsed.header.supersedes) {
        check(!this.#isCaptureOutput(parsed.header.supersedes), 'source-derived');
        discovery?.assertRead(parsed.header.supersedes);
        const prior = parseAnalysisArtifact(this.#archiveRef(parsed.header.supersedes, discovery, publicationEvidence).text);
        check(prior && prior.header.artifactId === parsed.header.artifactId
          && prior.header.version + 1 === parsed.header.version, 'analysis-version-mismatch');
      }
    } finally { this.#checkingAnalysis.delete(key); }
  }

  validateAnalysisSource(activity: Activity, ref: SourceAck): void {
    this.withActivity(activity, () => {
      check(sameBinding(ref.binding, this.#binding), 'source-scope-mismatch');
      check(!this.#isCaptureOutput(ref), 'source-derived');
      this.#analysisReferences(this.#archiveRef(ref).text);
    });
  }

  renderAnalysisExport(activity: Activity, selection: ExportSelection[], approval: SourceAck): string {
    return this.withActivity(activity, () => {
      check(Array.isArray(selection) && selection.length > 0 && selection.length <= 16
        && new Set(selection.map(item => item.unitId)).size === selection.length, 'invalid-export-selection');
      check(sameBinding(approval?.binding, this.#binding), 'export-approval-required');
      this.#validateRawSource(approval);
      const decision = this.#archiveRef(approval);
      check(decision.role === 'user', 'export-approval-required');
      let value: { schema?: string; selection?: ExportSelection[] };
      try { value = JSON.parse(decision.text) as typeof value; }
      catch { throw new Error('export-approval-required'); }
      check(value && Object.keys(value).sort().join(',') === 'schema,selection'
        && value.schema === 'analysis-export-approval@1' && JSON.stringify(value.selection) === JSON.stringify(selection), 'export-approval-mismatch');
      const renderUnit = (id: string): { hash: string; markdown: string } => {
        const { unit, text } = this.#sourceUnit(id);
        check(unit.projectId === this.#binding.projectId, 'source-scope-mismatch');
        const report = parseAnalysisArtifact(this.#archiveRef(unit.ref, undefined, true).text);
        return { hash: unit.contentHash, markdown: `## ${unit.kind} · v${unit.version}\n\n${text}\n\n来源：${unit.ref.locator}\n\n来源 owner/project：${unit.ref.binding.ownerId}/${unit.ref.binding.projectId}\n\n归档 SHA-256：${unit.ref.hash}\n\n区段：${unit.offset}–${unit.offset + unit.length}；区段 SHA-256：${unit.contentHash}`
          + (report ? `\n\n报告版本：${report.header.version}；版本事件：${unit.ref.eventId}` : '') };
      };
      const sections = selection.map(item => {
        check(item && Object.keys(item).sort().join(',') === 'hash,unitId', 'invalid-export-selection');
        const source = this.#db.prepare('SELECT project_id FROM source_units WHERE unit_id=?').get(item.unitId);
        if (source) {
          check(source.project_id === this.#binding.projectId, 'source-scope-mismatch');
          const rendered = renderUnit(item.unitId);
          check(rendered.hash === item.hash, 'source-version-stale');
          return rendered.markdown;
        }
        const proposal = this.#proposalForProjects(item.unitId, localProjects(this.#binding));
        check(proposal.scope.kind === 'project' && proposal.scope.id === this.#binding.projectId && proposal.hash === item.hash, 'source-version-stale');
        const context = [
          ...(proposal.sourceUnits ?? []).map(id => renderUnit(id).markdown),
          ...proposal.evidenceRefs.map(ref => `### 获准证据\n\n${this.#archiveRef(ref).text}\n\n来源：${ref.locator}\n\n来源 owner/project：${ref.binding.ownerId}/${ref.binding.projectId}\n\n版本事件：${ref.eventId}\n\n归档 SHA-256：${ref.hash}；正文 SHA-256：${ref.contentHash}`),
        ].join('\n\n');
        return `## 待验证提案 · v${proposal.version}\n\n目标：${proposal.target}\n\n范围：${proposal.scope.kind}/${proposal.scope.id}（resolved=${proposal.scope.resolved}）\n\n目标类型：${proposal.targetType}\n\n风险：${proposal.risk}\n\n评估等级：${proposal.evaluation.level}\n\n${proposal.expectedChange}\n\n验收方法：\n\n${proposal.evaluation.assertions.map(text => `- ${text}`).join('\n')}\n\n提案：${proposal.proposalId}\n\nSHA-256：${proposal.hash}\n\n${context}`;
      });
      const output = '# Euler 分析交接\n\n状态：分析资料与待验证建议；采纳、发布和实施需当前授权。\n\n' + sections.join('\n\n---\n\n') + '\n';
      check(Buffer.byteLength(output) <= 49152, 'analysis-export-budget');
      return output;
    });
  }

  bindWorkspace(activity: Activity, workspaceId: string, projectIds: string[]): void {
    this.withActivity(activity, () => {
      uuid(workspaceId);
      check(Array.isArray(projectIds) && projectIds.length > 0 && projectIds.length <= 32
        && projectIds.includes(requireProject(this.#binding)) && new Set(projectIds).size === projectIds.length, 'invalid-workspace-membership');
      for (const projectId of projectIds) {
        uuid(projectId);
        const project = this.#db.prepare('SELECT owner_id FROM projects WHERE project_id=?').get(projectId);
        check(project?.owner_id === this.#binding.ownerId, 'invalid-workspace-membership');
      }
      this.#db.prepare('INSERT INTO workspaces VALUES (?,?)').run(workspaceId, this.#binding.ownerId);
      for (const projectId of projectIds) this.#db.prepare('INSERT INTO workspace_projects VALUES (?,?)').run(workspaceId, projectId);
      this.#db.prepare('INSERT INTO memory_scopes VALUES (?,?,1,?,NULL,NULL,?)')
        .run('workspace', workspaceId, this.#binding.ownerId, workspaceId);
    });
  }

  sessionSource(binding: Binding): BoundFile {
    check(binding.ownerId === this.#binding.ownerId && binding.hostId === this.#binding.hostId, 'store-binding-mismatch');
    const row = this.#db.prepare(`SELECT s.*,b.project_id AS confirmed_project FROM sessions s
      LEFT JOIN session_project_bindings b ON b.session_id=s.session_id
      WHERE s.session_id=? AND s.branch_id=? AND s.store_id=? AND s.owner_id=? AND s.host_id=?`)
      .get(binding.sessionId, binding.branchId, this.#storeId, binding.ownerId, binding.hostId);
    check(row && (row.project_id === binding.projectId || binding.projectId !== null && row.project_id === null
      && (row.confirmed_project === binding.projectId || binding.projectId === recoveryReadProject(this.#db, binding.sessionId))), 'store-binding-mismatch');
    return { path: String(row.source_path), identity: { dev: String(row.source_dev), ino: String(row.source_ino) } };
  }

  /** Reserve the Host's exact bytes in a committed transaction before any carrier write. */
  prepareSourceAppend(activity: Activity, prepare: () => SourceAppend | SourceAck): SourceAppend | SourceAck {
    check(this.#depth === 0, 'archive-append-in-transaction');
    return this.withActivity(activity, () => {
      this.#assertAppendOwner(activity);
      const input = prepare();
      if ('schema' in input) return input;
      uuid(input.eventId);
      check(sameBinding(input.binding, this.#binding) && typeof input.bytes === 'string'
        && Buffer.byteLength(input.bytes) <= 1_048_576 && input.bytes.endsWith('\n')
        && Number.isSafeInteger(input.offset) && input.offset > 0 && /^[a-f0-9]{64}$/.test(input.prefixHash), 'invalid-source-append');
      const pending = this.sourceAppends(activity);
      const payload = JSON.stringify(input);
      if (pending.length) {
        check(JSON.stringify(pending[0]) === payload, 'archive-append-pending');
        return structuredClone(input);
      }
      const task = this.#currentCaptureTask(input.binding.sessionId);
      const taskHash = sha256(JSON.stringify([input.binding.sessionId, input.eventId, sha256(input.bytes.slice(0, -1)), task]));
      this.#db.prepare("INSERT INTO source_appends VALUES (NULL,?,?,'pending',?,?,?,?)")
        .run(input.binding.sessionId, input.eventId, payload, sha256(payload), task, taskHash);
      return structuredClone(input);
    });
  }

  sourceAppends(activity: Activity): SourceAppend[] {
    return this.withActivity(activity, () => {
      const rows = this.#db.prepare("SELECT * FROM source_appends WHERE source_owner=? AND status='pending'").all(this.#binding.sessionId);
      if (rows.length) this.#assertAppendOwner(activity);
      return rows.map(row => {
        check(sha256(String(row.payload)) === row.payload_hash, 'archive-append-integrity');
        const input = JSON.parse(String(row.payload)) as SourceAppend;
        check(input.eventId === row.source_event_id && sameBinding(input.binding, this.#binding), 'archive-append-integrity');
        return input;
      });
    });
  }

  #assertAppendOwner(activity: Activity): void {
    const stream = this.#assertStreamNotRecovered(activity.streamId);
    if (stream.ownerKind !== 'session' || stream.ownerId !== this.#binding.sessionId)
      check(!ownerRecoveryReceipt(this.#db, 'session', this.#binding.sessionId), 'recovered-stream-blocked');
  }

  sourceAcknowledgement(activity: Activity, eventId: string): SourceAck | null {
    return this.withActivity(activity, () => this.#sourceAcknowledgement(this.#binding, eventId));
  }

  #sourceAcknowledgement(binding: Binding, eventId: string): SourceAck | null {
    const row = this.#db.prepare("SELECT * FROM source_appends WHERE source_owner=? AND source_event_id=? AND status='durable'")
      .get(binding.sessionId, eventId);
    if (!row) return null;
    check(sha256(String(row.payload)) === row.payload_hash, 'archive-append-integrity');
    const ack = JSON.parse(String(row.payload)) as SourceAck;
    check(ack.schema === 'cli-source-ack@1' && ack.status === 'durable' && ack.eventId === eventId
      && sameBinding({ ...ack.binding, projectId: binding.projectId }, binding), 'archive-append-integrity');
    return ack;
  }

  settleSourceAppend(activity: Activity, source: SourceAck): void {
    this.withActivity(activity, () => {
      this.#assertAppendOwner(activity);
      check(sameBinding(source.binding, this.#binding), 'source-scope-mismatch');
      const pending = this.sourceAppends(activity).find(item => item.eventId === source.eventId);
      check(pending && source.hash === sha256(pending.bytes.slice(0, -1))
        && source.byteLength === Buffer.byteLength(pending.bytes) - 1, 'archive-ack-failed');
      const payload = JSON.stringify(source);
      this.#db.prepare("UPDATE source_appends SET status='durable',payload=?,payload_hash=? WHERE source_owner=? AND source_event_id=? AND status='pending'")
        .run(payload, sha256(payload), source.binding.sessionId, source.eventId);
      this.#archiveRef(source);
    });
  }

  #registerSqlFunctions(): void {
    this.#db.function('euler_store_writer', () => this.#depth > 0 ? 1 : 0);
    this.#db.function('euler_job_key', { deterministic: true }, id => recoveryOwnerKey('job', String(id)));
    this.#db.function('euler_job_issue_digest', { deterministic: true }, (id, op) => ownerIssueDigest('job', String(id), String(op), 'worker'));
    this.#db.function('euler_purge_writer', () => this.#depth > 0 && this.#purging ? 1 : 0);
    this.#db.function('euler_memory_text_matches', { deterministic: true }, (text, hash, indexed) =>
      typeof text === 'string' && sha256(text) === hash && indexedMemoryText(text) === indexed ? 1 : 0);
  }

  #verifyResources(): void {
    for (const resource of Object.values(this.#resources)) sameFile(resource.path, resource.identity);
  }

  #transaction<T>(action: () => T): T {
    this.#verifyResources();
    const nested = this.#depth > 0;
    const savepoint = `store_${this.#depth}`;
    this.#db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    this.#depth++;
    try {
      const value = action();
      check(!(value instanceof Promise), 'async-store-transaction');
      this.#verifyResources();
      this.#db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
      return value;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
      throw error;
    } finally { this.#depth--; }
  }

  fence(): Fence {
    this.#verifyResources();
    const row = this.#db.prepare('SELECT * FROM owner_fences WHERE store_id=?').get(this.#storeId);
    check(row, 'missing-owner-fence');
    const cleanup = this.#purgeContinuation();
    check(row.state !== 'open' || cleanup === null, 'purge-cleanup-incomplete');
    for (const kind of ['root', 'store'] as const) {
      const resource = this.#resources[kind];
      check(row[`${kind}_path`] === resource.path && row[`${kind}_dev`] === resource.identity.dev
        && row[`${kind}_ino`] === resource.identity.ino, 'store-resource-mismatch');
    }
    return row as unknown as Fence;
  }

  #issueOwner(kind: Exclude<ExecutionOwner['kind'], 'session'>, purpose: 'worker' | 'coordinator' = 'worker'): string {
    const id = randomUUID();
    const latest = this.#db.prepare('SELECT operation_id FROM store_recovery_events ORDER BY rowid DESC LIMIT 1').get();
    if (latest) this.#db.prepare('INSERT INTO store_owner_issues VALUES (?,?,?,?,?)')
      .run(kind, id, latest.operation_id!, purpose, ownerIssueDigest(kind, id, String(latest.operation_id), purpose));
    return id;
  }

  registerNewOwner(kind: Exclude<ExecutionOwner['kind'], 'session'>): Activity {
    check(['job','maintenance','migration'].includes(kind), 'invalid-stream-owner');
    return this.#transaction(() => {
      const id = this.#issueOwner(kind), authorizationId = randomUUID();
      this.#ensureStream(kind, id, authorizationId);
      return this.register({ kind, id, authorizationId });
    });
  }

  register(owner: ExecutionOwner = { kind: 'session', id: this.#binding.sessionId, authorizationId: this.#binding.sessionId }): Activity {
    return this.#transaction(() => {
      const fence = this.fence();
      check(fence.state === 'open', 'admission-closed');
      check(!this.#db.prepare('SELECT 1 FROM owner_activities WHERE store_id=? AND incarnation=? AND epoch!=?')
        .get(this.#storeId, processIdentity.incarnation, fence.epoch), 'stale-runtime-incarnation');
      check(owner && Object.keys(owner).every(key => ['kind','id','authorizationId'].includes(key))
        && ['session','job','maintenance','migration'].includes(owner.kind), 'invalid-stream-owner');
      check(owner.kind !== 'session' || (owner.id === this.#binding.sessionId && owner.authorizationId === owner.id), 'invalid-stream-owner');
      if (owner.kind !== 'session') {
        check(!ownerRecoveryReceipt(this.#db, owner.kind, owner.id), 'recovered-stream-blocked');
        if (this.#db.prepare('SELECT 1 FROM store_recovery_events LIMIT 1').get()) {
          check(this.#db.prepare(`SELECT 1 FROM execution_streams WHERE store_id=? AND owner_kind=? AND owner_id=?
            AND project_id IS ? AND authorization_id=? AND redacted=0`).get(this.#storeId, owner.kind, owner.id, this.#binding.projectId,
              owner.authorizationId), 'stream-authorization-conflict');
        }
      }
      const stream = this.#ensureStream(owner.kind, owner.id, owner.authorizationId);
      const activity = { ...processIdentity, id: randomUUID(), epoch: fence.epoch, root: structuredClone(this.#resources.root), streamId: stream.streamId };
      this.#db.prepare(`INSERT INTO owner_activities
        (id,store_id,pid,incarnation,started_at,epoch,root_path,root_dev,root_ino,stream_id) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(activity.id, this.#storeId, activity.pid, activity.incarnation, activity.startedAt, activity.epoch,
          activity.root.path, activity.root.identity.dev, activity.root.identity.ino, activity.streamId);
      return activity;
    });
  }

  reserveChild(activity: Activity): string {
    return this.withActivity(activity, () => {
      const id = randomUUID();
      this.#assertStreamNotRecovered(activity.streamId);
      const stream = this.#ensureStream('job', this.#issueOwner('job'), activity.id);
      this.#db.prepare(`INSERT INTO owner_activities
        (id,store_id,epoch,parent_id,root_path,root_dev,root_ino,stream_id) VALUES (?,?,?,?,?,?,?,?)`)
        .run(id, this.#storeId, activity.epoch, activity.id, this.#resources.root.path,
          this.#resources.root.identity.dev, this.#resources.root.identity.ino, stream.streamId);
      return id;
    });
  }

  recordChildLaunch(parent: Activity, reservationId: string, pid: number): void {
    uuid(reservationId);
    check(Number.isSafeInteger(pid) && pid > 0, 'invalid-child-pid');
    this.#transaction(() => {
      // Reporting a previously reserved launch is control evidence, not new
      // admission; it must remain possible after closing or cancellation.
      const registered = this.#db.prepare(`SELECT * FROM owner_activities WHERE id=? AND store_id=? AND pid=?
        AND incarnation=? AND started_at=? AND epoch=? AND stream_id=?`)
        .get(parent.id, this.#storeId, processIdentity.pid, processIdentity.incarnation, processIdentity.startedAt, parent.epoch, parent.streamId);
      check(registered && registered.stop_state !== 'absent' && parent.pid === processIdentity.pid
        && parent.incarnation === processIdentity.incarnation && parent.startedAt === processIdentity.startedAt, 'invalid-parent-activity');
      const row = this.#db.prepare('SELECT * FROM owner_activities WHERE id=? AND store_id=?').get(reservationId, this.#storeId);
      check(row && row.parent_id === parent.id && (row.launch_pid === null || row.launch_pid === pid)
        && (row.pid === null || row.pid === pid), 'invalid-child-reservation');
      this.#db.prepare('UPDATE owner_activities SET launch_pid=? WHERE id=?').run(pid, reservationId);
    });
  }

  claimChild(reservationId: string): Activity {
    uuid(reservationId);
    return this.#transaction(() => {
      const fence = this.fence();
      check(fence.state === 'open', 'admission-closed');
      check(!this.#db.prepare('SELECT 1 FROM owner_activities WHERE store_id=? AND incarnation=? AND epoch!=?')
        .get(this.#storeId, processIdentity.incarnation, fence.epoch), 'stale-runtime-incarnation');
      const row = this.#db.prepare('SELECT * FROM owner_activities WHERE id=? AND store_id=?').get(reservationId, this.#storeId);
      check(row && row.parent_id !== null && row.pid === null && row.epoch === fence.epoch && row.stop_state !== 'absent'
        && (row.launch_pid === null || row.launch_pid === processIdentity.pid), 'invalid-child-reservation');
      const stream = this.#readStream(String(row.stream_id));
      this.#assertStreamNotRecovered(stream.streamId);
      check(stream.ownerKind === 'job' && stream.authorization.id === row.parent_id, 'stream-owner-evidence-gap');
      this.#db.prepare('UPDATE owner_activities SET pid=?,incarnation=?,started_at=?,launch_pid=? WHERE id=?')
        .run(processIdentity.pid, processIdentity.incarnation, processIdentity.startedAt, processIdentity.pid, reservationId);
      return { ...processIdentity, id: reservationId, epoch: fence.epoch, root: structuredClone(this.#resources.root), streamId: stream.streamId };
    });
  }

  #ensureStream(kind: ExecutionStream['ownerKind'], ownerId: string, authorizationId: string): ExecutionStream {
    uuid(ownerId); uuid(authorizationId);
    const existing = this.#db.prepare('SELECT stream_id FROM execution_streams WHERE store_id=? AND owner_kind=? AND owner_id=? AND project_id IS ?')
      .get(this.#storeId, kind, ownerId, this.#binding.projectId);
    if (existing) {
      const stream = this.#readStream(String(existing.stream_id));
      check(stream.authorization.id === authorizationId && stream.projectId === this.#binding.projectId, 'stream-authorization-conflict');
      return stream;
    }
    const id = randomUUID();
    this.#db.prepare(`INSERT INTO execution_streams
      (stream_id,store_id,owner_kind,owner_id,principal_id,origin_host_id,project_id,authorization_kind,authorization_id)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(id, this.#storeId, kind, ownerId, this.#binding.ownerId, this.#binding.hostId,
        this.#binding.projectId, 'synthetic-host-command', authorizationId);
    return this.#readStream(id);
  }

  #readStream(streamId: string): ExecutionStream {
    uuid(streamId);
    const row = this.#db.prepare('SELECT * FROM execution_streams WHERE stream_id=? AND store_id=?').get(streamId, this.#storeId);
    check(row && row.principal_id === this.#binding.ownerId && row.origin_host_id === this.#binding.hostId, 'stream-owner-evidence-gap');
    return { streamId, ownerKind: row.owner_kind as ExecutionStream['ownerKind'], ownerId: String(row.owner_id),
      principalId: String(row.principal_id), originHostId: String(row.origin_host_id), projectId: row.project_id === null ? null : String(row.project_id),
      authorization: { kind: 'synthetic-host-command', id: String(row.authorization_id) }, replayable: row.redacted === 0 };
  }

  readStream(activity: Activity, streamId: string): ExecutionStream {
    return this.withActivity(activity, () => {
      const stream = this.#readStream(streamId);
      check(stream.projectId === this.#binding.projectId, 'stream-owner-evidence-gap');
      return stream;
    });
  }

  // --- I11/T06 request ledger: durable, recoverable request facts. ----------------
  // Content stays in the owner source archive; these rows hold only the frozen
  // references, hashes, budgets and states. Receipts are log-only (Ticket 09 §14).

  #requestEvent(runId: string, kind: RequestEventKind, attemptId: string | null, payload: string, activityId: string): RequestEvent {
    const seq = Number(this.#db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM request_events WHERE run_id=?').get(runId)!.seq);
    const eventId = randomUUID();
    const createdAt = new Date().toISOString();
    const hash = sha256(payload);
    const parsed = JSON.parse(payload);
    const facts = requestFacts(kind, parsed);
    this.#db.prepare(`INSERT INTO request_events (event_id,run_id,seq,kind,attempt_id,activity_id,created_at,payload,hash,
      agent_kind,agent_terminal,agent_route,file_observed,tool_outcome,source_owner,source_event_id,discovery_grant_id,
      cache_epoch,guidance_only,reconciliation,response_stop,step_phase,step_kind,step_outcome,step_claim_head_id,step_call_id,
      step_fallback_ordinal,assembly_id,input_tokens,output_tokens,finish_reason,
      guidance_run_id,window_id,prefix_hash,operation_hash,policy_version,policy_content_hash)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(eventId, runId, seq, kind, attemptId, activityId, createdAt, payload, hash, facts.agent_kind,
        facts.agent_terminal, facts.agent_route, facts.file_observed, facts.tool_outcome, facts.source_owner,
        facts.source_event_id, facts.discovery_grant_id, facts.cache_epoch, facts.guidance_only, facts.reconciliation, facts.response_stop ?? null,
        facts.step_phase, facts.step_kind, facts.step_outcome, facts.step_claim_head_id, facts.step_call_id, facts.step_fallback_ordinal,
        facts.assembly_id, facts.input_tokens, facts.output_tokens, facts.finish_reason, facts.guidance_run_id, facts.window_id,
        facts.prefix_hash, facts.operation_hash, facts.policy_version, facts.policy_content_hash);
    if (facts.agent_kind === 'source-access') {
      const event = parsed.event as Extract<AgentEvent, { kind: 'source-access' }>;
      for (const [ordinal, grant] of (event.sourceGrantIds ?? []).entries())
        this.#db.prepare('INSERT INTO request_source_grants VALUES (?,?,?)').run(eventId, ordinal, grant);
    }
    return { eventId, runId, seq, kind, attemptId, activityId, createdAt, payload, hash };
  }

  #sourceGrants(eventId: string): string[] {
    return this.#db.prepare('SELECT grant_id FROM request_source_grants WHERE event_id=? ORDER BY ordinal')
      .all(eventId).map(row => String(row.grant_id));
  }

  // An indexed lookup cannot prove the absence of a blocker if its key was damaged.
  // Check the immutable agent facts before filtering, once per external commit on
  // this connection. Local inserts and purge write evidence and facts together.
  #verifyAgentIndex(): void {
    const version = Number(this.#db.prepare('PRAGMA data_version').get()!.data_version);
    if (version === this.#verifiedAgentVersion) return;
    for (const row of this.#db.prepare(`SELECT e.*,r.owner_id,r.owner_kind FROM request_events e JOIN request_runs r ON r.run_id=e.run_id
      WHERE r.redacted=0`).iterate()) {
      if (row.agent_kind === 'response') check(row.owner_kind === 'session' && row.source_owner === row.owner_id, 'ledger-evidence-gap');
      check(row.payload !== null && sha256(String(row.payload)) === row.hash, 'ledger-evidence-gap');
      const payload = JSON.parse(String(row.payload)) as Record<string, unknown>;
      check(payload.runId === row.run_id, 'ledger-evidence-gap');
      checkRequestFacts(row, payload);
    }
    this.#verifiedAgentVersion = version;
  }

  #assemblyMemories(assemblyId: string): AssemblyMemoryUse[] {
    const rows = this.#db.prepare('SELECT * FROM request_assembly_memories WHERE assembly_id=? ORDER BY ordinal').all(assemblyId);
    return rows.map((row, index) => {
      check(Number(row.ordinal) === index, 'ledger-evidence-gap');
      return {
        recordId: String(row.record_id),
        revisionId: String(row.revision_id),
        headEventId: String(row.head_event_id),
        hash: String(row.hash), contentHash: String(row.content_hash),
        reason: String(row.reason) as AssemblyMemoryUse['reason'],
      };
    });
  }

  #checkAssemblyMemories(assemblyId: string, usedMemories: readonly AssemblyMemoryUse[]): AssemblyMemoryUse[] {
    const typed = this.#assemblyMemories(assemblyId);
    check(typed.length === usedMemories.length && typed.every((row, index) => {
      const use = usedMemories[index]!;
      return row.recordId === use.recordId && row.revisionId === use.revisionId
        && row.headEventId === use.headEventId && row.reason === use.reason && row.hash === use.hash && row.contentHash === use.contentHash;
    }), 'ledger-evidence-gap');
    return typed.map((use, index) => ({ ...usedMemories[index], ...use }));
  }

  #verifyAssemblyMemories(): void {
    const version = Number(this.#db.prepare('PRAGMA data_version').get()!.data_version);
    if (version === this.#verifiedAssemblyMemoriesVersion) return;
    for (const table of ['request_assembly_memories','request_assembly_contexts','request_assembly_sources'])
      check(!this.#db.prepare(`SELECT 1 FROM ${table} m
      JOIN request_assemblies a ON a.assembly_id=m.assembly_id
      JOIN request_runs r ON r.run_id=a.run_id WHERE r.redacted=1 LIMIT 1`).get(), 'ledger-evidence-gap');
    for (const row of this.#db.prepare(`SELECT a.assembly_id,a.used_memories FROM request_assemblies a
      JOIN request_runs r ON r.run_id=a.run_id WHERE r.redacted=0`).iterate()) {
      check(row.used_memories !== null, 'ledger-evidence-gap');
      this.#checkAssemblyMemories(String(row.assembly_id), JSON.parse(String(row.used_memories)) as AssemblyMemoryUse[]);
    }
    this.#verifiedAssemblyMemoriesVersion = version;
  }

  #requestRun(stream: Pick<Activity, 'streamId'>, runId: string): RequestRun {
    uuid(runId);
    const row = this.#db.prepare('SELECT * FROM request_runs WHERE run_id=?').get(runId);
    check(row, 'unknown-run');
    check(row.redacted === 0, 'request-logically-purged');
    if (row.stream_id !== stream.streamId) {
      const owner = this.#readStream(String(row.stream_id)), current = this.#readStream(stream.streamId);
      check(owner.ownerKind === 'session' && current.ownerKind === 'session' && owner.ownerId === current.ownerId
        && (owner.projectId === null || owner.projectId === current.projectId), 'request-scope-mismatch');
    }
    check(sha256(String(row.budget)) === row.budget_hash, 'ledger-evidence-gap');
    const budget = JSON.parse(String(row.budget)) as ProbeBudget;
    validateBudget(budget);
    check(budget.contextLimit === Number(row.context_limit) && budget.outputReserve === Number(row.output_reserve)
      && budget.safetyMargin === Number(row.safety_margin) && budget.maxModelAttempts === Number(row.max_model_attempts)
      && budget.maxToolCalls === Number(row.max_tool_calls) && budget.maxTotalTokens === Number(row.max_total_tokens)
      && budget.wallClockMs === Number(row.wall_clock_ms) && budget.toolTimeoutMs === Number(row.tool_timeout_ms), 'ledger-evidence-gap');
    return {
      runId, streamId: String(row.stream_id), ownerKind: String(row.owner_kind) as RequestRun['ownerKind'],
      ownerId: String(row.owner_id), authorizationId: String(row.authorization_id), activityId: String(row.activity_id),
      epoch: Number(row.epoch), budget, intent: row.intent_event_id ? { eventId: String(row.intent_event_id), hash: String(row.intent_hash) } : null,
      relatedRunId: row.related_run_id ? String(row.related_run_id) : null,
      authorizedAt: String(row.authorized_at), state: String(row.state) as RequestRun['state'],
    };
  }

  #requestAssembly(row: Record<string, unknown>): RequestAssembly {
    const id = String(row.assembly_id);
    const c = this.#db.prepare('SELECT * FROM request_assembly_contexts WHERE assembly_id=?').get(id);
    const context = c ? {
      ...requestEpoch(c),
      ...(c.guidance_assembly_id !== null ? { guidanceAssemblyId: String(c.guidance_assembly_id) } : {}),
    } : undefined;
    if (c) check(c.selection_hash === sha256(String(row.selection)), 'ledger-evidence-gap');
    check(row.context === (context ? JSON.stringify(context) : null), 'ledger-evidence-gap');
    const frozen = JSON.parse(String(row.sources)) as SourceAck[];
    const refs = this.#db.prepare(`SELECT a.*,s.owner_id,s.host_id FROM request_assembly_sources a
      JOIN sessions s USING(session_id,branch_id) WHERE assembly_id=? ORDER BY ordinal`).all(id);
    check(Array.isArray(frozen) && frozen.length === refs.length, 'ledger-evidence-gap');
    const sources = refs.map((ref, ordinal) => {
      const binding = { ownerId: String(ref.owner_id), hostId: String(ref.host_id), projectId: ref.project_id as string | null,
        sessionId: String(ref.session_id), branchId: String(ref.branch_id) };
      const ack: SourceAck = { schema: 'cli-source-ack@1', status: 'durable', binding,
        eventId: String(ref.event_id), locator: String(ref.locator), hash: String(ref.hash),
        byteLength: Number(ref.byte_length), contentHash: String(ref.content_hash) };
      const original = frozen[ordinal]!;
      check(ref.ordinal === ordinal && sameSourceAck(original, ack), 'ledger-evidence-gap');
      // The identity hash includes the original wire key order.
      return { ...original, ...ack, binding: { ...original.binding, ...binding } };
    });
    const usedMemories = this.#checkAssemblyMemories(id, JSON.parse(String(row.used_memories)));
    return {
      assemblyId: String(row.assembly_id), runId: String(row.run_id), epoch: Number(row.epoch),
      route: String(row.route), model: String(row.model), policyHash: String(row.policy_hash),
      estimator: String(row.estimator) as RequestAssembly['estimator'], identityHash: String(row.identity_hash),
      payloadHash: String(row.payload_hash), byteLength: Number(row.byte_length),
      estimatedTokens: Number(row.estimated_tokens), budget: JSON.parse(String(row.budget)),
      sources, usedMemories,
      ...(row.claim_head_event_id ? { claimHeadEventId: String(row.claim_head_event_id) } : {}),
      ...(context ? { context } : {}),
      intent: row.intent_event_id ? { eventId: String(row.intent_event_id), hash: String(row.intent_hash) } : null,
      zones: JSON.parse(String(row.zones)), selection: JSON.parse(String(row.selection)),
      degradation: String(row.degradation) as RequestAssembly['degradation'],
    };
  }

  #requestAttempt(row: Record<string, unknown>, run: RequestRun): RequestAttempt {
    return {
      attemptId: String(row.attempt_id), runId: String(row.run_id), streamId: run.streamId,
      ownerKind: run.ownerKind, ownerId: run.ownerId, assemblyId: String(row.assembly_id),
      ordinal: Number(row.ordinal), payloadHash: String(row.payload_hash), byteLength: Number(row.byte_length),
      encoding: String(row.encoding) as RequestAttempt['encoding'],
      hashAlgorithm: String(row.hash_algorithm) as RequestAttempt['hashAlgorithm'],
      adapterVersion: String(row.adapter_version), startedAt: String(row.started_at),
      finishedAt: row.finished_at ? String(row.finished_at) : null,
      outcome: String(row.outcome) as RequestAttempt['outcome'],
    };
  }

  #requestRecoveryStatus(kind: ExecutionStream['ownerKind'], ownerId: string): Pick<RequestStatus, 'recovery'> {
    const recovery = ownerRecoveryReceipt(this.#db, kind, ownerId);
    return recovery ? { recovery } : {};
  }

  #assertStreamNotRecovered(streamId: string): ExecutionStream {
    const stream = this.#readStream(streamId);
    check(!this.#requestRecoveryStatus(stream.ownerKind, stream.ownerId).recovery, 'recovered-stream-blocked');
    return stream;
  }

  #requestRecoveryGate(activity: Activity, relatedRunId: string | null, currentRunId?: string): void {
    this.#assertStreamNotRecovered(activity.streamId);
    const stream = this.#readStream(activity.streamId);
    this.#verifyAgentIndex();
    // An unrelated session or already-open run must not bypass an unresolved
    // request in the same principal/project. An explicit recovery successor
    // consumes that recovery decision; any unknown in the successor blocks again.
    const blockers = this.#db.prepare(`SELECT DISTINCT r.run_id,r.owner_kind,r.owner_id,s.owner_kind AS stream_kind,s.owner_id AS stream_owner FROM request_runs r
      JOIN execution_streams s ON s.stream_id=r.stream_id
      WHERE (s.project_id=? OR (s.owner_kind='session' AND s.owner_id=?) OR (r.owner_kind='session' AND r.owner_id=?))
      AND s.principal_id=? AND r.run_id!=? AND r.redacted=0
      AND (EXISTS(SELECT 1 FROM request_attempts a WHERE a.run_id=r.run_id AND a.outcome='unknown-sent')
        OR EXISTS(SELECT 1 FROM request_events e WHERE e.run_id=r.run_id AND e.kind='run-recovery-gap')
        OR (EXISTS(SELECT 1 FROM request_events e WHERE e.run_id=r.run_id AND e.kind='agent/event@v1')
          AND (NOT EXISTS(SELECT 1 FROM request_events e WHERE e.run_id=r.run_id AND e.kind='agent/event@v1' AND e.agent_terminal IS NOT NULL)
            OR EXISTS(SELECT 1 FROM request_events e WHERE e.run_id=r.run_id AND e.kind='agent/event@v1' AND e.tool_outcome='unknown'))))
      AND NOT EXISTS(SELECT 1 FROM request_runs child WHERE child.related_run_id=r.run_id)`)
      .all(stream.projectId, this.#binding.sessionId, this.#binding.sessionId, stream.principalId, currentRunId ?? '');
    check(blockers.every(row => row.owner_kind === row.stream_kind && row.owner_id === row.stream_owner), 'stream-owner-evidence-gap');
    check(blockers.every(row => ownerRecoveryReceipt(this.#db, String(row.owner_kind), String(row.owner_id))
      || row.run_id === relatedRunId || this.#liveCapture(String(row.run_id))
      || this.#historianParentIsLive(activity, String(row.run_id))), 'request-recovery-required');
  }

  authorizeRequestRun(activity: Activity, runId: string, input: { budget: ProbeBudget; intent: { eventId: string; hash: string } | null; relatedRunId: string | null; acceptDuplicateRisk?: boolean; guidanceOnly?: true }): RequestRun {
    return this.withActivity(activity, () => {
      this.#assertStreamNotRecovered(activity.streamId);
      uuid(runId);
      validateBudget(input.budget);
      if (input.relatedRunId) {
        uuid(input.relatedRunId);
        const previous = this.requestStatus(activity, input.relatedRunId);
        check(previous.sealed, 'recovery-run-not-sealed');
        check(!this.#db.prepare('SELECT 1 FROM request_runs WHERE related_run_id=?').get(input.relatedRunId), 'recovery-already-authorized');
        const events = this.#db.prepare(`SELECT agent_kind,agent_terminal,tool_outcome,attempt_id,reconciliation FROM request_events
          WHERE run_id=? AND (agent_kind IS NOT NULL OR reconciliation IS NOT NULL)`).all(input.relatedRunId);
        // Replay still checks the transcript (including unsettled calls at terminal).
        // The decision itself uses immutable ledger facts, not the replayed JSON.
        const agent = events.some(row => row.agent_kind !== null);
        if (agent) this.#readAgentLedger(previous);
        const unresolvedTools = agent && (!events.some(row => row.agent_terminal !== null)
          || events.some(row => row.tool_outcome === 'unknown'));
        const unknown = previous.attempts.filter(attempt => attempt.outcome === 'unknown-sent');
        const unresolved = unresolvedTools || ((!agent || unknown.length > 0) && previous.attempts.some(attempt => attempt.outcome === 'received'))
          || unknown.some(attempt => {
            if (attempt.adapterVersion === API_VERSION && !legacyCountingAttempt(attempt, previous)) return true;
            return !events.some(row => row.attempt_id === attempt.attemptId && row.reconciliation === 'not-received');
          });
        check((!unresolved && !previous.events.some(event => event.kind === 'run-recovery-gap'))
          || input.acceptDuplicateRisk === true, 'duplicate-risk-approval-required');
        this.#verifyRequestSources(previous.assemblies, undefined, null);
      }
      if (input.guidanceOnly) check(input.intent === null && input.relatedRunId === null && !input.acceptDuplicateRisk, 'invalid-guidance-authorization');
      else this.#requestRecoveryGate(activity, input.relatedRunId);
      if (input.intent) { uuid(input.intent.eventId); check(input.intent.hash.length === 64, 'invalid-intent-ref'); }
      const stream = this.#readStream(activity.streamId);
      check(!this.#db.prepare('SELECT 1 FROM request_runs WHERE run_id=?').get(runId), 'run-identity-conflict');
      const authorizedAt = new Date().toISOString();
      const budgetJson = JSON.stringify(input.budget);
      this.#db.prepare(`INSERT INTO request_runs
        (run_id,stream_id,owner_kind,owner_id,authorization_id,activity_id,epoch,budget,budget_hash,
         context_limit,output_reserve,safety_margin,max_model_attempts,max_tool_calls,max_total_tokens,
         wall_clock_ms,tool_timeout_ms,intent_event_id,intent_hash,related_run_id,authorized_at,state)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(runId, stream.streamId, stream.ownerKind, stream.ownerId, stream.authorization.id, activity.id,
          activity.epoch, budgetJson, sha256(budgetJson), input.budget.contextLimit, input.budget.outputReserve,
          input.budget.safetyMargin, input.budget.maxModelAttempts, input.budget.maxToolCalls,
          input.budget.maxTotalTokens, input.budget.wallClockMs, input.budget.toolTimeoutMs,
          input.intent?.eventId ?? null, input.intent?.hash ?? null,
          input.relatedRunId, authorizedAt, 'authorized');
      this.#requestEvent(runId, 'run-authorized', null, JSON.stringify({ schema: 'run-authorized@1', runId,
        streamId: stream.streamId, ownerKind: stream.ownerKind, ownerId: stream.ownerId,
        authorizationId: stream.authorization.id, activityId: activity.id, epoch: activity.epoch,
        budget: input.budget, intent: input.intent, relatedRunId: input.relatedRunId,
        acceptDuplicateRisk: input.acceptDuplicateRisk === true, authorizedAt, ...(input.guidanceOnly ? { purpose: 'guidance-only' } : {}) }), activity.id);
      return this.#requestRun(activity, runId);
    });
  }

  #guidanceOnly(runId: string): boolean {
    const row = this.#db.prepare('SELECT * FROM request_events WHERE run_id=? AND seq=1').get(runId);
    check(row && sha256(String(row.payload)) === row.hash, 'ledger-evidence-gap');
    checkRequestFacts(row, JSON.parse(String(row.payload)));
    return row.guidance_only === 1;
  }

  #sourceRuns(runId: string, sources: SourceAck[]) {
    this.#verifyAgentIndex();
    const usedRuns = this.#db.prepare(`SELECT DISTINCT r.run_id FROM request_events e JOIN request_runs r ON r.run_id=e.run_id
      JOIN execution_streams s ON s.stream_id=r.stream_id WHERE s.owner_kind='session' AND s.owner_id=? AND r.redacted=0
      AND e.agent_kind='tool-result' AND e.source_event_id IN (SELECT value FROM json_each(?)) ORDER BY r.rowid`)
      .all(this.#binding.sessionId, JSON.stringify(sources.map(ref => ref.eventId)));
    return new Set([runId, ...usedRuns.map(row => String(row.run_id))]);
  }

  agentMemoryUses(activity: Activity, runId: string, sources: SourceAck[]): AssemblyMemoryUse[] {
    return this.withActivity(activity, () => {
      const uses = new Map<string, AssemblyMemoryUse>();
      for (const id of this.#sourceRuns(runId, sources)) for (const tool of this.agentStatus(activity, id).tools) {
        if (!['memory.search', 'source.expand'].includes(tool.name) || tool.result?.outcome !== 'success'
          || !sources.some(ref => sameSourceAck(ref, tool.result!.source))) continue;
        const raw = JSON.parse(this.#archiveRef(tool.result.source).text);
        const result = JSON.parse(raw.modelResult) as { results?: { kind: string; record: MemoryRecord }[]; record?: MemoryRecord };
        check(tool.name !== 'memory.search' || Array.isArray(result.results), 'assembly-evidence-gap');
        const records = tool.name === 'memory.search' ? result.results!.filter(hit => hit.kind === 'memory').map(hit => hit.record)
          : result.record ? [result.record] : [];
        for (const record of records) {
          check(record.hash === sha256(this.#snapshotBytes(record)), 'assembly-evidence-gap');
          const use: AssemblyMemoryUse = { recordId: record.recordId, revisionId: record.revisionId,
            headEventId: record.headEventId, hash: record.hash, contentHash: record.contentHash, reason: 'retrieved-memory' };
          const prior = uses.get(use.recordId);
          check(!prior || JSON.stringify(prior) === JSON.stringify(use), 'memory-stale');
          uses.set(use.recordId, use);
        }
      }
      return [...uses.values()];
    });
  }

  #validateMemoryRetrieval(agent: AgentStatus, result: ToolResult): void {
    const tool = agent.tools.find(item => item.callId === result.callId);
    const response = agent.responses.find(item => item.attemptId === tool?.attemptId);
    check(tool?.name === 'memory.search' && response && result.retrieval, 'retrieval-receipt-mismatch');
    const reply = JSON.parse(this.#archiveRef(response.source).text) as { calls: { id: string; arguments: Record<string, unknown> }[] };
    const call = reply.calls.find(item => item.id === result.callId);
    check(call && sha256(JSON.stringify(call.arguments)) === tool.argumentsHash && typeof call.arguments.query === 'string', 'retrieval-receipt-mismatch');
    const raw = JSON.parse(this.#archiveRef(result.source).text) as { callId: string; outcome: string; modelResult: string };
    check(raw.callId === result.callId && raw.outcome === result.outcome, 'retrieval-receipt-mismatch');
    assertMemoryRetrievalReceipt(result.retrieval, raw.modelResult, call.arguments.query, result.outcome === 'success');
  }

  agentSourceSelections(activity: Activity, runId: string, sources: SourceAck[]): RequestAssemblyInput['selection'] {
    return this.withActivity(activity, () => {
      const selection: RequestAssemblyInput['selection'] = sources.map((source, ordinal) => ({ ordinal, hash: source.hash, reason: 'mandatory-source' }));
      for (const id of this.#sourceRuns(runId, sources)) {
        const agent = this.agentStatus(activity, id);
        for (const tool of agent.tools) {
          if (!tool.result?.retrieval) continue;
          const ordinal = sources.findIndex(source => sameSourceAck(source, tool.result!.source));
          if (ordinal < 0) continue;
          this.#validateMemoryRetrieval(agent, tool.result);
          selection[ordinal]!.retrieval = memoryDelivery(tool.callId, tool.result.retrieval);
        }
      }
      return selection;
    });
  }

  appendRequestAssembly(activity: Activity, input: RequestAssemblyInput): RequestAssembly {
    return this.withActivity(activity, () => {
      const run = this.#requestRun(activity, input.runId);
      check(run.state === 'authorized' && run.epoch === activity.epoch, 'run-not-admissible');
      check(['none', 'compact', 'selected', 'window'].includes(input.degradation) && input.estimator === 'utf8-bytes-upper-bound@1'
        && input.route.length > 0 && input.model.length > 0 && input.policyHash.length === 64
        && input.sources.length > 0 && input.sources.every(source => source.schema === 'cli-source-ack@1' && source.status === 'durable')
        && input.sources.every((source, index) => input.sources.findIndex(candidate => sameSourceAck(candidate, source)) === index)
        && input.selection.length === input.sources.length, 'invalid-assembly');
      validateBudget(input.budget);
      check(Object.entries(run.budget).every(([key, value]) => input.budget[key as keyof ProbeBudget] === value), 'assembly-budget-mismatch');
      check(input.epoch === run.epoch, 'assembly-epoch-mismatch');
      check(input.selection.every((item, index) => item.ordinal === index && item.hash === input.sources[index]?.hash
        && item.reason === 'mandatory-source'), 'invalid-assembly-selection');
      if (input.claimHeadEventId !== undefined) {
        uuid(input.claimHeadEventId);
        check(run.ownerKind === 'job' && this.#db.prepare('SELECT 1 FROM capture_work WHERE job_id=? AND run_id=? AND expected_head_id=?')
          .get(run.ownerId, run.runId, input.claimHeadEventId), 'capture-claim-mismatch');
      }
      if (input.context) {
        uuid(input.context.windowId); uuid(input.context.cacheEpoch);
        if (input.context.guidanceRunId !== undefined) uuid(input.context.guidanceRunId);
        if (input.context.guidanceAssemblyId !== undefined) uuid(input.context.guidanceAssemblyId);
        check(/^[a-f0-9]{64}$/.test(input.context.prefixHash)
          && /^[a-f0-9]{64}$/.test(input.context.operationHash), 'invalid-context-identity');
      }
      this.#assertAgentContext(activity, this.requestStatus(activity, input.runId), input, null);
      if (input.context) {
        const opening = this.#db.prepare("SELECT payload FROM request_events WHERE run_id=? AND kind='agent/event@v1' ORDER BY seq LIMIT 1").get(input.runId)!;
        const expected = policyMessage(this.#activePolicy(), JSON.parse(String(opening.payload)).event.files);
        const wire = JSON.parse(input.payload);
        check(wire?.schema === 'euler-model@1' && wire.messages === undefined && wire.p0?.policy === expected
          || wire?.schema === undefined && Array.isArray(wire?.messages) && wire.messages[0]?.role === 'system' && wire.messages[0].content === expected,
        'assembly-policy-mismatch');
      }
      const usedMemories = input.usedMemories ?? [];
      check(Array.isArray(usedMemories) && usedMemories.length <= (input.context ? input.budget.maxToolCalls * 8 : 16)
        && new Set(usedMemories.map(item => item.recordId)).size === usedMemories.length, 'invalid-assembly-selection');
      const projects = input.context?.discoveryGrantId ? this.#discoveryProjects(activity, input.context.discoveryGrantId).projects : undefined;
      const snapshots = usedMemories.map(use => this.#assemblyMemory(activity, use, true, projects));
      check(!this.#guidanceOnly(input.runId) || input.route === 'guidance-acceptance' && !input.context, 'guidance-only-authorization');
      if (input.route === 'local-counting') {
        let payload: { schema?: string; memories?: unknown; operationSummaries?: unknown; operationArchive?: unknown; messages?: { role?: string; content?: unknown }[] };
        try { payload = JSON.parse(input.payload) as typeof payload; }
        catch { throw new Error('assembly-payload-mismatch'); }
        check(usedMemories.every(use => use.reason === 'selected-memory')
          && payload.schema === 'synthetic-request@1' && input.sources.length === 1
          && sameBinding(input.sources[0]!.binding, this.#binding) && Array.isArray(payload.messages)
          && payload.messages.length === 2 && payload.messages[1]?.role === 'user'
          && payload.messages[1].content === this.#archiveRef(input.sources[0]!).text
          && JSON.stringify(payload.operationSummaries ?? []) === JSON.stringify(this.correctionModelContext(activity, input.budget).operationSummaries)
          && JSON.stringify(payload.operationArchive) === JSON.stringify(this.correctionModelContext(activity, input.budget).operationArchive)
          && JSON.stringify(payload.memories ?? []) === JSON.stringify(
          snapshots.map(record => ({ kind: 'untrusted-memory', recordId: record.recordId,
            revisionId: record.revisionId, content: record.content }))), 'assembly-payload-mismatch');
      } else check(input.context || usedMemories.length === 0, 'assembly-memory-unavailable');
      const frozen = freezeRequestPayload(input.payload);
      check(frozen.payloadHash === input.payloadHash && frozen.byteLength === input.byteLength
        && input.byteLength > 0 && input.estimatedTokens === input.byteLength, 'payload-freeze-mismatch');
      const identityHash = assemblyIdentityHash(input);
      const existing = this.#db.prepare('SELECT * FROM request_assemblies WHERE run_id=? AND identity_hash=?')
        .get(input.runId, identityHash);
      if (existing) {
        check(existing.payload_hash === input.payloadHash && existing.byte_length === input.byteLength
          && existing.epoch === input.epoch && existing.route === input.route && existing.model === input.model
          && existing.policy_hash === input.policyHash && existing.estimator === input.estimator
          && existing.estimated_tokens === input.estimatedTokens && existing.budget === JSON.stringify(input.budget)
          && existing.sources === JSON.stringify(input.sources)
          && existing.used_memories === JSON.stringify(usedMemories)
          && existing.claim_head_event_id === (input.claimHeadEventId ?? null)
          && existing.intent_event_id === (input.intent?.eventId ?? null)
          && existing.intent_hash === (input.intent?.hash ?? null)
          && existing.zones === JSON.stringify(input.zones) && existing.selection === JSON.stringify(input.selection)
          && existing.degradation === input.degradation && existing.context === (input.context ? JSON.stringify(input.context) : null), 'assembly-identity-conflict');
        return this.#requestAssembly(existing);
      }
      const assemblyId = randomUUID();
      const capture = this.#isCaptureRun(run) ? captureRouteFacts(input.route) : null;
      this.#db.prepare('INSERT INTO request_assemblies VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(assemblyId, input.runId, input.epoch, input.route, input.model, input.policyHash, input.estimator,
          identityHash, input.payloadHash, input.byteLength, input.estimatedTokens, JSON.stringify(input.budget),
          JSON.stringify(input.sources), JSON.stringify(usedMemories), input.intent?.eventId ?? null, input.intent?.hash ?? null,
          JSON.stringify(input.zones), JSON.stringify(input.selection), input.degradation, 'not-dispatched', input.claimHeadEventId ?? null,
          input.context ? JSON.stringify(input.context) : null, capture?.phase ?? null, capture?.ordinal ?? null);
      const context = input.context;
      if (context) this.#db.prepare('INSERT INTO request_assembly_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(assemblyId, sha256(JSON.stringify(input.selection)), context.windowId, context.cacheEpoch, context.prefixHash, context.operationHash,
          context.policyVersion ?? null, context.policyContentHash ?? null, context.guidanceRunId ?? null,
          context.guidanceAssemblyId ?? null, context.discoveryGrantId ?? null);
      for (const [ordinal, source] of input.sources.entries()) {
        this.#db.prepare('INSERT INTO request_assembly_sources VALUES (?,?,?,?,?,?,?,?,?,?)')
          .run(assemblyId, ordinal, source.binding.sessionId, source.binding.branchId, source.binding.projectId, source.eventId, source.locator,
            source.hash, source.byteLength, source.contentHash);
      }
      for (const [ordinal, use] of usedMemories.entries()) {
        this.#db.prepare('INSERT INTO request_assembly_memories VALUES (?,?,?,?,?,?,?,?)')
          .run(assemblyId, ordinal, use.recordId, use.revisionId, use.headEventId, use.hash, use.contentHash, use.reason);
      }
      this.#requestEvent(input.runId, 'context/assembly@v1', null, JSON.stringify({
        schema: 'context/assembly@v1', assemblyId, runId: input.runId, epoch: input.epoch, route: input.route,
        model: input.model, policyHash: input.policyHash, estimator: input.estimator, payloadHash: input.payloadHash,
        byteLength: input.byteLength, estimatedTokens: input.estimatedTokens, budget: input.budget,
        zones: input.zones, selection: input.selection,
        sources: input.sources.map(source => ({ eventId: source.eventId, hash: source.hash })),
        usedMemories, ...(input.claimHeadEventId ? { claimHeadEventId: input.claimHeadEventId } : {}),
        intent: input.intent, degradation: input.degradation, ...(input.context ? { context: input.context } : {}),
      }), activity.id);
      return this.#requestAssembly(this.#db.prepare('SELECT * FROM request_assemblies WHERE assembly_id=?').get(assemblyId)!);
    });
  }

  revokeRequestRun(activity: Activity, runId: string): RequestRun {
    return this.withActivity(activity, () => {
      const run = this.#requestRun(activity, runId);
      if (run.state === 'revoked') return run;
      check(run.state === 'authorized', 'run-sealed');
      this.#db.prepare("UPDATE request_runs SET state='revoked' WHERE run_id=?").run(runId);
      this.#requestEvent(runId, 'run-revoked', null, JSON.stringify({ schema: 'run-revoked@1', runId,
        activityId: activity.id, revokedAt: new Date().toISOString() }), activity.id);
      return this.#requestRun(activity, runId);
    });
  }

  sealRequestRun(activity: Activity, runId: string): RequestRun {
    return this.withActivity(activity, () => {
      const run = this.#requestRun(activity, runId);
      // Explicit sealing may close an intact recovered ledger; it never settles an attempt.
      const stream = this.#readStream(run.streamId);
      check(run.ownerKind === stream.ownerKind && run.ownerId === stream.ownerId, 'stream-owner-evidence-gap');
      ownerRecoveryReceipt(this.#db, stream.ownerKind, stream.ownerId);
      return this.#sealRun(run, activity.id);
    });
  }

  sealRecoveredWorkerRequest(coordinator: string, runId: string): void {
    check(this.#assertCoordinator(coordinator).state === 'exclusive', 'maintenance-not-exclusive');
    const projectId = requireProject(this.#binding);
    check(this.acquireMaintenance(coordinator).acquired && this.fence().state === 'exclusive', 'maintenance-residuals-or-participants');
    this.#assertNoPendingRestore();
    this.#assertNoSnapshotCleanup();
    this.auditStore(coordinator);
    this.#transaction(() => {
      const fence = this.#assertCoordinator(coordinator);
      check(fence.state === 'exclusive' && fence.coordinator_activity && fence.coordinator_stream, 'maintenance-not-exclusive');
      check(this.#readStream(fence.coordinator_stream).projectId === projectId, 'request-scope-mismatch');
      check(this.currentBinding().projectId === projectId, 'session-binding-changed');
      const ledger = this.#readProjectRequestLedger(runId);
      check(ledger.recovery && ledger.run.ownerKind !== 'session', 'recovered-worker-required');
      this.#sealRun(ledger.run, fence.coordinator_activity);
    });
  }

  #sealRun(run: RequestRun, activityId: string): RequestRun {
    if (run.state === 'sealed') return run;
    const { runId } = run;
    this.#db.prepare("UPDATE request_runs SET state='sealed' WHERE run_id=?").run(runId);
    this.#requestEvent(runId, 'run-sealed', null, JSON.stringify({ schema: 'run-sealed@1', runId,
      activityId, sealedAt: new Date().toISOString() }), activityId);
    return { ...run, state: 'sealed' };
  }

  startRequestAttempt(activity: Activity, input: { runId: string; assemblyId: string; payloadHash: string; byteLength: number; adapterVersion: string }): RequestAttempt {
    return this.withActivity(activity, () => {
      const run = this.#requestRun(activity, input.runId);
      check(run.state === 'authorized' && run.epoch === activity.epoch, 'run-not-admissible');
      check(!this.#guidanceOnly(input.runId), 'guidance-only-authorization');
      uuid(input.assemblyId);
      check(input.payloadHash.length === 64 && input.byteLength > 0 && input.adapterVersion.length > 0, 'invalid-attempt');
      const status = this.requestStatus(activity, input.runId);
      this.#requestRecoveryGate(activity, status.run.relatedRunId, input.runId);
      check(!this.#db.prepare("SELECT 1 FROM request_events WHERE run_id=? AND agent_route='owner-project-rule'").get(input.runId),
        'owner-command-no-provider');
      const frozenAssembly = status.assemblies.find(item => item.assemblyId === input.assemblyId);
      check(frozenAssembly && this.#requestIntentCurrent(activity, run, frozenAssembly), 'intent-stale');
      check(input.adapterVersion !== 'local-counting@1' || isCountingAssembly(frozenAssembly), 'invalid-attempt');
      this.#verifyRequestSources([frozenAssembly], activity);
      this.#assertAgentContext(activity, status, frozenAssembly, frozenAssembly.assemblyId);
      if (run.ownerKind === 'session') this.correctionModelSummaries(activity);
      const projects = frozenAssembly.context?.discoveryGrantId ? this.#discoveryProjects(activity, frozenAssembly.context.discoveryGrantId).projects : undefined;
      for (const use of frozenAssembly.usedMemories) this.#assemblyMemory(activity, use, true, projects);
      const assembly = this.#db.prepare('SELECT * FROM request_assemblies WHERE assembly_id=? AND run_id=?')
        .get(input.assemblyId, input.runId);
      check(assembly, 'unknown-assembly');
      const attempts = Number(this.#db.prepare('SELECT COUNT(*) AS n FROM request_attempts WHERE run_id=?').get(input.runId)!.n);
      check(attempts < run.budget.maxModelAttempts, 'attempt-budget-exhausted');
      const usedTokens = chargedRequestTokens(status);
      const reserved = input.byteLength + run.budget.outputReserve + run.budget.safetyMargin;
      check(reserved <= run.budget.contextLimit, 'context-budget-exhausted');
      check(usedTokens + reserved <= run.budget.maxTotalTokens, 'token-budget-exhausted');
      check(!this.#db.prepare("SELECT 1 FROM request_attempts WHERE run_id=? AND outcome='unknown-sent'").get(input.runId), 'unknown-attempt-requires-reconciliation');
      check(assembly.payload_hash === input.payloadHash && assembly.byte_length === input.byteLength, 'attempt-payload-mismatch');
      // Admission linearization point: the attempt/activity registration commits
      // atomically with the re-verified authorization snapshot (Ticket 09 §15a).
      const ownership = this.bindAttempt(activity, input.runId);
      const ordinal = Number(this.#db.prepare('SELECT COUNT(*) AS n FROM request_attempts WHERE assembly_id=?')
        .get(input.assemblyId)!.n) + 1;
      const startedAt = new Date().toISOString();
      this.#db.prepare('INSERT INTO request_attempts VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(ownership.attemptId, input.assemblyId, input.runId, ordinal, input.payloadHash, input.byteLength,
          REQUEST_ENCODING, REQUEST_HASH_ALGORITHM, input.adapterVersion, startedAt, null, 'unknown-sent');
      this.#db.prepare("UPDATE request_assemblies SET state='unknown-sent' WHERE assembly_id=?").run(input.assemblyId);
      this.#requestEvent(input.runId, 'model/request-attempt-started@v1', ownership.attemptId, JSON.stringify({
        schema: 'model/request-attempt-started@v1', attemptId: ownership.attemptId, runId: input.runId,
        assemblyId: input.assemblyId, ordinal, route: String(assembly.route), model: String(assembly.model),
        payloadHash: input.payloadHash, byteLength: input.byteLength, encoding: REQUEST_ENCODING,
        hashAlgorithm: REQUEST_HASH_ALGORITHM, adapterVersion: input.adapterVersion, startedAt,
      }), activity.id);
      return this.#requestAttempt(this.#db.prepare('SELECT * FROM request_attempts WHERE attempt_id=?').get(ownership.attemptId)!, run);
    });
  }

  assertDispatchBoundary(): void {
    check(this.#depth === 0, 'dispatch-inside-transaction');
  }

  requestMaySend(activity: Activity, runId: string): boolean {
    return this.withActivity(activity, () => {
      const status = this.requestStatus(activity, runId);
      const attempt = status.attempts.find(item => item.outcome === 'unknown-sent');
      const assembly = status.assemblies.find(item => item.assemblyId === attempt?.assemblyId);
      this.#verifyRequestSources(status.assemblies, activity, assembly?.assemblyId);
      if (assembly) {
        this.#assertAgentContext(activity, status, assembly, assembly.assemblyId);
        const projects = assembly.context?.discoveryGrantId ? this.#discoveryProjects(activity, assembly.context.discoveryGrantId).projects : undefined;
        for (const use of assembly.usedMemories) this.#assemblyMemory(activity, use, true, projects);
      }
      return chargedRequestTokens(status) <= status.run.budget.maxTotalTokens
        && status.run.state === 'authorized' && status.run.epoch === activity.epoch
        && Boolean(assembly && this.#requestIntentCurrent(activity, status.run, assembly));
    });
  }

  #assertAgentContext(activity: Activity, status: RequestStatus, assembly: RequestAssemblyInput | RequestAssembly, frozenId: string | null): void {
    // Counting probes also append task-outcome Agent events without using model windows.
    if (!this.#db.prepare("SELECT 1 FROM request_events WHERE run_id=? AND agent_kind='window-opened'").get(status.run.runId)) {
      check(!assembly.context, 'context-owner-mismatch'); return;
    }
    check(assembly.context, 'context-identity-required');
    const agent = this.#readAgentLedger(status);
    const transition = this.#db.prepare(`SELECT * FROM request_events WHERE run_id=?
      AND agent_kind IN ('cache-epoch-opened','cache-epoch-invalidated') ORDER BY seq DESC LIMIT 1`).get(status.run.runId);
    const current = transition?.agent_kind === 'cache-epoch-opened' ? requestEpoch(transition) : null;
    check(JSON.stringify(current) === JSON.stringify(agent.cacheEpoch), 'ledger-evidence-gap');
    const policy = this.#activePolicy();
    check(assembly.context.policyVersion === policy?.version && assembly.context.policyContentHash === policy?.contentHash, 'policy-stale');
    for (const selected of agent.windows.at(-1)?.compartments ?? []) {
      const compartment = this.readCompartment(activity, selected.jobId);
      check(sameSourceAck(compartment.source, selected.source)
        && [compartment.source, ...compartment.body.citations].every(ref => assembly.sources.some(source => sameSourceAck(source, ref))), 'compartment-snapshot-stale');
    }
    const { guidanceAssemblyId, ...epoch } = assembly.context;
    check(current && JSON.stringify(current) === JSON.stringify(epoch), 'cache-epoch-stale');
    if (current.discoveryGrantId) this.#discoveryProjects(activity, current.discoveryGrantId);
    check(Boolean(current.guidanceRunId) === Boolean(guidanceAssemblyId), 'guidance-snapshot-stale');
    if (current.guidanceRunId) {
      const guidance = this.requestStatus(activity, current.guidanceRunId);
      const selected = guidance.assemblies.at(-1);
      check(guidance.run.state === 'authorized' && guidance.run.epoch === activity.epoch
        && selected && selected.assemblyId === guidanceAssemblyId && selected.route === 'guidance-acceptance', 'guidance-snapshot-stale');
      const sources = selected.sources.filter(source => source.contentHash === selected.payloadHash);
      check(sources.length === 1 && assembly.sources.some(source => sameSourceAck(source, sources[0])), 'guidance-snapshot-stale');
      const text = this.#archiveRef(sources[0]!).text;
      check(Buffer.byteLength(text) === selected.byteLength, 'guidance-snapshot-stale');
      const instruction = JSON.parse(text) as { schema: string; intent: RequestAssemblyInput['intent'];
        membership: ReturnType<ProbeStore['guidanceMembership']>; ownerPolicy?: PolicyRef; problems: string[] };
      assertPolicyRef(policy, instruction.ownerPolicy);
      check(instruction.schema === 'instruction-snapshot@1' && instruction.problems.length === 0
        && JSON.stringify(instruction.intent) === JSON.stringify(assembly.intent), 'guidance-snapshot-stale');
      check(JSON.stringify(instruction.membership) === JSON.stringify(this.guidanceMembership(activity,
        instruction.membership.projects.map(project => project.projectId))), 'guidance-membership-stale');
    }
    check(current.operationHash === sha256(JSON.stringify(this.correctionModelSummaries(activity))), 'operation-summary-stale');
    check(JSON.stringify(assembly.usedMemories ?? []) === JSON.stringify(this.agentMemoryUses(activity, status.run.runId, assembly.sources)),
      'assembly-memory-mismatch');
    const selectionHash = frozenId !== null
      ? this.#db.prepare('SELECT selection_hash FROM request_assembly_contexts WHERE assembly_id=?').get(frozenId)?.selection_hash
      : sha256(JSON.stringify(assembly.selection));
    check(selectionHash === sha256(JSON.stringify(this.agentSourceSelections(activity, status.run.runId, assembly.sources))),
      'assembly-retrieval-mismatch');
  }

  #isCaptureRun(run: RequestRun): boolean {
    return run.ownerKind === 'job' && Boolean(this.#db.prepare(
      'SELECT 1 FROM capture_jobs WHERE job_id=? UNION ALL SELECT 1 FROM capture_work WHERE job_id=? OR run_id=? LIMIT 1')
      .get(run.ownerId, run.ownerId, run.runId));
  }

  #requestIntentCurrent(activity: Activity, run: RequestRun, assembly: RequestAssembly): boolean {
    if (this.#isCaptureRun(run)) {
      const work = this.#db.prepare('SELECT * FROM capture_work WHERE job_id=? AND run_id=?').get(run.ownerId, run.runId);
      check(work, 'capture-evidence-gap');
      this.#captureWorkBudget(work);
      const capture = this.#db.prepare('SELECT payload_hash,source_event_id FROM capture_jobs WHERE job_id=?').get(run.ownerId);
      check(capture, 'capture-evidence-gap');
      if (work.lease_activity !== activity.id || Number(work.lease_until) <= Date.now() || Number(work.deadline) <= Date.now()
        || !['proposing','verifying','comparing'].includes(String(work.stage))) return false;
      const job = this.#captureJob(run.ownerId);
      for (const ref of job.range) this.#validateSource(ref, undefined, job.scope);
      if (job.stage === 'comparing' && JSON.stringify(this.#promotionPeers(job.record!))
        !== JSON.stringify(this.#memoryComparisonState(job.jobId).peers)) return false;
      return job.scope.resolved && (job.record?.headEventId ?? null) === (assembly.claimHeadEventId ?? null)
        && (!job.record || job.record.headEventId === work.expected_head_id)
        && assembly.intent?.eventId === capture.source_event_id && assembly.intent?.hash === capture.payload_hash;
    }
    const current = this.readIntent(activity);
    return current?.status === 'active' && current.eventId === assembly.intent?.eventId && current.hash === assembly.intent?.hash;
  }

  finishRequestAttempt(activity: Activity, input: { attemptId: string; outcome: 'received' | 'cancelled-before-send'; usage?: { count: number; inputTokens?: number; outputTokens?: number; modelHash?: string; finishReason?: string } | null }): RequestAttempt {
    return this.withActivity(activity, () => {
      uuid(input.attemptId);
      check(input.outcome === 'received' || input.outcome === 'cancelled-before-send', 'invalid-attempt-outcome');
      if (input.usage) {
        check(Number.isSafeInteger(input.usage.count) && input.usage.count > 0, 'invalid-usage');
        for (const value of [input.usage.inputTokens, input.usage.outputTokens]) check(value === undefined || (Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000), 'invalid-usage');
        check(input.usage.modelHash === undefined || /^[0-9a-f]{64}$/.test(input.usage.modelHash), 'invalid-model-hash');
        check(input.usage.finishReason === undefined || ['end', 'tools', 'length', 'error'].includes(input.usage.finishReason), 'invalid-finish-reason');
      }
      const row = this.#db.prepare('SELECT * FROM request_attempts WHERE attempt_id=?').get(input.attemptId);
      check(row, 'unknown-attempt');
      const run = this.#requestRun(activity, String(row.run_id));
      const status = this.requestStatus(activity, run.runId);
      this.#verifyRequestSources(status.assemblies.filter(item => item.assemblyId === row.assembly_id));
      const ownership = this.#db.prepare("SELECT activity_id FROM execution_events WHERE attempt_id=? AND kind='attempt-bound'")
        .get(input.attemptId);
      check(ownership?.activity_id === activity.id, 'attempt-owner-mismatch');
      check(row.outcome === 'unknown-sent', 'attempt-settled-or-unknown');
      const finishedAt = new Date().toISOString();
      this.#db.prepare('UPDATE request_attempts SET outcome=?, finished_at=? WHERE attempt_id=?')
        .run(input.outcome, finishedAt, input.attemptId);
      const outcomes = this.#db.prepare('SELECT outcome FROM request_attempts WHERE assembly_id=? ORDER BY ordinal')
        .all(String(row.assembly_id)).map(attempt => ({ outcome: String(attempt.outcome) as RequestAttempt['outcome'] }));
      this.#db.prepare('UPDATE request_assemblies SET state=? WHERE assembly_id=?')
        .run(deriveAssemblyState(outcomes), String(row.assembly_id));
      this.#requestEvent(String(row.run_id), 'model/request-attempt-finished@v1', input.attemptId, JSON.stringify({
        schema: 'model/request-attempt-finished@v1', attemptId: input.attemptId, runId: String(row.run_id),
        assemblyId: String(row.assembly_id), ordinal: Number(row.ordinal), outcome: input.outcome,
        finishedAt, usage: input.usage ?? null,
      }), activity.id);
      return this.#requestAttempt(this.#db.prepare('SELECT * FROM request_attempts WHERE attempt_id=?').get(input.attemptId)!,
        this.#requestRun(activity, String(row.run_id)));
    });
  }

  #assemblyMemory(activity: Activity, use: AssemblyMemoryUse, requireCurrent = false, projects: readonly string[] = localProjects(this.#binding)): MemoryRecord {
    check(use && Object.keys(use).sort().join(',') === 'contentHash,hash,headEventId,reason,recordId,revisionId'
      && ['selected-memory', 'retrieved-memory'].includes(use.reason), 'invalid-assembly-selection');
    uuid(use.recordId);
    uuid(use.revisionId);
    uuid(use.headEventId);
    const current = requireCurrent ? this.#readMemoryUnsafe(use.recordId, projects) : this.#replayMemory(use.recordId);
    if (!requireCurrent) {
      const head = this.#db.prepare('SELECT snapshot,snapshot_hash,head_event_id FROM memory_heads WHERE record_id=?')
        .get(use.recordId);
      check(head && head.snapshot === this.#snapshotBytes(current) && head.snapshot_hash === current.hash
        && head.head_event_id === current.headEventId, 'memory-evidence-gap');
    }
    const event = this.#db.prepare('SELECT after_snapshot FROM memory_events WHERE event_id=? AND record_id=?')
      .get(use.headEventId, use.recordId);
    check(event, 'assembly-evidence-gap');
    const snapshot = this.#parseMemorySnapshot(String(event.after_snapshot));
    check(snapshot.revisionId === use.revisionId && snapshot.hash === use.hash
      && snapshot.contentHash === use.contentHash && snapshot.lifecycle === 'active'
      && snapshot.verification === 'verified', 'assembly-evidence-gap');
    this.#verifyRevision(snapshot);
    this.#validateScope(snapshot.scope, projects);
    this.#validateSource(snapshot.source, undefined, snapshot.scope, projects);
    this.#checkVerification(snapshot, true, projects);
    this.#assertRawSourceAccess(activity, snapshot.source, projects);
    if (requireCurrent) {
      check(current.headEventId === use.headEventId && current.lifecycle === 'active' && current.verification === 'verified'
        && !current.conflictSetId && !memoryTemporalStatus(current, Date.now()), 'memory-stale');
      if (use.reason === 'selected-memory') {
        check(memoryApplicability(current.appliesTo, { agent: 'cli', platform: process.platform }) === 'applicable', 'memory-stale');
        this.#eligible(current);
      } else this.#validateMemorySources(current, projects);
    }
    return snapshot;
  }

  #sessionReadScope(ref: SourceAck): boolean {
    return sameBinding({ ...ref.binding, projectId: this.#binding.projectId }, this.#binding)
      && (ref.binding.projectId === null || ref.binding.projectId === this.#binding.projectId
        || this.#binding.projectId === null && ref.binding.projectId === recoveryReadProject(this.#db, ref.binding.sessionId));
  }

  recoveredSourceReadable(activity: Activity, ref: SourceAck): boolean {
    return this.withActivity(activity, () => this.#sessionReadScope(ref) && recoveryAllowsRead(this.#db, ref));
  }

  #assertRawSourceAccess(activity: Activity, ref: SourceAck, projects?: readonly string[]): string[] {
    check(recoveryAllowsRead(this.#db, ref), 'discovery-not-authorized');
    const dependencies = new Set<string>();
    this.#verifyAgentIndex();
    const bindings = this.#db.prepare(`SELECT e.event_id,e.run_id,e.discovery_grant_id,r.stream_id FROM request_events e
      JOIN request_runs r ON r.run_id=e.run_id WHERE e.kind='agent/event@v1'
      AND e.agent_kind='source-access' AND e.source_owner=? AND e.source_event_id=?`)
      .all(ref.binding.sessionId, ref.eventId);
    for (const binding of bindings) {
      const ledger = this.#readRequestLedger(this.#requestRun({ streamId: String(binding.stream_id) }, String(binding.run_id)));
      const event = JSON.parse(ledger.events.find(item => item.eventId === binding.event_id)!.payload).event as Extract<AgentEvent, { kind: 'source-access' }>;
      check(sameBinding(event.binding, ref.binding) && this.#readAgentLedger(ledger).discoveryGrantId === binding.discovery_grant_id, 'source-access-mismatch');
      const grants = this.#sourceGrants(String(binding.event_id));
      if (binding.discovery_grant_id !== null) grants.unshift(String(binding.discovery_grant_id));
      for (const grantId of grants) {
        const required = this.#discoveryProjects(activity, grantId).projects;
        if (projects) check(required.every(project => projects.includes(project)), 'discovery-not-authorized');
        dependencies.add(grantId);
      }
    }
    return [...dependencies];
  }

  #verifyRequestSources(assemblies: (RequestAssembly & { state?: RequestAssemblyState })[], activity?: Activity, currentAssemblyId?: string | null): void {
    for (const assembly of assemblies) {
      let projects: string[] | undefined;
      for (const source of assembly.sources) {
        let refs = [source], scope: MemoryScope | undefined;
        // Only settled history can use a published compartment's original raw range.
        // Undefined keeps strict artifact checks; null denotes a sealed predecessor.
        if (currentAssemblyId !== undefined && assembly.assemblyId !== currentAssemblyId && assembly.state === 'finished') {
          const jobId = this.#historianBodyOwner(source);
          const row = jobId && this.#db.prepare('SELECT * FROM compartments WHERE job_id=?').get(jobId);
          if (row) {
            const published = JSON.parse(String(row.source_json)) as SourceAck, attemptId = String(row.attempt_id);
            if (sameSourceAck(source, published)) {
              check(row.hash === sha256(JSON.stringify({ source: published, attemptId })), 'compartment-integrity');
              const job = this.#captureJob(String(row.job_id));
              check(job.consumer === 'historian' && sameBinding(source.binding, job.source.binding), 'historian-owner-mismatch');
              refs = job.range; scope = job.scope;
            }
          }
        }
        for (const ref of refs) {
          this.#validateSource(ref, undefined, scope);
          if (activity) {
            if (assembly.context && !projects) projects = assembly.context.discoveryGrantId
              ? this.#discoveryProjects(activity, assembly.context.discoveryGrantId).projects : localProjects(this.#binding);
            this.#assertRawSourceAccess(activity, ref, projects);
          }
        }
      }
    }
  }

  reconcileRequestAttempt(activity: Activity, attemptId: string): RequestStatus {
    return this.withActivity(activity, () => {
      this.#assertStreamNotRecovered(activity.streamId);
      uuid(attemptId);
      const row = this.#db.prepare('SELECT run_id FROM request_attempts WHERE attempt_id=?').get(attemptId);
      check(row, 'unknown-attempt');
      const status = this.requestStatus(activity, String(row.run_id));
      const attempt = status.attempts.find(attempt => attempt.attemptId === attemptId);
      check(attempt?.outcome === 'unknown-sent', 'attempt-not-unknown');
      check(this.#queryRequest, 'reconciliation-reader-unavailable');
      const owner = this.#db.prepare(`SELECT a.pid FROM execution_events e JOIN owner_activities a ON a.id=e.activity_id
        WHERE e.attempt_id=? AND e.kind='attempt-bound'`).get(attemptId);
      // Establish absence before reading the receiver, so a final send between
      // an empty observation and process exit cannot be mistaken for absence.
      const senderAbsent = Boolean(owner?.pid && processAbsent(Number(owner.pid)));
      const legacyCounting = legacyCountingAttempt(attempt, status);
      const evidence = this.#queryRequest(attempt, legacyCounting);
      check(evidence.attemptId === attemptId && evidence.runId === attempt.runId
        && evidence.payloadHash === attempt.payloadHash && evidence.byteLength === attempt.byteLength
        && /^[0-9a-f]{64}$/.test(evidence.receiptHash)
        && ['received', 'not-received'].includes(evidence.outcome), 'invalid-reconciliation-evidence');
      if (evidence.outcome === 'not-received') {
        check(attempt.adapterVersion !== API_VERSION || legacyCounting, 'reconciliation-reader-unavailable');
        check(senderAbsent, 'attempt-owner-still-live');
      }
      this.#verifyRequestSources(status.assemblies, undefined, attempt.assemblyId);
      check(!status.events.some(event => event.attemptId === attemptId && event.kind === 'model/request-attempt-reconciled@v1'), 'attempt-already-reconciled');
      this.#requestEvent(status.run.runId, 'model/request-attempt-reconciled@v1', attemptId, JSON.stringify({
        schema: 'model/request-attempt-reconciled@v1', runId: status.run.runId, attemptId,
        evidence, reconciledAt: new Date().toISOString(),
      }), activity.id);
      return this.requestStatus(activity, status.run.runId);
    });
  }

  markRequestRecoveryGap(activity: Activity, runId: string): void {
    this.withActivity(activity, () => {
      const status = this.requestStatus(activity, runId);
      if (status.events.some(event => event.kind === 'run-recovery-gap')) return;
      if (status.run.state === 'authorized') this.revokeRequestRun(activity, runId);
      this.#requestEvent(runId, 'run-recovery-gap', null, JSON.stringify({
        schema: 'run-recovery-gap@1', runId, observedAt: new Date().toISOString(),
      }), activity.id);
    });
  }

  sessionAgentRuns(activity: Activity): RequestStatus[] {
    return this.withActivity(activity, () => this.#db.prepare(`SELECT r.run_id FROM request_runs r JOIN execution_streams s ON s.stream_id=r.stream_id
      WHERE s.owner_kind='session' AND s.owner_id=? AND s.principal_id=? AND r.redacted=0
        AND EXISTS(SELECT 1 FROM request_events e WHERE e.run_id=r.run_id AND e.kind='agent/event@v1') ORDER BY r.rowid`)
      .all(this.#binding.sessionId, this.#binding.ownerId)
      .map(row => this.requestStatus(activity, String(row.run_id))));
  }

  assertConversationRun(activity: Activity, runId: string): void {
    this.withActivity(activity, () => {
      const ledger = this.requestStatus(activity, runId), state = this.#readAgentLedger(ledger);
      const current = this.readIntent(activity);
      const previous = ledger.assemblies[0]?.intent;
      check(state.terminal === 'completed' && !state.discoveryGrantId && previous
        && this.#db.prepare('SELECT intent_id FROM intent_events WHERE event_id=?').get(previous.eventId)?.intent_id === current?.intentId, 'conversation-unavailable');
      for (const assembly of ledger.assemblies) for (const memory of assembly.usedMemories) this.#assemblyMemory(activity, memory, true);
      for (const ref of [...state.inputs.map(input => input.source), ...state.responses.map(response => response.source),
        ...state.tools.flatMap(tool => tool.result ? [tool.result.source] : [])]) this.assertSourceAccess(activity, ref);
    });
  }

  requestStatus(activity: Activity, runId: string, recoveredWorker?: ExecutionOwner): RequestStatus {
    return this.withActivity(activity, () => {
      let streamId = activity.streamId;
      if (recoveredWorker) {
        const { kind, id, authorizationId } = recoveredWorker;
        check(kind !== 'session' && ownerRecoveryReceipt(this.#db, kind, id), 'request-scope-mismatch');
        const historical = this.#db.prepare(`SELECT stream_id FROM execution_streams WHERE store_id=? AND owner_kind=?
          AND owner_id=? AND project_id IS ? AND authorization_id=? AND redacted=0`)
          .get(this.#storeId, kind, id, this.#binding.projectId, authorizationId);
        check(historical, 'request-scope-mismatch');
        streamId = String(historical.stream_id);
      }
      const ledger = this.#readRequestLedger(this.#requestRun({ streamId }, runId));
      if (!ledger.recovery) return ledger;
      for (const row of ledger.events) {
        if (row.kind !== 'agent/event@v1') continue;
        const payload = JSON.parse(row.payload) as { runId: string; event: AgentEvent };
        const event = payload.event;
        if (event.kind !== 'tool-result' && event.kind !== 'file-reconciled') continue;
        const receipt = event.kind === 'tool-result' ? event.result.file : event.receipt;
        if (receipt?.text === undefined) continue;
        const source = event.kind === 'tool-result' ? event.result.source : event.source;
        const body = JSON.stringify(receipt);
        const archived = event.kind === 'tool-result'
          ? JSON.stringify({ callId: event.result.callId, outcome: event.result.outcome, modelResult: body }) : body;
        if (this.#recoveredStatusBodyReadable(source, archived)) continue;
        delete receipt.text;
        row.storedHash = row.hash;
        row.payload = JSON.stringify(payload);
        row.hash = sha256(row.payload);
      }
      return ledger;
    });
  }

  #recoveredStatusBodyReadable(source: SourceAck, archived: string): boolean {
    if (!this.#sessionReadScope(source) || !recoveryAllowsRead(this.#db, source)
      || !this.#readSource || source.contentHash !== sha256(archived)) return false;
    try {
      const original = this.#archiveRef(source);
      return original.role === 'tool' && original.text === archived;
    } catch (error) {
      if (error instanceof Error && (error.message === 'source-evidence-gap' || error.message === 'file-identity-changed'
        || error.message === 'archive-append-pending' || error.message.startsWith('archive-integrity')
        || (error as NodeJS.ErrnoException).code === 'ENOENT')) return false;
      throw error;
    }
  }

  #readProjectRequestLedger(runId: string, binding: Binding = this.#binding): RequestStatus {
    const row = this.#db.prepare(`SELECT r.stream_id FROM request_runs r
      JOIN execution_streams s ON s.stream_id=r.stream_id
      WHERE r.run_id=? AND s.principal_id=? AND s.project_id IS ?`)
      .get(runId, binding.ownerId, binding.projectId);
    check(row, 'request-scope-mismatch');
    return this.#readRequestLedger(this.#requestRun({ streamId: String(row.stream_id) }, runId));
  }

  #readRequestLedger(run: RequestRun): RequestStatus {
    const runId = run.runId;
    const events = this.#db.prepare('SELECT * FROM request_events WHERE run_id=? ORDER BY seq').all(runId);
    const assemblies = this.#db.prepare('SELECT * FROM request_assemblies WHERE run_id=? ORDER BY rowid').all(runId);
    const attempts = this.#db.prepare('SELECT * FROM request_attempts WHERE run_id=? ORDER BY rowid').all(runId);
    check(events.length > 0 && events[0]!.kind === 'run-authorized', 'ledger-evidence-gap');
    const authorization = JSON.parse(String(events[0]!.payload));
    for (const key of ['runId', 'streamId', 'ownerKind', 'ownerId', 'authorizationId', 'activityId', 'epoch',
      'budget', 'intent', 'relatedRunId', 'authorizedAt'] as const) {
      check(JSON.stringify(authorization[key]) === JSON.stringify(run[key]), 'ledger-evidence-gap');
    }
    const stream = this.#readStream(run.streamId);
    const owner = this.#db.prepare('SELECT stream_id,epoch FROM owner_activities WHERE id=?').get(run.activityId);
    check(stream.ownerKind === run.ownerKind && stream.ownerId === run.ownerId && stream.authorization.id === run.authorizationId
      && owner?.stream_id === run.streamId && owner.epoch === run.epoch && events[0]!.activity_id === run.activityId, 'ledger-evidence-gap');
    const steps = new Map<string, CaptureStep>();
    for (const [index, row] of events.entries()) {
      check(row.seq === index + 1 && sha256(String(row.payload)) === row.hash, 'ledger-evidence-gap');
      const payload = JSON.parse(String(row.payload)) as Record<string, unknown>;
      check(payload.runId === runId, 'ledger-evidence-gap');
      checkRequestFacts(row, payload);
      if (row.agent_kind === 'source-access') {
        const event = payload.event as Extract<AgentEvent, { kind: 'source-access' }>;
        check(JSON.stringify(this.#sourceGrants(String(row.event_id))) === JSON.stringify(event.sourceGrantIds ?? []), 'ledger-evidence-gap');
      }
      if (row.reconciliation !== null) {
        const evidence = payload.evidence as RequestReconciliation;
        const attempt = attempts.find(item => item.attempt_id === row.attempt_id);
        check(attempt && evidence.runId === runId && evidence.attemptId === row.attempt_id
          && evidence.payloadHash === attempt.payload_hash && evidence.byteLength === attempt.byte_length, 'ledger-evidence-gap');
      }
      if (row.kind === 'capture/step@v1' || row.agent_kind === 'response') {
        const attempt = attempts.find(item => item.attempt_id === row.attempt_id);
        check(attempt?.outcome === 'received', 'ledger-evidence-gap');
        if (row.agent_kind === 'response') {
          check(run.ownerKind === 'session' && row.source_owner === run.ownerId, 'ledger-evidence-gap');
        } else {
          const assembly = assemblies.find(item => item.assembly_id === attempt.assembly_id);
          check(run.ownerKind === 'job' && payload.jobId === run.ownerId && payload.inputHash === attempt.payload_hash
            && assembly && assembly.route === payload.route && assembly.claim_head_event_id === row.step_claim_head_id
            && assembly.capture_phase === row.step_phase && assembly.fallback_ordinal === row.step_fallback_ordinal, 'ledger-evidence-gap');
          if (row.step_kind === 'tool') {
            const response = [...steps.values()].find(s => s.kind === 'response' && s.attemptId === row.attempt_id);
            check(response && sameBinding(response.source.binding, (payload.source as SourceAck).binding), 'ledger-evidence-gap');
          }
          steps.set(String(row.event_id), {
            phase: row.step_phase as CaptureStep['phase'], kind: row.step_kind as CaptureStep['kind'],
            outcome: row.step_outcome as CaptureStep['outcome'], claimHeadEventId: row.step_claim_head_id as string | null,
            attemptId: String(row.attempt_id), callId: row.step_call_id as string | null, source: payload.source as SourceAck,
            route: String(assembly.route), fallbackOrdinal: Number(row.step_fallback_ordinal),
          });
        }
      } else if (row.kind === 'context/assembly@v1') {
        check(row.attempt_id === null && assemblies.some(assembly => assembly.assembly_id === row.assembly_id), 'ledger-evidence-gap');
      } else if (row.kind === 'model/request-attempt-started@v1' || row.kind === 'model/request-attempt-finished@v1' || row.kind === 'model/request-attempt-reconciled@v1') {
        check(row.attempt_id === payload.attemptId && attempts.some(attempt => attempt.attempt_id === row.attempt_id), 'ledger-evidence-gap');
      } else check(row.attempt_id === null, 'ledger-evidence-gap');
    }
    const startedList = events.filter(row => row.kind === 'model/request-attempt-started@v1');
    const finishedList = events.filter(row => row.kind === 'model/request-attempt-finished@v1');
    const reconciledList = events.filter(row => row.kind === 'model/request-attempt-reconciled@v1');
    const assemblyList = events.filter(row => row.kind === 'context/assembly@v1');
    const startedEvents = new Set(startedList.map(row => String(row.attempt_id)));
    const finishedEvents = new Set(finishedList.map(row => String(row.attempt_id)));
    const reconciledEvents = new Set(reconciledList.map(row => String(row.attempt_id)));
    const assemblyEvents = new Set(assemblyList.map(row => String(row.assembly_id)));
    check(startedList.length === startedEvents.size && finishedList.length === finishedEvents.size
      && reconciledList.length === reconciledEvents.size && assemblyList.length === assemblyEvents.size
      && assemblyEvents.size === assemblies.length
      && assemblies.every(assembly => assemblyEvents.has(String(assembly.assembly_id))), 'ledger-evidence-gap');
    check((run.state === 'authorized') === !events.some(row => row.kind === 'run-revoked' || row.kind === 'run-sealed'), 'ledger-evidence-gap');
    check(run.state !== 'revoked' || events.some(row => row.kind === 'run-revoked'), 'ledger-evidence-gap');
    check(run.state !== 'sealed' || events.some(row => row.kind === 'run-sealed'), 'ledger-evidence-gap');
    const isCapture = this.#isCaptureRun(run);
    const decoded: RequestStatus['assemblies'][number][] = [];
    for (const assembly of assemblies) {
      const decodedAssembly = this.#requestAssembly(assembly);
      decoded.push({ ...decodedAssembly, state: String(assembly.state) as RequestAssemblyState });
      check(assemblyIdentityHash(decodedAssembly) === assembly.identity_hash, 'ledger-evidence-gap');
      const capture = isCapture ? captureRouteFacts(decodedAssembly.route) : null;
      check(assembly.capture_phase === (capture?.phase ?? null) && assembly.fallback_ordinal === (capture?.ordinal ?? null), 'ledger-evidence-gap');
      const receipt = assemblyList.find(event => event.assembly_id === assembly.assembly_id);
      check(receipt, 'ledger-evidence-gap');
      const assemblyPayload = JSON.parse(String(receipt.payload));
      for (const key of ['runId', 'epoch', 'route', 'model', 'policyHash', 'estimator', 'payloadHash', 'byteLength',
        'estimatedTokens', 'budget', 'zones', 'selection', 'intent', 'degradation', 'claimHeadEventId', 'context'] as const) {
        check(JSON.stringify(assemblyPayload[key]) === JSON.stringify(decodedAssembly[key]), 'ledger-evidence-gap');
      }
      check(JSON.stringify(assemblyPayload.sources) === JSON.stringify(decodedAssembly.sources.map(source => ({ eventId: source.eventId, hash: source.hash })))
        && JSON.stringify(assemblyPayload.usedMemories) === JSON.stringify(decodedAssembly.usedMemories), 'ledger-evidence-gap');
      const assemblyAttempts = attempts.filter(attempt => attempt.assembly_id === assembly.assembly_id);
      for (const [index, attempt] of assemblyAttempts.entries()) {
        check(attempt.ordinal === index + 1 && attempt.payload_hash === assembly.payload_hash
          && attempt.byte_length === assembly.byte_length, 'ledger-evidence-gap');
        check(startedEvents.has(String(attempt.attempt_id)), 'ledger-evidence-gap');
        const started = events.find(event => event.kind === 'model/request-attempt-started@v1' && event.attempt_id === attempt.attempt_id)!;
        const startedPayload = JSON.parse(String(started.payload));
        const decodedAttempt = this.#requestAttempt(attempt, run);
        check(decodedAttempt.adapterVersion !== 'local-counting@1' || isCountingAssembly(decodedAssembly), 'ledger-evidence-gap');
        for (const key of ['attemptId', 'runId', 'assemblyId', 'ordinal', 'payloadHash', 'byteLength',
          'encoding', 'hashAlgorithm', 'adapterVersion', 'startedAt'] as const) {
          check(JSON.stringify(startedPayload[key]) === JSON.stringify(decodedAttempt[key]), 'ledger-evidence-gap');
        }
        check(startedPayload.route === assembly.route && startedPayload.model === assembly.model, 'ledger-evidence-gap');
        const ownership = this.#db.prepare("SELECT * FROM execution_events WHERE attempt_id=? AND kind='attempt-bound'").get(attempt.attempt_id!);
        check(ownership?.stream_id === run.streamId && ownership.run_id === runId && ownership.activity_id === started.activity_id,
          'ledger-evidence-gap');
        const finished = events.find(event => event.kind === 'model/request-attempt-finished@v1' && event.attempt_id === attempt.attempt_id);
        if (finished) {
          const payload = JSON.parse(String(finished.payload));
          check(payload.assemblyId === attempt.assembly_id && payload.ordinal === attempt.ordinal
            && payload.outcome === attempt.outcome && payload.finishedAt === attempt.finished_at
            && finished.activity_id === ownership.activity_id, 'ledger-evidence-gap');
        }
        check((attempt.outcome === 'unknown-sent') === !finishedEvents.has(String(attempt.attempt_id)), 'ledger-evidence-gap');
      }
      check(assembly.state === deriveAssemblyState(assemblyAttempts
        .map(attempt => ({ outcome: String(attempt.outcome) as RequestAttempt['outcome'] }))), 'ledger-evidence-gap');
    }
    for (const attempt of attempts) check(assemblies.some(assembly => assembly.assembly_id === attempt.assembly_id), 'ledger-evidence-gap');
    return {
      run,
      events: events.map(row => ({ eventId: String(row.event_id), runId, seq: Number(row.seq),
        kind: String(row.kind) as RequestEventKind, attemptId: row.attempt_id ? String(row.attempt_id) : null,
        activityId: String(row.activity_id), createdAt: String(row.created_at),
        payload: String(row.payload), hash: String(row.hash),
        ...(row.input_tokens != null ? { inputTokens: Number(row.input_tokens) } : {}),
        ...(row.output_tokens != null ? { outputTokens: Number(row.output_tokens) } : {}),
        ...(row.finish_reason != null ? { finishReason: String(row.finish_reason) } : {}),
        ...(row.kind === 'capture/step@v1' ? { step: steps.get(String(row.event_id))! } : {}) })),
      assemblies: decoded,
      attempts: attempts.map(row => this.#requestAttempt(row, run)),
      revoked: run.state === 'revoked', sealed: run.state === 'sealed',
      ...this.#requestRecoveryStatus(run.ownerKind, run.ownerId),
    };
  }
  inspectAssembly(activity: Activity, assemblyId: string, recordId?: string): {
    assemblyId: string; state: RequestAssemblyState; sources: { ref: SourceAck; ordinal: number; reason: string }[];
    memories: { snapshot: MemoryRecord; ordinal: number; reason: AssemblyMemoryUse['reason'] }[];
  } {
    return this.withActivity(activity, () => {
      uuid(assemblyId);
      const row = this.#db.prepare('SELECT run_id FROM request_assemblies WHERE assembly_id=?').get(assemblyId);
      check(row, 'unknown-assembly');
      const status = this.requestStatus(activity, String(row.run_id));
      const assembly = status.assemblies.find(item => item.assemblyId === assemblyId)!;
      if (recordId !== undefined) {
        uuid(recordId);
        check(assembly.usedMemories.some(use => use.recordId === recordId), 'assembly-source-not-used');
      }
      this.#verifyRequestSources([assembly], activity);
      const projects = assembly.context?.discoveryGrantId ? this.#discoveryProjects(activity, assembly.context.discoveryGrantId).projects : undefined;
      return { assemblyId, state: assembly.state,
        sources: assembly.sources.map((ref, ordinal) => ({ ref, ordinal, reason: assembly.selection[ordinal]!.reason })),
        memories: assembly.usedMemories.map((use, ordinal) => ({ snapshot: this.#assemblyMemory(activity, use, false, projects), ordinal, reason: use.reason })) };
    });
  }

  assertToolAdmission(activity: Activity, runId: string): void {
    this.withActivity(activity, () => {
      const ledger = this.requestStatus(activity, runId);
      check(ledger.run.activityId === activity.id && ledger.run.state === 'authorized', 'run-not-admissible');
      this.#requestRecoveryGate(activity, ledger.run.relatedRunId, runId);
      const assembly = ledger.assemblies.at(-1);
      this.#verifyRequestSources(ledger.assemblies, activity, assembly?.assemblyId);
      if (assembly) this.#assertAgentContext(activity, ledger, assembly, assembly.assemblyId);
      const intent = this.readIntent(activity);
      check(assembly && intent?.status === 'active' && intent.eventId === assembly.intent?.eventId && intent.hash === assembly.intent.hash, 'intent-stale');
      check(Date.now() - Date.parse(ledger.run.authorizedAt) < ledger.run.budget.wallClockMs, 'run-deadline');
    });
  }
  reserveFileDelivery(activity: Activity, runId: string, callId: string, eventId: string, bytes: string, receipt: FileReceipt): void {
    this.withActivity(activity, () => {
      const status = this.requestStatus(activity, runId);
      check(status.run.activityId === activity.id, 'agent-owner-mismatch');
      const events = status.events.filter(e => e.kind === 'agent/event@v1').map(e => ({ id: e.eventId, event: JSON.parse(e.payload).event as AgentEvent }));
      const declaration = events.find(e => e.event.kind === 'file-prepared' && e.event.admission.callId === callId);
      if (declaration?.event.kind !== 'file-prepared' || declaration.event.admission.operation !== 'file.read') return;
      check(events.some(e => e.event.kind === 'tool-started' && e.event.callId === callId), 'file-not-started');
      const reconciled = eventId === sourceEventId('file-reconciliation', runId, callId);
      check(reconciled || eventId === sourceEventId('tool-result', runId, callId), 'file-receipt-mismatch');
      const envelope = JSON.parse(bytes);
      check(reconciled ? bytes === JSON.stringify(receipt) : envelope.callId === callId && envelope.outcome === 'success'
        && envelope.modelResult === JSON.stringify(receipt), 'file-receipt-mismatch');
      const identity = declaration.event.admission.target.identity;
      check(identity && identity.dev === receipt.identity.dev && identity.ino === receipt.identity.ino, 'file-receipt-mismatch');
      // Neither this ledger nor the receipt identifies intervening external writes.
    });
  }

  appendAgentEvent(activity: Activity, runId: string, event: AgentEvent): AgentStatus {
    return this.withActivity(activity, () => {
      const ledger = this.requestStatus(activity, runId);
      check(ledger.run.activityId === activity.id, 'agent-owner-mismatch');
      check(!this.#guidanceOnly(runId), 'guidance-only-authorization');
      if (event.kind === 'tool-started' || event.kind === 'file-prepared' || event.kind === 'file-approved') this.assertToolAdmission(activity, runId);
      const agentEvents = ledger.events.filter(item => item.kind === 'agent/event@v1');
      const events = agentEvents.map(item => JSON.parse(item.payload).event as AgentEvent);
      if (event.kind === 'response') {
        const raw = this.#archiveRef(event.source);
        check(raw.role === 'assistant' && event.source.eventId === event.attemptId
          && event.source.binding.sessionId === ledger.run.ownerId, 'invalid-model-response');
        const reply = JSON.parse(raw.text);
        check(typeof reply.text === 'string' && ['end','tools','length','error'].includes(reply.stop) && Array.isArray(reply.calls)
          && reply.calls.length === event.calls.length && (event.calls.length > 0) === (reply.stop === 'tools'), 'invalid-model-response');
        event = { ...event, stop: reply.stop };
      }
      const result = replayAgent([...events, event], ledger.attempts);
      if (event.kind === 'terminal' && event.terminal === 'completed') this.#checkCompletedReply(ledger, result);
      if ('source' in event) this.#validateSource(event.source);
      if (event.kind === 'opened' && event.discoveryGrantId) uuid(event.discoveryGrantId);
      if (event.kind === 'cache-epoch-opened') {
        const policy = this.#activePolicy();
        check(event.policyVersion === policy?.version && event.policyContentHash === policy?.contentHash, 'policy-stale');
      }
      if (event.kind === 'source-access') {
        uuid(event.sourceEventId);
        if (event.discoveryGrantId !== null) uuid(event.discoveryGrantId);
        if (event.sourceGrantIds) {
          check(Array.isArray(event.sourceGrantIds) && new Set(event.sourceGrantIds).size === event.sourceGrantIds.length, 'source-access-mismatch');
          for (const grantId of event.sourceGrantIds) uuid(grantId);
        }
        check(sameBinding(event.binding, this.#binding), 'source-scope-mismatch');
      }
      if (event.kind === 'opened' && event.files) this.#validateSource(event.files.source);
      if (event.kind === 'window-opened') {
        uuid(event.windowId);
        if (event.previousWindowId) uuid(event.previousWindowId);
        for (const source of event.recovery) this.#validateSource(source);
        check((event.compartments?.length ?? 0) <= 32
          && new Set(event.compartments?.map(item => item.jobId)).size === (event.compartments?.length ?? 0), 'invalid-compartment-selection');
        for (const selected of event.compartments ?? []) {
          const compartment = this.readCompartment(activity, selected.jobId);
          check(compartment.runId === runId && compartment.endResponse <= event.firstResponse
            && sameSourceAck(compartment.source, selected.source), 'compartment-boundary-invalid');
        }
      }
      if (event.kind === 'file-prepared') this.#validateSource(event.admission.source);
      if (event.kind === 'tool-result') this.#validateSource(event.result.source);
      if (event.kind === 'tool-result' && event.result.retrieval) this.#validateMemoryRetrieval(result, event.result);
      const recorded = this.#requestEvent(runId, 'agent/event@v1', event.kind === 'response' ? event.attemptId : null, JSON.stringify({ runId, event }), activity.id);
      const receipt = event.kind === 'tool-result' ? event.result.file : event.kind === 'file-reconciled' ? event.receipt : null;
      if (receipt && (event.kind === 'tool-result' || event.kind === 'file-reconciled')) {
        const callId = event.kind === 'tool-result' ? event.result.callId : event.callId;
        const file = result.files.find(f => f.admission.callId === callId);
        if (file?.admission.ruleHash && file.approved) {
          const { root, target, ruleHash } = file.admission;
          const publicationId = sourceEventId('rule-publication', runId, callId);
          const prepared = agentEvents[events.findIndex(e => e.kind === 'file-prepared' && e.admission.callId === callId)];
          check(prepared, 'file-cleanup-evidence-gap');
          this.#recordRulePublication({ runId: null, callId: publicationId,
            publicationReceipt: { preparedEventId: prepared.eventId, completedEventId: recorded.eventId },
            ownerId: this.#binding.ownerId, projectId: requireProject(this.#binding), root, parent: target.parent,
            path: target.path, identity: receipt.identity, ruleHash: sha256(publicationId + ':' + ruleHash), memoryRefs: file.admission.ruleMemoryIds ?? [],
            responsibility: 'host-project-resource', started: true, state: 'recorded' });
        } else if (file?.admission.operation === 'file.write') {
          const opened = events[0], tool = result.tools.find(t => t.callId === callId);
          const response = result.responses.find(r => r.attemptId === tool?.attemptId);
          check(file.approved && opened?.kind === 'opened' && opened.files && response, 'file-cleanup-evidence-gap');
          const { source, target, root } = file.admission;
          const presentation = JSON.parse(this.#archiveRef(source).text);
          check(presentation.kind === 'file-presentation' && presentation.token === file.admission.presentationId
            && presentation.callId === callId && presentation.path === target.path && typeof presentation.content === 'string'
            && Buffer.byteLength(presentation.content) === receipt.byteLength, 'file-cleanup-evidence-gap');
          const started = agentEvents[events.findIndex(e => e.kind === 'tool-started' && e.callId === callId)];
          check(started, 'file-cleanup-evidence-gap');
          const registration: ControlledFile = { runId, callId, ownerId: this.#binding.ownerId, projectId: requireProject(this.#binding),
            root, parent: target.parent, path: target.path, identity: receipt.identity, source, responsibility: file.admission.cleanup,
            started: true, state: 'recorded', writeProof: { grantLocator: opened.files.source.locator, responseLocator: response.source.locator,
              bytes: receipt.byteLength, hash: sha256(presentation.content), startedEventId: started.eventId, completedEventId: recorded.eventId } };
          const bytes = JSON.stringify(registration);
          this.#db.prepare('INSERT INTO file_versions VALUES (?,?,?,?)').run(runId, callId, bytes, sha256(bytes));
          this.#db.prepare('INSERT INTO controlled_file_writes VALUES (?,?)').run(runId, callId);
        }
      }
      if (event.kind === 'terminal') this.#recordTaskMemoryOutcome(activity, runId, event.terminal);
      return result;
    });
  }

  agentStatus(activity: Activity, runId: string): AgentStatus {
    return this.withActivity(activity, () => this.#readAgentLedger(this.requestStatus(activity, runId), false));
  }

  #readAgentLedger(ledger: RequestStatus, requireArchive = true): AgentStatus {
    const state = replayAgent(ledger.events.filter(item => item.kind === 'agent/event@v1')
      .map(item => JSON.parse(item.payload).event as AgentEvent), ledger.attempts);
    this.#checkCompletedReply(ledger, state, requireArchive);
    return state;
  }

  #checkCompletedReply(ledger: RequestStatus, state: AgentStatus, requireArchive = true): void {
    const final = state.responses.at(-1);
    if (state.terminal === 'completed' && final) {
      const finished = ledger.events.find(event => event.kind === 'model/request-attempt-finished@v1' && event.attemptId === final.attemptId);
      const attempt = ledger.attempts.find(item => item.attemptId === final.attemptId);
      check(finished && attempt
        && (finished.finishReason === 'end' || finished.finishReason === undefined
          && (attempt.adapterVersion === 'local-counting@1' || legacyCountingAttempt(attempt, ledger))), 'ledger-evidence-gap');
      if (!requireArchive && ledger.recovery && (!this.#readSource || !recoveryAllowsRead(this.#db, final.source))) return;
      const source = this.#archiveRef(final.source);
      const reply = JSON.parse(source.text);
      check(source.role === 'assistant' && typeof reply.text === 'string'
        && reply.stop === 'end' && Array.isArray(reply.calls) && !reply.calls.length, 'ledger-evidence-gap');
    }
  }

  bindAttempt(activity: Activity, runId: string): AttemptOwnership {
    return this.withActivity(activity, () => {
      uuid(runId);
      this.#assertStreamNotRecovered(activity.streamId);
      const stream = this.#readStream(activity.streamId);
      const attemptId = randomUUID();
      const seq = Number(this.#db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM execution_events WHERE stream_id=?').get(stream.streamId)!.seq);
      this.#db.prepare('INSERT INTO execution_events VALUES (?,?,?,?,?,?,?,?)')
        .run(randomUUID(), stream.streamId, seq, 'attempt-bound', attemptId, runId, activity.id, new Date().toISOString());
      return { attemptId, runId, streamId: stream.streamId, ownerKind: stream.ownerKind, ownerId: stream.ownerId };
    });
  }

  readAttempt(activity: Activity, attemptId: string): AttemptOwnership | null {
    return this.withActivity(activity, () => {
      uuid(attemptId);
      const row = this.#db.prepare(`SELECT e.* FROM execution_events e JOIN execution_streams s ON s.stream_id=e.stream_id
        WHERE e.attempt_id=? AND s.store_id=?`).get(attemptId, this.#storeId);
      if (!row) return null;
      const stream = this.readStream(activity, String(row.stream_id));
      return { attemptId, runId: String(row.run_id), streamId: stream.streamId, ownerKind: stream.ownerKind, ownerId: stream.ownerId };
    });
  }

  withActivity<T>(activity: Activity, action: () => T): T {
    return this.#transaction(() => {
      const fence = this.fence();
      const row = this.#db.prepare('SELECT * FROM owner_activities WHERE id=?').get(activity.id);
      check(fence.health === 'healthy', 'store-integrity-failed');
      check(fence.state === 'open' && fence.epoch === activity.epoch && row
        && row.incarnation === processIdentity.incarnation && row.pid === process.pid && row.store_id === this.#storeId
        && row.root_path === this.#resources.root.path && row.root_dev === this.#resources.root.identity.dev
        && row.root_ino === this.#resources.root.identity.ino
        && JSON.stringify(activity.root) === JSON.stringify(this.#resources.root)
        && row.epoch === activity.epoch && row.stream_id === activity.streamId
        && activity.pid === processIdentity.pid && activity.incarnation === processIdentity.incarnation
        && activity.startedAt === processIdentity.startedAt, 'admission-closed');
      const stream = this.#readStream(activity.streamId);
      // Ordinary maintenance workers obey this same open-fence/epoch gate.
      // Exclusive coordinators remain fenced; owner kind never bypasses it.
      check(stream.projectId === this.#binding.projectId
        && (stream.ownerKind !== 'session' || stream.ownerId === this.#binding.sessionId), 'stream-owner-evidence-gap');
      check(this.currentBinding(this.#binding.sessionId).projectId === this.#binding.projectId, 'session-binding-changed');
      return action();
    });
  }

  readIntent(activity: Activity): Intent | null {
    return this.withActivity(activity, () => {
      const row = this.#db.prepare(`SELECT e.* FROM intent_heads h JOIN intent_events e ON h.event_id=e.event_id
        WHERE h.session_id=? AND h.branch_id=?`).get(this.#binding.sessionId, this.#binding.branchId);
      if (!row) {
        const event = this.#db.prepare('SELECT 1 FROM intent_events WHERE session_id=? AND branch_id=? LIMIT 1').get(this.#binding.sessionId, this.#binding.branchId);
        check(!event || this.#intentContentPurged(this.#binding), 'intent-evidence-gap');
        return null;
      }
      check(!this.#intentContentPurged(this.#binding) && row.intent_id === this.#currentCaptureTask(this.#binding.sessionId), 'intent-evidence-gap');
      check(!this.#db.prepare('SELECT 1 FROM intent_events WHERE session_id=? AND branch_id=? AND version>?')
        .get(this.#binding.sessionId, this.#binding.branchId, row.version!), 'intent-evidence-gap');
      return this.#readIntentSnapshot(row);
    });
  }

  #readIntentSnapshot(row: Record<string, unknown>, binding: Binding = this.#binding): Intent {
    const snapshot = String(row.snapshot);
    check(sha256(snapshot) === row.hash, 'intent-evidence-gap');
    const intent = JSON.parse(snapshot) as Omit<Intent, 'hash'>;
    check(sha256(String(row.request_json)) === row.transition_hash, 'intent-evidence-gap');
    const request = JSON.parse(String(row.request_json)) as { expected: string | null; input: SourceAck;
      transition: IntentTransition; initialGoal: string | null };
    check(request.expected === row.expected_event_id && JSON.stringify(request.input) === JSON.stringify(intent.input)
      && request.transition.step === intent.step && request.transition.status === intent.status
      && request.initialGoal === (intent.input.eventId === intent.goalInput.eventId ? intent.goal : null), 'intent-evidence-gap');
    check(intent.schema === 'intent@1' && intent.eventId === row.event_id && intent.version === row.version
      && intent.intentId === row.intent_id && intent.status === row.status
      && intent.input.eventId === row.input_event_id && intent.input.hash === row.input_hash
      && intent.input.contentHash === row.input_content_hash
      && intent.input.locator === row.input_locator && intent.input.byteLength === row.input_bytes
      && intent.goalInput.eventId === row.goal_input_event_id && intent.goalInput.hash === row.goal_input_hash
      && intent.goalInput.contentHash === row.goal_input_content_hash
      && intent.goalInput.locator === row.goal_input_locator && intent.goalInput.byteLength === row.goal_input_bytes
      && [intent.input.binding, intent.goalInput.binding, intent.binding].every(ref =>
        sameBinding({ ...ref, projectId: binding.projectId }, binding)
        && (ref.projectId === null || ref.projectId === binding.projectId)), 'intent-evidence-gap');
    const scope: MemoryScope = { kind: 'session', id: binding.sessionId, resolved: false };
    this.#validateSource(intent.input, undefined, scope, localProjects(binding), binding);
    this.#validateSource(intent.goalInput, undefined, scope, localProjects(binding), binding);
    check(!this.#isCaptureOutput(intent.input) && !this.#isCaptureOutput(intent.goalInput), 'source-derived');
    return { ...intent, hash: String(row.hash) };
  }

  #intentContentPurged(binding: Binding): boolean {
    return this.#db.prepare('SELECT content_state FROM intent_tasks WHERE session_id=? AND branch_id=? ORDER BY task_ordinal DESC LIMIT 1')
      .get(binding.sessionId, binding.branchId)?.content_state === 'purged';
  }

  #purgedIntentGap(binding: Binding, before: string | null, after: string): boolean {
    return !!this.#db.prepare(`SELECT 1 FROM intent_tasks erased JOIN intent_tasks next ON next.task_id=?
      WHERE erased.session_id=? AND erased.branch_id=? AND erased.content_state='purged'
        AND erased.task_ordinal>=coalesce((SELECT task_ordinal FROM intent_tasks WHERE task_id=?),0)
        AND erased.task_ordinal<next.task_ordinal LIMIT 1`).get(after, binding.sessionId, binding.branchId, before);
  }

  #replayIntent(binding: Binding): Intent | null {
    const rows = this.#db.prepare('SELECT * FROM intent_events WHERE session_id=? AND branch_id=? ORDER BY version')
      .all(binding.sessionId, binding.branchId);
    let latest: Intent | null = null;
    for (const row of rows) {
      const reset = row.expected_event_id === null && this.#purgedIntentGap(binding, latest?.intentId ?? null, String(row.intent_id));
      check((reset ? Number(row.version) > (latest?.version ?? 0) : row.version === (latest?.version ?? 0) + 1)
        && (reset || row.expected_event_id === (latest?.eventId ?? null)), 'intent-evidence-gap');
      const next = this.#readIntentSnapshot(row, binding);
      const newTask = latest && next.intentId !== latest.intentId;
      check(!latest || (reset || JSON.stringify(next.constraints) === JSON.stringify(latest.constraints))
        && (newTask ? (reset || latest.status === 'completed') && next.status === 'active'
          && JSON.stringify(next.goalInput) === JSON.stringify(next.input)
          && sha256(next.goal) === next.input.contentHash && this.#archiveRef(next.input).role === 'user'
          : next.goal === latest.goal && JSON.stringify(next.goalInput) === JSON.stringify(latest.goalInput)), 'intent-evidence-gap');
      latest = next;
    }
    return this.#intentContentPurged(binding) ? null : latest;
  }

  recoverIntent(activity: Activity): Intent | null {
    return this.withActivity(activity, () => {
      const latest = this.#replayIntent(this.#binding);
      const head = this.#db.prepare('SELECT event_id FROM intent_heads WHERE session_id=? AND branch_id=?')
        .get(this.#binding.sessionId, this.#binding.branchId);
      if (!head && latest) {
        this.#db.prepare('INSERT INTO intent_heads VALUES (?,?,?)')
          .run(this.#binding.sessionId, this.#binding.branchId, latest.eventId);
      } else check((head?.event_id ?? null) === (latest?.eventId ?? null), 'intent-evidence-gap');
      return latest;
    });
  }

  transitionIntent(activity: Activity, expected: string | null, input: SourceAck, transition: IntentTransition, initialGoal?: string): Intent {
    return this.withActivity(activity, () => {
      check(sameBinding(input.binding, this.#binding) && input.status === 'durable', 'source-scope-mismatch');
      this.#validateSource(input);
      check(!this.#isCaptureOutput(input), 'source-derived');
      check(transition && typeof transition === 'object'
        && Object.keys(transition).every(key => key === 'step' || key === 'status'), 'invalid-transition');
      check(['active', 'paused', 'completed', 'needs-input'].includes(transition.status)
        && typeof transition.step === 'string' && transition.step.length > 0 && Buffer.byteLength(transition.step) <= 1024, 'invalid-transition');
      const requestJson = JSON.stringify({ expected, input, transition, initialGoal: initialGoal ?? null });
      const transitionHash = sha256(requestJson);
      const previous = this.#db.prepare('SELECT * FROM intent_events WHERE session_id=? AND branch_id=? AND input_event_id=?')
        .get(this.#binding.sessionId, this.#binding.branchId, input.eventId);
      if (previous) {
        check(previous.transition_hash === transitionHash, 'identity-conflict');
        return { ...JSON.parse(String(previous.snapshot)), hash: previous.hash } as Intent;
      }
      const current = this.readIntent(activity);
      check((current?.eventId ?? null) === expected, 'intent-stale');
      const newTask = Boolean(current && initialGoal !== undefined);
      check(!newTask || current!.status === 'completed' && transition.status === 'active', 'intent-new-task-not-authorized');
      check(current && !newTask || (typeof initialGoal === 'string' && initialGoal.length > 0 && Buffer.byteLength(initialGoal) <= 65536
        && sha256(initialGoal) === input.contentHash && this.#archiveRef(input).role === 'user'), 'intent-needs-input');
      const snapshot: Omit<Intent, 'hash'> = {
        schema: 'intent@1', intentId: newTask ? randomUUID() : current?.intentId ?? randomUUID(), eventId: randomUUID(),
        version: Number(this.#db.prepare('SELECT coalesce(max(version),0)+1 AS version FROM intent_events WHERE session_id=? AND branch_id=?')
          .get(this.#binding.sessionId, this.#binding.branchId)!.version), binding: this.#binding,
        goal: newTask ? initialGoal! : current?.goal ?? initialGoal!, constraints: current?.constraints ?? (this.#db.prepare('SELECT 1 FROM sessions WHERE session_id=? AND project_id IS NULL').get(this.#binding.sessionId)
          ? ['synthetic-only', 'explicitly-configured-transport-only'] : ['synthetic-only', 'local-counting-transport-only']),
        step: transition.step, status: transition.status, input, goalInput: newTask ? input : current?.goalInput ?? input,
      };
      const bytes = JSON.stringify(snapshot);
      const hash = sha256(bytes);
      if (!current || newTask) this.#db.prepare('INSERT INTO intent_tasks(task_id,session_id,branch_id) VALUES (?,?,?)')
        .run(snapshot.intentId, this.#binding.sessionId, this.#binding.branchId);
      this.#db.prepare('INSERT INTO intent_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(snapshot.eventId, snapshot.intentId, snapshot.version, this.#binding.sessionId, this.#binding.branchId,
          input.eventId, expected, snapshot.status, input.hash, input.contentHash, input.locator, input.byteLength,
          snapshot.goalInput.eventId, snapshot.goalInput.hash, snapshot.goalInput.contentHash, snapshot.goalInput.locator, snapshot.goalInput.byteLength,
          transitionHash, bytes, hash, requestJson);
      this.#db.prepare(`INSERT INTO intent_heads VALUES (?, ?, ?) ON CONFLICT(session_id,branch_id) DO UPDATE SET event_id=excluded.event_id`)
        .run(this.#binding.sessionId, this.#binding.branchId, snapshot.eventId);
      if (snapshot.status === 'completed') for (const grant of this.#db.prepare(`SELECT grant_id FROM memory_discovery_grants
        WHERE session_id=? AND intent_id=? AND state='active'`).all(this.#binding.sessionId, snapshot.intentId)) {
        this.revokeMemoryDiscovery(activity, String(grant.grant_id));
      }
      return { ...snapshot, hash };
    });
  }

  captureMemory(activity: Activity, input: SourceAck, content: string, options: MemoryCaptureOptions): MemoryOperation {
    return this.withActivity(activity, () => {
      check(Object.keys(options).every(key => ['type','scope','appliesTo','claimKey','validFrom','validUntil'].includes(key)), 'invalid-memory-options');
      const scope = this.#validateScope(options.scope);
      this.#validateRawSource(input, content, scope);
      const { validFrom, validUntil } = memoryValidity(options);
      const appliesTo = this.#normalizeAppliesTo(options.appliesTo);
      const claimKey = options.claimKey ?? content.trim().normalize('NFC');
      check(typeof claimKey === 'string' && claimKey.length > 0 && Buffer.byteLength(claimKey) <= 65536, 'invalid-claim-key');
      check(['fact', 'preference', 'decision', 'insight', 'episode'].includes(options.type), 'invalid-memory-type');
      const existing = this.#db.prepare(`SELECT r.*,j.payload AS capture_payload,j.payload_hash AS capture_hash FROM capture_jobs j
        JOIN memory_revisions r ON r.record_id=j.record_id AND r.revision=1
        WHERE j.source_owner=? AND j.source_event_id=? AND j.consumer='memory'`).get(input.binding.sessionId, input.eventId);
      if (existing) {
        const job = JSON.parse(String(existing.capture_payload));
        check(sha256(String(existing.capture_payload)) === existing.capture_hash && job.schema === 'capture-job@1'
          && job.recordId === existing.record_id && JSON.stringify(job.source) === JSON.stringify(input), 'capture-evidence-gap');
        const same = existing.content === content && existing.type === options.type && existing.scope_kind === scope.kind
          && existing.scope_id === scope.id && Number(existing.scope_resolved) === (scope.resolved ? 1 : 0)
          && JSON.stringify(this.#readAppliesTo(String(existing.revision_id))) === JSON.stringify(appliesTo)
          && existing.valid_from === validFrom && existing.valid_until === validUntil
          && existing.source_json === JSON.stringify(input);
        check(same, 'identity-conflict');
        const record = this.#readMemoryUnsafe(String(existing.record_id));
        check(record.claimKey === claimKey, 'identity-conflict');
        return { status: 'no_op', record, eventId: null };
      }
      const suppressed = this.#suppressed(claimKey, [input], scope, appliesTo);
      if (suppressed && !laterFactPeriod({ type: options.type, validFrom }, suppressed)) {
        return { status: 'no_op', record: suppressed, eventId: null };
      }
      const recordId = randomUUID();
      const revisionId = randomUUID();
      const eventId = randomUUID();
      const base = { schema: 'memory-record@1' as const, recordId, revisionId, revision: 1, claimKey,
        content, contentHash: sha256(content), type: options.type, lifecycle: 'candidate' as const,
        verification: 'unverified' as const, scope, appliesTo, source: structuredClone(input), validFrom, validUntil,
        conflictSetId: null, verificationRunId: null, headEventId: eventId };
      const record = this.#withMemoryHash(base);
      this.#insertCandidate(record, {},
        this.#requestDigest('capture', null, { input, content, scope, type: options.type, appliesTo, claimKey, validFrom, validUntil }));
      return { status: 'committed', record, eventId };
    });
  }

  /** Preparation-only import. schema_meta.app_id commits this disposable database to one snapshot and mapping policy. */
  queueRebuildCapture(activity: Activity, envelope: RebuildCaptureEnvelope, source: SourceAck, range: SourceAck[] = [source]): CaptureJob {
    return this.withActivity(activity, () => {
      const { snapshotDigest, mappingPolicyDigest, originalSourceIdentity, eventId, rawHash, contentHash, ownerId, projectId, origin, locator, mappingReason } = envelope;
      check([snapshotDigest,mappingPolicyDigest,rawHash,contentHash].every(h => /^[a-f0-9]{64}$/.test(h))
        && this.#appId === `euler-t25-${sha256(JSON.stringify([snapshotDigest,mappingPolicyDigest]))}`, 'shadow-preparation-mismatch');
      check([originalSourceIdentity,origin,locator,mappingReason].every(s => typeof s === 'string' && s.length > 0 && s.length <= 4096), 'shadow-envelope-incomplete');
      const scope = localScope(this.#binding);
      check(scope.kind === 'project' && scope.resolved && scope.id === projectId && ownerId === this.#binding.ownerId
        && sameBinding(source.binding, this.#binding) && source.eventId === eventId && source.contentHash === contentHash, 'shadow-source-binding');
      check(range.length > 0 && range.length <= 64 && sameSourceAck(range[0]!,source)
        && new Set(range.map(ref => ref.eventId)).size === range.length, 'shadow-source-range');
      for (const ref of range) {
        check(sameBinding(ref.binding, this.#binding), 'shadow-source-binding');
        this.#validateRawSource(ref, undefined, scope);
      }
      const rebuild = { snapshotDigest,mappingPolicyDigest,originalSourceIdentity,eventId,rawHash,contentHash,ownerId,projectId,origin,locator,mappingReason };
      const envelopeDigest = sha256(JSON.stringify(rebuild));
      // The existing job row is both the unique source/consumer binding and the durable envelope receipt.
      const rows = this.#db.prepare(`SELECT job_id,payload,payload_hash FROM capture_jobs WHERE consumer='memory' AND
        ((source_owner=? AND source_event_id=?) OR original_source_identity=?)`).all(source.binding.sessionId,eventId,originalSourceIdentity);
      if (rows.length) {
        const row = rows[0]!, payload = JSON.parse(String(row.payload));
        check(rows.length === 1 && row.payload_hash === sha256(String(row.payload)) && payload.envelopeDigest === envelopeDigest
          && sha256(JSON.stringify(payload.rebuild)) === envelopeDigest && sameSourceAck(payload.source,source)
          && payload.range.length === range.length && range.every((ref,i) => sameSourceAck(payload.range[i],ref)), 'shadow-envelope-conflict');
        return this.#captureJob(String(row.job_id));
      }
      const jobId = this.#issueOwner('job');
      this.#insertCaptureJob(jobId, source, null, 'pending', JSON.stringify({ schema:'capture-job@1', lane:'synthetic-fresh-rebuild',
        source, range, scope, ownerId, recordId:null, reason:'proposer-required', rebuild, envelopeDigest }));
      return this.#captureJob(jobId);
    });
  }

  /**
   * Explicit owner fast lane (Ticket 08 §12, I05-I07). One transaction captures an
   * idempotent candidate, records the deterministic verification fact and, only when
   * the Host has a durable Info surface, activates it together with its fixed batch
   * manifest and host-info/search outbox jobs. Any failure rolls the whole call back.
   */
  queueCaptureBoundary(activity: Activity, runId: string, attemptId?: string): CaptureJob | null {
    return this.withActivity(activity, () => {
      const ledger = this.requestStatus(activity, runId);
      const state = this.#readAgentLedger(ledger);
      // Shadow replies are measurements, never additional import material for the preparation.
      if (state.discoveryGrantId || this.#appId.startsWith('euler-t25-')) return null;
      const tools = attemptId ? state.tools.filter(tool => tool.attemptId === attemptId) : state.tools;
      check((attemptId ? tools.length > 0 : state.terminal === 'completed')
        && tools.every(tool => tool.result && tool.result.outcome !== 'unknown'), 'capture-boundary-incomplete');
      const source = attemptId ? tools.at(-1)?.result?.source : state.responses.at(-1)?.source;
      check(source, 'capture-boundary-incomplete');
      const range: SourceAck[] = [];
      for (const event of ledger.events) if (event.kind === 'agent/event@v1') {
        const item = JSON.parse(event.payload).event as AgentEvent;
        const ref = item.kind === 'input' && state.inputs.some(input => input.source.eventId === item.source.eventId
          && input.state === 'bound-to-assembly') ? item.source : item.kind === 'response' ? item.source : item.kind === 'tool-result' ? item.result.source : null;
        if (ref && !range.some(existing => sameSourceAck(existing, ref))) range.push(ref);
      }
      const scope: MemoryScope = localScope(this.#binding);
      for (const ref of range) this.#validateSource(ref, undefined, scope);
      const existing = this.#db.prepare("SELECT job_id FROM capture_jobs WHERE source_owner=? AND source_event_id=? AND consumer='memory'")
        .get(source.binding.sessionId, source.eventId);
      if (existing) return this.#captureJob(String(existing.job_id));
      const jobId = this.#issueOwner('job');
      const payload = JSON.stringify({ schema: 'capture-job@1', source, range, scope, ownerId: this.#binding.ownerId,
        recordId: null, lane: 'normal-capture', boundary: attemptId ? 'react-complete' : 'task-complete', runId, reason: 'proposer-required' });
      const task = this.#sourceCaptureTask(source)?.task;
      const taskInput = task == null ? null : range.find(ref => {
        const stamp = this.#sourceCaptureTask(ref);
        return stamp !== null && stamp.task !== task && state.inputs.some(input => sameSourceAck(input.source, ref))
          && ledger.assemblies.some(assembly => {
            if (!assembly.intent || !assembly.sources.some(input => sameSourceAck(input, ref))) return false;
            const intent = this.#db.prepare('SELECT * FROM intent_events WHERE event_id=? AND session_id=?')
              .get(assembly.intent.eventId, source.binding.sessionId);
            return intent?.intent_id === task && intent.hash === assembly.intent.hash
              && sameSourceAck(this.#readIntentSnapshot(intent, this.#binding).goalInput, ref);
          });
      }) ?? null;
      this.#insertCaptureJob(jobId, source, null, 'pending', payload, 'memory', taskInput);
      return this.#captureJob(jobId);
    });
  }

  queueHistorianBoundary(activity: Activity, runId: string, bounds: HistorianBounds): CaptureJob | null {
    return this.withActivity(activity, () => {
      check(Number.isSafeInteger(bounds.minBytes) && bounds.minBytes > 0 && Number.isSafeInteger(bounds.maxBytes)
        && bounds.maxBytes >= bounds.minBytes && bounds.maxBytes <= 100000, 'invalid-historian-bounds');
      const state = this.agentStatus(activity, runId);
      if (state.discoveryGrantId || state.terminal && state.terminal !== 'completed') return null;
      check(state.tools.every(tool => tool.result && tool.result.outcome !== 'unknown'), 'historian-boundary-incomplete');
      const ledger = this.requestStatus(activity, runId);
      check(ledger.attempts.every(attempt => attempt.outcome === 'received'), 'historian-boundary-incomplete');
      const endResponse = state.terminal === 'completed' ? state.responses.length : state.responses.length - 1;
      if (endResponse <= 0) return null;
      const previous = this.#db.prepare(`SELECT job_id,payload,payload_hash,end_response FROM capture_jobs
        WHERE source_owner=? AND consumer='historian' AND boundary_run_id=? ORDER BY rowid DESC LIMIT 1`)
        .get(this.#binding.sessionId, runId);
      if (previous) {
        const saved = JSON.parse(String(previous.payload));
        check(sha256(String(previous.payload)) === previous.payload_hash && saved.runId === runId
          && saved.endResponse === previous.end_response, 'capture-evidence-gap');
      }
      const firstResponse = previous ? Number(previous.end_response) : 0;
      if (firstResponse === endResponse) return this.#captureJob(String(previous!.job_id));
      check(firstResponse < endResponse, 'historian-boundary-stale');
      const range: SourceAck[] = [];
      const appendResponse = (response: AgentStatus['responses'][number]) => {
        range.push(response.source);
        for (const tool of state.tools.filter(tool => tool.attemptId === response.attemptId)) {
          const file = state.files.find(file => file.admission.callId === tool.callId);
          if (file) {
            range.push(file.admission.source);
            if (file.approvalSource) range.push(file.approvalSource);
          }
          range.push(tool.result!.source);
        }
      };
      for (const response of state.responses.slice(firstResponse, endResponse)) {
        const eventIds = responseInputIds(ledger, response.attemptId);
        if (!range.length && firstResponse > 0 && eventIds.length) appendResponse(state.responses[firstResponse - 1]!);
        for (const eventId of eventIds) {
          const input = state.inputs.find(input => input.source.eventId === eventId);
          check(input?.state === 'bound-to-assembly', 'historian-source-gap');
          if (!range.some(ref => sameSourceAck(ref, input.source))) range.push(input.source);
        }
        appendResponse(response);
      }
      const scope: MemoryScope = localScope(this.#binding);
      let bytes = 0;
      for (const ref of range) {
        check(sameBinding(ref.binding, this.#binding), 'source-scope-mismatch');
        this.#validateSource(ref, undefined, scope);
        check(!this.isCaptureOutput(activity, ref), 'historian-raw-required');
        bytes += Buffer.byteLength(this.#archiveRef(ref).text);
      }
      if (bytes < bounds.minBytes && state.terminal !== 'completed' || bytes > bounds.maxBytes) return null;
      const source = range.at(-1)!, jobId = this.#issueOwner('job');
      const payload = JSON.stringify({ schema: 'capture-job@1', source, range, scope, ownerId: this.#binding.ownerId,
        recordId: null, lane: 'historian', runId, firstResponse, endResponse, rawHash: sha256(JSON.stringify(range)),
        boundary: state.terminal === 'completed' ? 'task-complete' : 'prefix-complete', reason: 'historian-required' });
      this.#insertCaptureJob(jobId, source, null, 'pending', payload, 'historian');
      return this.#captureJob(jobId);
    });
  }

  #historianBody(job: CaptureJob, attemptId: string, binding: Binding = this.#binding): CompartmentBody {
    check(job.consumer === 'historian' && job.source.binding.sessionId === binding.sessionId, 'historian-owner-mismatch');
    const row = this.#db.prepare('SELECT run_id FROM capture_work WHERE job_id=?').get(job.jobId);
    check(row?.run_id, 'capture-run-unavailable');
    const ledger = this.#readProjectRequestLedger(String(row.run_id), binding);
    check(ledger.run.ownerKind === 'job' && ledger.run.ownerId === job.jobId, 'historian-owner-mismatch');
    const attempt = ledger.attempts.find(item => item.attemptId === attemptId);
    check(attempt?.outcome === 'received', 'response-not-received');
    const step = ledger.events.find(({ step }) => step?.attemptId === attemptId && step.phase === 'historian' && step.outcome === 'response')?.step;
    check(step && step.source.eventId === attemptId, 'historian-attempt-mismatch');
    const route = JSON.parse(step.route);
    check(route.role === 'historian' && ['standard','high'].includes(route.actual.capability), 'historian-capability-insufficient');
    const response = JSON.parse(this.#archiveRef(step.source).text);
    check(response.stop === 'end' && response.calls.length === 0, 'historian-output-incomplete');
    const reply: unknown = JSON.parse(response.text);
    assertHistorianReply(reply);
    check(reply.result === 'pass', 'historian-negative-result');
    const { row: jobRow, payload } = this.#readCaptureJobMetadata(job.jobId, binding);
    check(jobRow.lane === 'historian' && jobRow.boundary_run_id !== null
      && payload.rawHash === sha256(JSON.stringify(job.range)), 'historian-source-gap');
    const raw = job.range.map(ref => {
      this.#validateSource(ref, undefined, job.scope, localProjects(binding), binding);
      return { ref, ...this.#archiveRef(ref) };
    });
    return compartmentBody(raw, String(jobRow.boundary_run_id), reply.summary);
  }

  prepareCompartment(lease: CaptureLease, attemptId: string): CompartmentBody {
    return this.withActivity(lease.activity, () => {
      const job = this.#captureLease(lease, true);
      return this.#historianBody(job, attemptId);
    });
  }

  publishCompartment(lease: CaptureLease, attemptId: string, source: SourceAck): Compartment {
    return this.withActivity(lease.activity, () => {
      const job = this.#captureLease(lease, true), body = this.#historianBody(job, attemptId);
      check(source.eventId === sourceEventId('historian-body', job.jobId) && sameBinding(source.binding, job.source.binding), 'historian-owner-mismatch');
      const stored = this.#archiveRef(source);
      check(stored.role === 'assistant' && stored.text === JSON.stringify(body), 'compartment-integrity');
      const hash = sha256(JSON.stringify({ source, attemptId }));
      const existing = this.#db.prepare('SELECT hash FROM compartments WHERE job_id=?').get(job.jobId);
      if (existing) check(existing.hash === hash, 'compartment-identity-conflict');
      else this.#db.prepare('INSERT INTO compartments VALUES (?,?,?,?)').run(job.jobId, JSON.stringify(source), attemptId, hash);
      this.stopCapture(lease, 'complete', 'compartment-published');
      return this.readCompartment(lease.activity, job.jobId);
    });
  }

  readCompartment(activity: Activity, jobId: string): Compartment {
    return this.withActivity(activity, () => this.#readCompartment(jobId, this.#binding));
  }

  #readCompartment(jobId: string, binding: Binding): Compartment {
    const job = this.#captureJob(jobId, binding), row = this.#db.prepare('SELECT * FROM compartments WHERE job_id=?').get(jobId);
    check(row, 'compartment-unavailable');
    const source = JSON.parse(String(row.source_json)) as SourceAck, attemptId = String(row.attempt_id);
    check(job.stage === 'complete' && row.hash === sha256(JSON.stringify({ source, attemptId })), 'compartment-integrity');
    const body = this.#historianBody(job, attemptId, binding);
    check(source.eventId === sourceEventId('historian-body', jobId) && sameBinding(source.binding, job.source.binding)
      && this.#archiveRef(source).text === JSON.stringify(body), 'compartment-integrity');
    const { row: jobRow, payload } = this.#readCaptureJobMetadata(jobId, binding);
    return { jobId, runId: String(jobRow.boundary_run_id), firstResponse: payload.firstResponse, endResponse: Number(jobRow.end_response),
      rawHash: payload.rawHash, attemptId, source, body };
  }

  compartmentsForWindow(activity: Activity, runId: string, throughResponse: number, maxBytes: number) {
    return this.withActivity(activity, () => {
      this.agentStatus(activity, runId);
      const selected: Compartment[] = [], unavailable: { jobId: string; reason: string }[] = [];
      let bytes = 0;
      const rows = this.#db.prepare(`SELECT j.job_id FROM capture_jobs j JOIN compartments c ON c.job_id=j.job_id
        WHERE j.source_owner=? AND j.consumer='historian' AND j.boundary_run_id=?
        AND j.end_response<=? ORDER BY j.rowid DESC LIMIT 32`).all(this.#binding.sessionId, runId, throughResponse);
      for (const row of rows) {
        try {
          const compartment = this.readCompartment(activity, String(row.job_id));
          const size = Buffer.byteLength(JSON.stringify(compartment.body));
          if (bytes + size <= maxBytes) { selected.unshift(compartment); bytes += size; }
        } catch (error) {
          if (!isCompartmentEvidenceGap(error)
            && !['ENOENT','EACCES','EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          unavailable.push({ jobId: String(row.job_id), reason: 'compartment-unavailable' });
        }
      }
      return { selected, unavailable };
    });
  }

  #unresolvedMemoryFeedback(record: MemoryRecord): SourceAck[] {
    const sources: SourceAck[] = [];
    const events = this.#db.prepare(`SELECT e.*,v.result FROM memory_events e
      LEFT JOIN verification_runs v ON v.run_id=e.verification_run_id
      WHERE e.record_id=? AND e.revision_id=? AND e.seq <= (SELECT seq FROM memory_events WHERE event_id=?)
      AND e.kind IN ('verify','stale','reject') ORDER BY e.seq DESC`)
      .all(record.recordId, record.revisionId, record.headEventId);
    for (const event of events) {
      check(sha256(String(event.payload)) === event.payload_hash, 'feedback-evidence-gap');
      const value = JSON.parse(String(event.payload));
      checkMemoryEventFacts(event, value);
      if (event.kind === 'verify') {
        check(event.result === value.result, 'feedback-evidence-gap');
        if (event.result === 'pass') break;
      }
      if (!event.feedback_id) continue;
      const row = this.#db.prepare('SELECT * FROM feedback_events WHERE feedback_id=?').get(event.feedback_id);
      check(row && row.record_id === record.recordId && row.revision_id === record.revisionId
        && row.head_event_id === value.before?.headEventId, 'feedback-evidence-gap');
      const receipt = this.#readFeedbackReceipt(row);
      const evidence = receipt.evidence as { source: SourceAck; reason?: string };
      check(sameSourceAck(evidence.source, value.source) && evidence.source.eventId === event.source_event_id
        && value.reason === (receipt.kind === 'source_revalidated' ? evidence.reason : receipt.kind), 'feedback-evidence-gap');
      if (['user_wrong','user_stale','safety_violation','negative_transfer'].includes(receipt.kind)
        && !sources.some(ref => sameSourceAck(ref, evidence.source))) sources.push(evidence.source);
    }
    return sources;
  }

  queueMemoryVerification(activity: Activity, recordId: string, expected: MemoryRecord, approval?: SourceAck): CaptureJob {
    return this.withActivity(activity, () => {
      const record = this.#assertMemoryExpected(recordId, expected);
      check(record.lifecycle !== 'tombstoned' && (!approval || record.lifecycle !== 'superseded'), 'memory-not-eligible');
      const event = this.#db.prepare('SELECT kind,payload FROM memory_events WHERE event_id=?').get(record.headEventId);
      let source = record.source;
      if (approval) {
        this.#validateRawSource(approval, undefined, record.scope);
        const decision = this.#archiveRef(approval);
        check(decision.role === 'user', 'reverification-approval-required');
        let value: Record<string, unknown>;
        try { value = JSON.parse(decision.text) as Record<string, unknown>; }
        catch { throw new Error('reverification-approval-required'); }
        check(Object.keys(value).sort().join(',') === 'headEventId,recordId,revisionId,schema,sourceHash'
          && value.schema === 'memory-reverification-approval@1' && value.recordId === recordId
          && value.revisionId === record.revisionId && value.headEventId === record.headEventId
          && value.sourceHash === record.source.hash, 'reverification-approval-required');
        source = approval;
      } else check(event?.kind === 'correct' && record.verification === 'unverified', 'reverification-trigger-required');
      const existing = this.#db.prepare("SELECT job_id FROM capture_jobs WHERE source_owner=? AND source_event_id=? AND consumer='memory'")
        .get(source.binding.sessionId, source.eventId);
      if (existing) {
        const { row } = this.#readCaptureJobMetadata(String(existing.job_id), this.#binding);
        check(row.lane === 'reverification' && row.target_record_id === recordId
          && row.expected_head_id === record.headEventId, 'capture-identity-conflict');
        return this.#captureJob(String(existing.job_id));
      }
      const jobId = this.#issueOwner('job');
      const range = [record.source, source, ...this.#unresolvedMemoryFeedback(record)]
        .filter((ref, index, refs) => refs.findIndex(other => sameSourceAck(ref, other)) === index);
      const payload = JSON.stringify({ schema: 'capture-job@1', source, range, scope: record.scope,
        ownerId: this.#binding.ownerId, recordId, lane: 'reverification', expectedHead: record.headEventId, reason: 'reverification-required' });
      this.#insertCaptureJob(jobId, source, null, 'pending', payload);
      return this.#captureJob(jobId);
    });
  }

  #bindingAuthority(sessionId: string) {
    const row = this.#db.prepare('SELECT * FROM session_project_bindings WHERE session_id=?').get(sessionId);
    check(row && sha256(JSON.stringify([sessionId, row.project_id, row.confirmation, row.root_json,
      row.task_id, Number(row.source_cut)])) === row.authority_hash, 'scope-resolution-evidence-gap');
    check(this.#confirmationHash(String(row.confirmation), row.root_json === null ? null : String(row.root_json)) === row.confirmation_hash,
      'session-project-evidence-gap');
    const confirmation = JSON.parse(String(row.confirmation)) as SourceAck;
    this.#checkConfirmation(confirmation, String(row.project_id), row.root_json === null ? null : JSON.parse(String(row.root_json)), confirmation.binding);
    const task = row.task_id as string | null;
    this.#checkCaptureTask(task, sessionId);
    return { row, task, projectId: String(row.project_id), cut: Number(row.source_cut) };
  }

  #currentCaptureTask(sessionId: string): string | null {
    const row = this.#db.prepare('SELECT task_id FROM intent_tasks WHERE session_id=? ORDER BY task_ordinal DESC LIMIT 1').get(sessionId);
    return row ? String(row.task_id) : null;
  }

  #checkCaptureTask(task: string | null, sessionId: string): void {
    if (task === null) return;
    const row = this.#db.prepare('SELECT content_state FROM intent_tasks WHERE session_id=? AND task_id=?').get(sessionId, task);
    check(row && (row.content_state === 'purged'
      || this.#db.prepare('SELECT 1 FROM intent_events WHERE session_id=? AND intent_id=? LIMIT 1').get(sessionId, task)), 'scope-task-evidence-gap');
  }

  #sourceCaptureTask(ref: SourceAck): { task: string | null; ordinal: number } | null {
    const row = this.#db.prepare("SELECT * FROM source_appends WHERE source_owner=? AND source_event_id=? AND status='durable'")
      .get(ref.binding.sessionId, ref.eventId);
    if (!row) return null;
    const task = row.task_id as string | null;
    check(sha256(JSON.stringify([ref.binding.sessionId, ref.eventId, ref.hash, task])) === row.task_hash
      && sha256(String(row.payload)) === row.payload_hash && sameSourceAck(JSON.parse(String(row.payload)), ref), 'scope-task-evidence-gap');
    this.#checkCaptureTask(task, ref.binding.sessionId);
    return { task, ordinal: Number(row.ordinal) };
  }

  #insertCaptureJob(jobId: string, source: SourceAck, recordId: string | null, status: 'pending' | 'complete',
    payload: string, consumer: CaptureJob['consumer'] = 'memory', taskInput: SourceAck | null = null): void {
    const task = this.#sourceCaptureTask(source)?.task ?? null;
    const job = { range: [source], ...JSON.parse(payload), taskId: task, taskInput };
    const bytes = JSON.stringify(job);
    this.#db.prepare(`INSERT INTO capture_jobs (job_id,source_event_id,record_id,status,payload,payload_hash,created_at,
      source_owner,consumer,task_id,task_input_event_id,source_project_id,scope_kind,boundary_run_id,end_response,
      original_source_identity,lane,target_record_id,expected_head_id,scope_id,scope_resolved)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(jobId, source.eventId, recordId, status, bytes, sha256(bytes), new Date().toISOString(), source.binding.sessionId,
        consumer, task, taskInput?.eventId ?? null, source.binding.projectId, job.scope?.kind ?? null, job.runId ?? null,
        job.endResponse ?? null, job.rebuild?.originalSourceIdentity ?? null, job.lane ?? null,
        job.recordId ?? recordId ?? null, job.expectedHead ?? null, job.scope.id, Number(job.scope.resolved));
    const insert = this.#db.prepare('INSERT INTO capture_job_sources VALUES (?,?,?,?,?,?)');
    for (const [ordinal, ref] of (job.range as SourceAck[]).entries()) {
      const json = JSON.stringify(ref);
      insert.run(jobId, ordinal, ref.binding.sessionId, ref.eventId, json, this.#jobSourceDigest(jobId, ordinal, ref, json));
    }
  }

  #jobSourceDigest(jobId: string, ordinal: number, ref: SourceAck, json: string): string {
    return sha256(JSON.stringify([jobId, ordinal, ref.binding.sessionId, ref.eventId, json]));
  }

  #captureJobSources(jobId: string, expected: SourceAck[]): SourceAck[] {
    const rows = this.#db.prepare('SELECT * FROM capture_job_sources WHERE job_id=? ORDER BY ordinal').all(jobId);
    check(Array.isArray(expected) && expected.length > 0 && rows.length === expected.length, 'capture-evidence-gap');
    return rows.map((row, ordinal) => {
      const json = String(row.ref_json), ref = JSON.parse(json) as SourceAck;
      check(row.ordinal === ordinal && ref?.schema === 'cli-source-ack@1' && ref.binding?.sessionId === row.source_owner
        && ref.eventId === row.source_event_id && row.digest === this.#jobSourceDigest(jobId, ordinal, ref, json)
        && json === JSON.stringify(expected[ordinal]), 'capture-evidence-gap');
      return ref;
    });
  }

  #coveredCaptureSource(ref: SourceAck, authority: { row: Record<string, unknown>; task: string | null; projectId: string; cut: number }, jobId: string): boolean {
    const stamp = this.#sourceCaptureTask(ref);
    if (!stamp || ref.binding.sessionId !== authority.row.session_id || ref.binding.projectId !== null || stamp.ordinal > authority.cut) return false;
    if (stamp.task === authority.task) return true;
    // The normal boundary freezes its verified first-input/intent relation before
    // any later purge can remove the foreground ledger. Owner backfill has no such edge.
    const job = this.#db.prepare('SELECT * FROM capture_jobs WHERE job_id=?').get(jobId);
    check(job && sha256(String(job.payload)) === job.payload_hash, 'capture-evidence-gap');
    const payload = JSON.parse(String(job.payload));
    check((payload.lane ?? null) === job.lane && payload.taskId === job.task_id
      && (payload.taskInput?.eventId ?? null) === job.task_input_event_id, 'capture-evidence-gap');
    return job.lane === 'normal-capture' && job.task_id === authority.task && job.task_input_event_id === ref.eventId
      && job.source_owner === ref.binding.sessionId && Boolean(payload.taskInput)
      && sameSourceAck(payload.taskInput, ref);
  }

  #scopeResolution(jobId: string): CaptureScopeResolution | null {
    const row = this.#db.prepare('SELECT * FROM capture_scope_resolutions WHERE job_id=?').get(jobId);
    if (!row) return null;
    check(sha256(String(row.payload)) === row.payload_hash, 'scope-resolution-evidence-gap');
    const value = JSON.parse(String(row.payload)) as CaptureScopeResolution;
    const authority = this.#bindingAuthority(String(row.session_id));
    const job = this.#db.prepare('SELECT * FROM capture_jobs WHERE job_id=?').get(jobId);
    check(job && sha256(String(job.payload)) === job.payload_hash, 'capture-evidence-gap');
    const payload = JSON.parse(String(job.payload));
    check(value.schema === 'capture-scope-resolution@1' && value.jobId === jobId && value.sessionId === row.session_id
      && value.scope.kind === 'project' && value.scope.resolved && value.scope.id === row.project_id && value.scope.id === authority.projectId
      && value.recordId === row.record_id && value.originalHeadId === row.original_head_id && value.eventId === row.resolution_event_id
      && JSON.stringify(value.range) === JSON.stringify(this.#captureJobSources(jobId, payload.range))
      && value.range.length > 0 && value.range.every(ref => this.#coveredCaptureSource(ref, authority, jobId)), 'scope-resolution-evidence-gap');
    const sources = this.#db.prepare('SELECT * FROM capture_scope_sources WHERE job_id=? ORDER BY ordinal').all(jobId);
    check(sources.length === value.range.length && sources.every((source, index) => source.ordinal === index
      && source.source_owner === value.range[index]!.binding.sessionId && source.source_event_id === value.range[index]!.eventId), 'scope-resolution-evidence-gap');
    for (const ref of value.range) this.#archiveRef(ref);
    if (value.recordId !== null) {
      const event = this.#db.prepare("SELECT * FROM memory_events WHERE event_id=? AND record_id=? AND kind='resolve-scope'")
        .get(value.eventId, value.recordId);
      check(event && sha256(String(event.payload)) === event.payload_hash, 'scope-resolution-evidence-gap');
      const before = this.#parseMemorySnapshot(String(event.before_snapshot)), after = this.#parseMemorySnapshot(String(event.after_snapshot));
      check(before.headEventId === value.originalHeadId && before.lifecycle === 'candidate' && !before.scope.resolved
        && after.revisionId === value.revisionId && after.revision === before.revision + 1 && after.lifecycle === 'candidate'
        && after.verification === 'unverified' && after.verificationRunId === null && after.scope.id === value.scope.id
        && before.scope.kind === 'session' && before.scope.id === value.sessionId
        && before.headEventId === this.#capturedSnapshot(before.recordId).headEventId
        && this.#businessSnapshot(after) === this.#businessSnapshot({ ...before, revisionId: after.revisionId,
          revision: before.revision + 1, scope: value.scope, verification: 'unverified', verificationRunId: null }), 'scope-resolution-evidence-gap');
    } else check(value.eventId === null && value.originalHeadId === null && value.revisionId === null, 'scope-resolution-evidence-gap');
    return value;
  }

  #resolvedSource(ref: SourceAck, projectId: string): boolean {
    if (ref.binding.projectId !== null) return false;
    const row = this.#db.prepare(`SELECT s.job_id FROM capture_scope_sources s
      JOIN capture_scope_resolutions r ON r.job_id=s.job_id
      WHERE s.source_owner=? AND s.source_event_id=? AND r.project_id=? LIMIT 1`).get(ref.binding.sessionId, ref.eventId, projectId);
    return !!row && this.#scopeResolution(String(row.job_id))!.range.some(source => sameSourceAck(source, ref));
  }

  #ownerSourceBinding(ref: SourceAck): boolean {
    return sameBinding(ref.binding, this.#binding) || ref.binding.projectId === null && this.#binding.projectId !== null
      && sameBinding({ ...ref.binding, projectId: this.#binding.projectId }, this.#binding)
      && this.#sourceCaptureTask(ref) !== null;
  }

  #memoryProject(record: MemoryRecord): string {
    if (record.scope.kind === 'project') {
      check(this.#sourceAllowedForScope(record.source, record.scope), 'source-scope-mismatch');
      return record.scope.id;
    }
    return requireProject(record.source.binding);
  }

  /** Continue only the immutable binding cut, at a cooperative foreground boundary. */
  resumeProjectCaptures(activity: Activity, hostInfo: 'durable' | 'unavailable', limit = 16): { jobs: CaptureJob[]; more: boolean } {
    return this.withActivity(activity, () => {
      check(Number.isSafeInteger(limit) && limit > 0 && limit <= 16, 'invalid-capture-limit');
      check(['durable', 'unavailable'].includes(hostInfo), 'invalid-remember-request');
      if (this.#binding.projectId === null || !this.#db.prepare('SELECT 1 FROM session_project_bindings WHERE session_id=?').get(this.#binding.sessionId))
        return { jobs: [], more: false };
      this.#requestRecoveryGate(activity, null);
      this.#assertStreamModelIdle(activity);
      const authority = this.#bindingAuthority(this.#binding.sessionId);
      const eligible = this.#db.prepare(`SELECT j.job_id FROM capture_jobs j
        JOIN source_appends a ON a.source_owner=j.source_owner AND a.source_event_id=j.source_event_id
        LEFT JOIN capture_work w ON w.job_id=j.job_id
        LEFT JOIN capture_scope_resolutions r ON r.job_id=j.job_id
        WHERE j.source_owner=? AND j.consumer='memory' AND j.task_id IS ? AND a.ordinal<=?
          AND coalesce(w.lease_until,0)<=?
          AND ${runnableCaptureJob}
          AND ((r.job_id IS NOT NULL AND w.reason='host-info-unavailable' AND ?=1)
            OR (r.job_id IS NULL AND (w.stage IS NULL OR w.stage IN ('pending','blocked'))
              AND (w.reason IS NULL OR w.reason IN ('scope-unresolved','memory-type-required','capture-route-unavailable','host-info-unavailable'))))
        ORDER BY j.rowid LIMIT ?`);
      const parameters = [this.#binding.sessionId, authority.task, authority.cut, Date.now(), hostInfo === 'durable' ? 1 : 0] as const;
      const jobs: CaptureJob[] = [];
      for (const candidate of eligible.all(...parameters, limit)) {
        const jobId = String(candidate.job_id), { row, payload } = this.#readCaptureJobMetadata(jobId, this.#binding);
        if (!payload.range.every((ref: SourceAck) => this.#coveredCaptureSource(ref, authority, jobId))) {
          this.#db.prepare(`INSERT INTO capture_work(job_id,stage,reason,lease_until,generation,deadline)
            VALUES (?,'blocked','scope-confirmation-not-covered',0,1,0)
            ON CONFLICT(job_id) DO UPDATE SET stage='blocked',reason='scope-confirmation-not-covered'`).run(jobId);
          continue;
        }
        let resolution = this.#scopeResolution(jobId);
        if (!resolution) {
          const recordId = row.record_id ?? row.target_record_id;
          const before = recordId == null ? null : this.#readMemoryUnsafe(String(recordId));
          if (before && (before.lifecycle !== 'candidate' || before.scope.resolved || before.scope.kind !== 'session'
            || before.headEventId !== this.#capturedSnapshot(before.recordId).headEventId)) {
            this.#db.prepare(`INSERT INTO capture_work(job_id,stage,reason,record_id,expected_head_id,lease_until,generation,deadline)
              VALUES (?,'blocked','later-memory-change',?,?,0,1,0) ON CONFLICT(job_id) DO UPDATE SET stage='blocked',reason='later-memory-change'`)
              .run(jobId, before.recordId, before.headEventId);
            continue;
          }
          const scope: MemoryScope = { kind: 'project', id: authority.projectId, resolved: true };
          const after = before ? this.#withMemoryHash({ ...before, revisionId: randomUUID(), revision: before.revision + 1,
            scope, verification: 'unverified', verificationRunId: null, headEventId: randomUUID() }) : null;
          resolution = { schema: 'capture-scope-resolution@1', jobId, sessionId: this.#binding.sessionId, scope,
            range: payload.range, recordId: before?.recordId ?? null, originalHeadId: before?.headEventId ?? null,
            revisionId: after?.revisionId ?? null, eventId: after?.headEventId ?? null };
          const json = JSON.stringify(resolution);
          this.#db.prepare('INSERT INTO capture_scope_resolutions VALUES (?,?,?,?,?,?,?,?)')
            .run(jobId, resolution.sessionId, scope.id, resolution.recordId, resolution.originalHeadId, resolution.eventId, json, sha256(json));
          for (const [index, source] of resolution.range.entries())
            this.#db.prepare('INSERT INTO capture_scope_sources VALUES (?,?,?,?)').run(jobId, index, source.binding.sessionId, source.eventId);
          if (after && before) {
            this.#insertRevision(after, resolution.range.filter(ref => !sameSourceAck(ref, after.source)));
            this.#appendMemoryEvent(before, after, 'resolve-scope', before.source.eventId, { jobId, lane: row.lane },
              this.#requestDigest('resolve-scope', before, { jobId, projectId: scope.id }));
          }
          this.#db.prepare(`INSERT INTO capture_work(job_id,stage,reason,record_id,expected_head_id,lease_until,generation,deadline)
            VALUES (?,?,?,?,?,0,1,0) ON CONFLICT(job_id) DO UPDATE SET stage=excluded.stage,reason=excluded.reason,
            record_id=excluded.record_id,expected_head_id=excluded.expected_head_id,generation=capture_work.generation+1,
            lease_token=NULL,lease_activity=NULL,lease_until=0`)
            .run(jobId, after ? 'verifying' : 'pending', hostInfo === 'unavailable' ? 'host-info-unavailable' : null,
              after?.recordId ?? null, after?.headEventId ?? null);
        }
        if (row.lane === 'owner-fast-lane' && this.#captureJob(jobId).record?.type !== 'fact') {
          const record = this.#readMemoryUnsafe(String(resolution.recordId));
          const result = this.#finishOwnerCapture(activity, record, payload.range, hostInfo, jobId);
          this.#db.prepare('UPDATE capture_work SET stage=?,reason=?,expected_head_id=? WHERE job_id=?')
            .run(result.record.lifecycle === 'active' ? 'complete' : 'blocked', result.reason, result.record.headEventId, jobId);
        } else if (hostInfo === 'unavailable') {
          this.#db.prepare("UPDATE capture_work SET stage='blocked',reason='host-info-unavailable' WHERE job_id=?").run(jobId);
        } else {
          this.#db.prepare("UPDATE capture_work SET stage=CASE WHEN record_id IS NULL THEN 'pending' ELSE 'verifying' END,reason=NULL WHERE job_id=?").run(jobId);
        }
        jobs.push(this.#captureJob(jobId));
      }
      return { jobs, more: eligible.get(...parameters, 1) !== undefined };
    });
  }

  readCaptureJob(activity: Activity, jobId: string): CaptureJob {
    return this.withActivity(activity, () => this.#captureJob(jobId));
  }

  listCaptureJobs(activity: Activity, limit = 16, pendingOnly = false, consumer: CaptureJob['consumer'] = 'memory'): CaptureJob[] {
    return this.withActivity(activity, () => {
      check(Number.isSafeInteger(limit) && limit > 0 && limit <= 32, 'invalid-capture-limit');
      const jobs: CaptureJob[] = [];
      const rows = this.#db.prepare(`SELECT j.job_id,w.run_id,w.stage FROM capture_jobs j JOIN session_scopes s ON s.session_id=j.source_owner
        LEFT JOIN capture_work w ON w.job_id=j.job_id
        WHERE s.owner_id=? AND (coalesce((SELECT project_id FROM capture_scope_resolutions sr WHERE sr.job_id=j.job_id),j.source_project_id) IS ?
          OR (j.source_owner=? AND j.source_project_id IS NULL)) AND j.consumer=? AND (?=0 OR ((j.status='pending' OR EXISTS(SELECT 1 FROM capture_scope_resolutions sr WHERE sr.job_id=j.job_id)) AND (w.stage IS NULL OR w.stage IN ('pending','proposing','verifying','comparing'))
          AND ${runnableCaptureJob}))
          AND (j.scope_kind IS NOT 'session' OR j.source_owner=?
            OR EXISTS(SELECT 1 FROM capture_scope_resolutions sr WHERE sr.job_id=j.job_id))
          AND (j.consumer='memory' OR j.source_owner=?)
        ORDER BY j.rowid`)
        .iterate(this.#binding.ownerId, this.#binding.projectId, this.#binding.sessionId, consumer, pendingOnly ? 1 : 0, this.#binding.sessionId, this.#binding.sessionId);
      for (const row of rows) {
        if (pendingOnly && this.#foreignVerifierCall(row)) continue;
        jobs.push(this.#captureJob(String(row.job_id)));
        if (jobs.length === limit) break;
      }
      return jobs;
    });
  }

  #readCaptureJobMetadata(jobId: string, binding: Binding) {
    uuid(jobId);
    const row = this.#db.prepare('SELECT * FROM capture_jobs WHERE job_id=?').get(jobId);
    check(row && sha256(String(row.payload)) === row.payload_hash, 'capture-evidence-gap');
    const payload = JSON.parse(String(row.payload));
    payload.range = this.#captureJobSources(jobId, payload.range);
    check(payload.source?.binding?.projectId === row.source_project_id && payload.scope?.kind === row.scope_kind
      && payload.scope.id === row.scope_id && payload.scope.resolved === Boolean(row.scope_resolved)
      && (payload.runId ?? null) === row.boundary_run_id && (payload.endResponse ?? null) === row.end_response
      && (payload.rebuild?.originalSourceIdentity ?? null) === row.original_source_identity
      && (payload.lane ?? null) === row.lane && (payload.recordId ?? null) === row.target_record_id
      && (payload.expectedHead ?? null) === row.expected_head_id
      && payload.taskId === row.task_id && (payload.taskInput?.eventId ?? null) === row.task_input_event_id
      && (!payload.taskInput || row.lane === 'normal-capture' && payload.taskInput.binding.sessionId === row.source_owner
        && payload.range.some((ref: SourceAck) => sameSourceAck(ref, payload.taskInput))), 'capture-evidence-gap');
    this.#checkCaptureTask(row.task_id as string | null, String(row.source_owner));
    check(payload.schema === 'capture-job@1' && payload.source?.binding?.ownerId === binding.ownerId
      && (payload.source.binding.projectId === binding.projectId
        || payload.source.binding.projectId === null && payload.source.binding.sessionId === binding.sessionId
        || binding.projectId !== null && this.#resolvedSource(payload.source, binding.projectId)) && payload.source.eventId === row.source_event_id
      && payload.source.binding.sessionId === row.source_owner, 'capture-evidence-gap');
    return { row, payload };
  }

  #captureJob(jobId: string, binding: Binding = this.#binding): CaptureJob {
    const { row, payload } = this.#readCaptureJobMetadata(jobId, binding);
    const work = this.#db.prepare('SELECT * FROM capture_work WHERE job_id=?').get(jobId);
    const recordId = work?.record_id ?? row.record_id ?? row.target_record_id;
    let record: MemoryRecord | null = null, unavailable: string | null = null;
    if (recordId !== null) {
      try { record = this.#readMemoryUnsafe(String(recordId)); }
      catch (error) {
        const reason = error instanceof Error ? error.message : '';
        if (/^(source-|archive-|memory-evidence-gap|verification-evidence-gap|evidence-reference-gap)/.test(reason)
          || ['ENOENT','EACCES','EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) unavailable = 'memory-evidence-gap';
        else throw error;
      }
    }
    const scope: MemoryScope = this.#scopeResolution(jobId)?.scope ?? {
      kind: row.scope_kind as MemoryScopeKind, id: String(row.scope_id), resolved: Boolean(row.scope_resolved),
    };
    this.#validateScope(scope, localProjects(binding), binding);
    if ((work?.stage ?? row.status) !== 'complete'
      && this.#requestRecoveryStatus('job', jobId).recovery) unavailable = 'recovered_with_gap';
    return { jobId, consumer: row.consumer as CaptureJob['consumer'], ownerId: binding.ownerId, scope: structuredClone(scope), source: payload.source,
      range: payload.range, stage: unavailable ? 'blocked' : (work?.stage ?? row.status) as CaptureJob['stage'],
      reason: unavailable ?? (work ? work.reason as string | null : payload.reason ?? null), record };
  }

  deferCaptureJobs(activity: Activity, reason: 'capture-route-unavailable' | 'capture-configuration-unavailable' | 'foreground-run-active' | 'request-recovery-required' | 'prerequisite-evidence-gap' | 'capture-stopped' | 'host-info-recovery-required', consumer: CaptureJob['consumer'] = 'memory'): CaptureJob[] {
    return this.withActivity(activity, () => this.listCaptureJobs(activity, 16, true, consumer).map(job => {
      this.#db.prepare(`INSERT INTO capture_work(job_id,stage,reason,record_id,expected_head_id,lease_until,generation,budget,deadline)
        VALUES (?,'pending',?,?,?,0,1,NULL,0) ON CONFLICT(job_id) DO UPDATE SET reason=excluded.reason
        WHERE capture_work.lease_token IS NULL OR capture_work.lease_until<=?`)
        .run(job.jobId, reason, job.record?.recordId ?? null, job.record?.headEventId ?? null, Date.now());
      return this.#captureJob(job.jobId);
    }));
  }

  captureDrainBlocked(activity: Activity, currentRunId?: string): boolean {
    return this.withActivity(activity, () => {
      try { this.#requestRecoveryGate(activity, null, currentRunId); return false; }
      catch (error) {
        if (error instanceof Error && error.message === 'request-recovery-required') return true;
        throw error;
      }
    });
  }

  observeAgentPump(activity: Activity, runId: string): () => void {
    this.withActivity(activity, () => {
      const run = this.#requestRun(activity, runId);
      check(run.state === 'authorized' && !this.agentStatus(activity, runId).terminal && !this.#liveAgentPumps.has(runId), 'agent-runtime-mismatch');
      this.#liveAgentPumps.set(runId, activity.id);
    });
    return () => { this.#liveAgentPumps.delete(runId); };
  }

  #historianParentIsLive(activity: Activity, runId: string): boolean {
    const stream = this.#readStream(activity.streamId);
    if (stream.ownerKind !== 'job' || !this.#liveAgentPumps.has(runId)) return false;
    const job = this.#db.prepare(`SELECT j.boundary_run_id,j.payload,j.payload_hash,w.lease_until,w.lease_activity FROM capture_jobs j
      JOIN capture_work w ON w.job_id=j.job_id WHERE j.job_id=? AND j.consumer='historian'`).get(stream.ownerId);
    if (!job || job.lease_activity !== activity.id || Number(job.lease_until) <= Date.now()
      || job.boundary_run_id !== runId) return false;
    check(sha256(String(job.payload)) === job.payload_hash
      && JSON.parse(String(job.payload)).runId === job.boundary_run_id, 'capture-evidence-gap');
    const parent = this.#db.prepare('SELECT activity_id,state FROM request_runs WHERE run_id=?').get(runId);
    return parent?.state === 'authorized' && parent.activity_id === this.#liveAgentPumps.get(runId)
      && !this.#db.prepare("SELECT 1 FROM request_events WHERE run_id=? AND kind='run-recovery-gap'").get(runId);
  }

  /** Volatile pump lifetime is local to this Store; a restart or another Store has no live exemption. */
  observeCapturePump(lease: CaptureLease, runId: string): () => void {
    this.withActivity(lease.activity, () => {
      this.#captureLease(lease);
      check(this.captureRuntime(lease).runId === runId && !this.#liveCapturePumps.has(lease.token), 'capture-runtime-mismatch');
      this.#liveCapturePumps.set(lease.token, { lease, runId });
    });
    return () => { this.#liveCapturePumps.delete(lease.token); };
  }

  #liveCapture(runId: string): boolean {
    const row = this.#db.prepare(`SELECT w.* FROM capture_work w JOIN request_runs r ON r.run_id=w.run_id
      WHERE w.run_id=? AND r.state='authorized' AND w.stage IN ('proposing','verifying','comparing')
        AND NOT EXISTS(SELECT 1 FROM request_events e WHERE e.run_id=r.run_id AND e.kind='run-recovery-gap')`).get(runId);
    const observed = row && this.#liveCapturePumps.get(String(row.lease_token));
    return !!observed && observed.runId === runId && observed.lease.jobId === row!.job_id
      && observed.lease.activity.id === row!.lease_activity && observed.lease.generation === row!.generation
      && Number(row!.lease_until) > Date.now() && Number(row!.deadline) > Date.now();
  }

  pauseCapture(lease: CaptureLease, reason: 'foreground-run-active' | 'host-info-recovery-required' | 'request-recovery-required' | 'historian-publication-pending' = 'foreground-run-active'): void {
    this.withActivity(lease.activity, () => {
      const job = this.#captureLease(lease), runtime = this.captureRuntime(lease);
      check(!runtime.runId || this.requestStatus(lease.activity, runtime.runId).attempts.every(attempt => attempt.outcome !== 'unknown-sent'), 'attempt-reconciliation-required');
      this.#db.prepare('UPDATE capture_work SET reason=?,lease_token=NULL,lease_activity=NULL,lease_until=0 WHERE job_id=?').run(reason, job.jobId);
    });
  }

  // The declaring response owns its tools until all their steps are durable.
  // Another session's archive cannot see or reconcile a pending append here.
  #foreignVerifierCall(work: Record<string, unknown>): boolean {
    if (!work.run_id || !['verifying','comparing'].includes(String(work.stage))) return false;
    const ledger = this.#readProjectRequestLedger(String(work.run_id));
    const steps = ledger.events.flatMap(e => e.step ? [e.step] : []);
    const reply = steps.findLast(s => s.phase === 'verifier' && s.kind === 'response' && s.outcome === 'response');
    if (!reply || sameBinding(reply.source.binding, this.#binding)) return false;
    const body = JSON.parse(this.#archiveRef(reply.source).text) as ModelReply;
    return body.calls.some(call => !steps.some(s => s.attemptId === reply.attemptId && s.callId === call.id));
  }

  claimCaptureJob(activity: Activity, jobId: string, budget: ProbeBudget, leaseMs: number): CaptureLease | null {
    return this.withActivity(activity, () => {
      validateBudget(budget);
      check(Number.isSafeInteger(leaseMs) && leaseMs > 0 && leaseMs <= 30000, 'invalid-capture-lease');
      const job = this.#captureJob(jobId);
      if (job.reason === 'recovered_with_gap') return null;
      const previous = this.#db.prepare('SELECT * FROM capture_work WHERE job_id=?').get(jobId);
      if (['complete','blocked','unknown'].includes(job.stage) || previous && Number(previous.lease_until) > Date.now()) return null;
      if (previous && this.#foreignVerifierCall(previous)) return null;
      if (previous?.budget != null) {
        const fixed = this.#captureWorkBudget(previous);
        check((Object.keys(fixed) as (keyof ProbeBudget)[]).every(key => fixed[key] === budget[key]), 'capture-budget-mismatch');
      }
      const now = Date.now(), deadline = previous?.budget != null ? Number(previous.deadline) : now + budget.wallClockMs;
      const generation = previous ? Number(previous.generation) + 1 : 1;
      let reason: string | null = !job.scope.resolved ? 'scope-unresolved' : job.scope.kind !== 'project'
        ? 'additional-scope-evidence-required' : deadline <= now ? 'capture-deadline' : null;
      const { row: captureRow } = this.#readCaptureJobMetadata(jobId, this.#binding);
      if (captureRow.expected_head_id && job.stage !== 'comparing' && job.record?.headEventId !== captureRow.expected_head_id) reason = 'memory-stale';
      try { for (const ref of job.range) this.#validateRawSource(ref, undefined, job.scope); }
      catch { reason = 'source-evidence-gap'; }
      const holder = reason ? null : this.#registerCaptureOwner(job);
      const token = holder ? randomUUID() : null;
      const until = Math.min(now + leaseMs, deadline);
      const keepBudget = Boolean(holder || previous?.budget != null);
      const budgetJson = keepBudget ? JSON.stringify(budget) : null;
      this.#db.prepare(`INSERT INTO capture_work(job_id,stage,reason,record_id,expected_head_id,lease_token,lease_activity,lease_until,generation,
        budget,budget_hash,context_limit,output_reserve,safety_margin,max_model_attempts,max_tool_calls,max_total_tokens,
        wall_clock_ms,tool_timeout_ms,deadline,comparison_event_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(job_id) DO UPDATE SET stage=excluded.stage,reason=excluded.reason,lease_token=excluded.lease_token,
          lease_activity=excluded.lease_activity,lease_until=excluded.lease_until,generation=excluded.generation,
          budget=excluded.budget,budget_hash=excluded.budget_hash,context_limit=excluded.context_limit,
          output_reserve=excluded.output_reserve,safety_margin=excluded.safety_margin,max_model_attempts=excluded.max_model_attempts,
          max_tool_calls=excluded.max_tool_calls,max_total_tokens=excluded.max_total_tokens,wall_clock_ms=excluded.wall_clock_ms,
          tool_timeout_ms=excluded.tool_timeout_ms,deadline=excluded.deadline`)
        .run(jobId, reason ? 'blocked' : job.stage === 'comparing' ? 'comparing' : job.record ? 'verifying' : 'proposing', reason,
          job.record?.recordId ?? null, previous?.expected_head_id ?? job.record?.headEventId ?? null,
          token, holder?.id ?? null, holder ? until : 0, generation,
          budgetJson, budgetJson === null ? null : sha256(budgetJson),
          keepBudget ? budget.contextLimit : null, keepBudget ? budget.outputReserve : null,
          keepBudget ? budget.safetyMargin : null, keepBudget ? budget.maxModelAttempts : null,
          keepBudget ? budget.maxToolCalls : null, keepBudget ? budget.maxTotalTokens : null,
          keepBudget ? budget.wallClockMs : null, keepBudget ? budget.toolTimeoutMs : null,
          keepBudget ? deadline : 0, previous?.comparison_event_id ?? null);
      if (reason && previous?.stage === 'comparing') this.#db.prepare('DELETE FROM capture_work_sources WHERE job_id=?').run(jobId);
      return holder ? { jobId, activity: holder, token: token!, generation, expiresAt: until } : null;
    });
  }

  #captureLease(lease: CaptureLease, applyResult = false): CaptureJob {
    const row = this.#db.prepare('SELECT * FROM capture_work WHERE job_id=?').get(lease.jobId);
    check(row && row.lease_token === lease.token && row.lease_activity === lease.activity.id
      && row.generation === lease.generation && Number(row.lease_until) > Date.now()
      && Number(row.deadline) > Date.now(), 'capture-lease-stale');
    const stream = this.#readStream(lease.activity.streamId);
    check(stream.ownerKind === 'job' && stream.ownerId === lease.jobId, 'capture-lease-stale');
    if (applyResult && row.run_id) {
      const ledger = this.requestStatus(lease.activity, String(row.run_id));
      check(ledger.run.state === 'authorized' && !ledger.events.some(event => event.kind === 'run-recovery-gap'), 'late-model-result');
    }
    const job = this.#captureJob(lease.jobId);
    for (const ref of job.range) this.#validateRawSource(ref, undefined, job.scope);
    if (job.record) check(job.record.headEventId === row.expected_head_id, 'memory-stale');
    return job;
  }

  captureProposedMemory(lease: CaptureLease, proposal: ProposedMemory, capability: 'basic' | 'standard' | 'high' = 'standard'): CaptureJob {
    return this.withActivity(lease.activity, () => {
      const job = this.#captureLease(lease, true);
      check(job.consumer === 'memory' && job.stage === 'proposing' && job.record === null, 'capture-stage-mismatch');
      assertProposedMemory(proposal);
      const appliesTo = this.#normalizeAppliesTo(proposal.appliesTo ?? []);
      const { validFrom, validUntil } = memoryValidity(proposal);
      this.#validateSource(job.source, proposal.content, job.scope);
      const claimKey = proposal.content.trim().normalize('NFC');
      check(claimKey.length > 0, 'invalid-capture-proposal');
      const suppressed = this.#suppressed(claimKey, job.range, job.scope, appliesTo);
      if (suppressed && !laterFactPeriod({ type: proposal.type, validFrom }, suppressed)) {
        this.#db.prepare("UPDATE capture_work SET stage='blocked',reason='memory-suppressed',lease_token=NULL,lease_activity=NULL WHERE job_id=?").run(job.jobId);
        return this.#captureJob(job.jobId);
      }
      const record = this.#withMemoryHash({ schema: 'memory-record@1', recordId: randomUUID(), revisionId: randomUUID(),
        revision: 1, claimKey, content: proposal.content, contentHash: sha256(proposal.content), type: proposal.type,
        lifecycle: 'candidate', verification: 'unverified', scope: job.scope, appliesTo, source: job.source,
        validFrom, validUntil, conflictSetId: null, verificationRunId: null, headEventId: randomUUID() });
      this.#insertCandidate(record, { lane: 'normal-capture', jobId: job.jobId },
        this.#requestDigest('capture', null, { jobId: job.jobId, proposal }), job.range.filter(ref => !sameSourceAck(ref, job.source)), job.jobId);
      check(['basic','standard','high'].includes(capability), 'invalid-capture-capability');
      const insufficient = capability === 'basic' && !['preference','decision'].includes(proposal.type);
      this.#db.prepare("UPDATE capture_work SET stage=?,reason=?,record_id=?,expected_head_id=?,lease_token=NULL,lease_activity=NULL,lease_until=0 WHERE job_id=?")
        .run(insufficient ? 'blocked' : 'verifying', insufficient ? 'proposer-capability-insufficient' : null, record.recordId, record.headEventId, job.jobId);
      return this.#captureJob(job.jobId);
    });
  }

  captureInputs(lease: CaptureLease): { ref: SourceAck; role?: 'user' | 'assistant' | 'tool'; text: string }[] {
    return this.withActivity(lease.activity, () => {
      const job = this.#captureLease(lease);
      check(job.stage === 'proposing', 'capture-stage-mismatch');
      return job.range.map(ref => ({ ref, ...this.#archiveRef(ref) }));
    });
  }

  /** Distinguishes background archive entries by durable job ownership, including an unrecorded response append. */
  isCaptureOutput(activity: Activity, ref: SourceAck): boolean {
    return this.withActivity(activity, () => {
      check(sameBinding({ ...ref.binding, projectId: this.#binding.projectId }, this.#binding)
        && (ref.binding.projectId === null || ref.binding.projectId === this.#binding.projectId), 'source-scope-mismatch');
      return this.#isCaptureOutput(ref);
    });
  }

  #historianBodyOwner(ref: SourceAck): string | undefined {
    if (ref.eventId[14] !== '8') return;
    for (const row of this.#db.prepare("SELECT job_id FROM capture_jobs WHERE consumer='historian' AND source_owner=?")
      .iterate(ref.binding.sessionId)) {
      const jobId = String(row.job_id);
      if (sourceEventId('historian-body', jobId) === ref.eventId) return jobId;
    }
  }

  #isCaptureOutput(ref: SourceAck): boolean {
    // The body address is reserved even before the publication row commits.
    if (this.#historianBodyOwner(ref)) return true;
    const steps = this.#db.prepare(`SELECT e.payload,e.hash FROM request_events e
      JOIN capture_work w ON w.run_id=e.run_id JOIN capture_jobs j ON j.job_id=w.job_id
      JOIN sessions s ON s.session_id=j.source_owner
      WHERE e.kind='capture/step@v1' AND e.source_event_id=? AND s.owner_id=? AND coalesce((SELECT project_id FROM capture_scope_resolutions sr WHERE sr.job_id=j.job_id),j.source_project_id) IS ?`)
      .all(ref.eventId, ref.binding.ownerId, ref.binding.projectId);
    if (steps.some(row => {
      check(sha256(String(row.payload)) === row.hash, 'capture-evidence-gap');
      return sameBinding(JSON.parse(String(row.payload)).source.binding, ref.binding);
    })) return true;
    // A verifier may have committed the tool append but not its step. The
    // address is reserved by the reply in that session, not by a copied ID.
    if (ref.eventId[14] === '8') {
      for (const row of this.#db.prepare(`SELECT * FROM request_events WHERE source_owner=?
        AND step_phase='verifier' AND step_kind='response' AND step_outcome='response'`).iterate(ref.binding.sessionId)) {
        const payload = JSON.parse(String(row.payload));
        check(sha256(String(row.payload)) === row.hash, 'capture-evidence-gap');
        checkRequestFacts(row, payload);
        const declaration = payload.source as SourceAck;
        if (!sameBinding(declaration.binding, ref.binding)) continue;
        const reply = JSON.parse(this.#archiveRef(declaration).text) as ModelReply;
        if (reply.calls.some(call => captureToolEventId(declaration.eventId, call.id) === ref.eventId)) return true;
      }
      return false;
    }
    if (steps.length) return false;
    // Before the step is recorded, a response uses its already-owned attempt identity.
    return !!this.#db.prepare(`SELECT 1 FROM request_attempts a
      JOIN capture_work w ON w.run_id=a.run_id JOIN capture_jobs j ON j.job_id=w.job_id
      JOIN sessions s ON s.session_id=j.source_owner
      JOIN request_runs r ON r.run_id=a.run_id JOIN execution_streams x ON x.stream_id=r.stream_id
      WHERE a.attempt_id=? AND s.owner_id=? AND x.project_id IS ? AND x.origin_host_id=?
        AND coalesce((SELECT project_id FROM capture_scope_resolutions sr WHERE sr.job_id=j.job_id),j.source_project_id) IS ?`)
      .get(ref.eventId, ref.binding.ownerId, ref.binding.projectId, ref.binding.hostId, ref.binding.projectId);
  }

  readCaptureOutput(lease: CaptureLease, ref: SourceAck): { text: string; role?: 'user' | 'assistant' | 'tool' } {
    return this.withActivity(lease.activity, () => {
      const runtime = this.captureRuntime(lease);
      check(runtime.runId, 'capture-run-unavailable');
      const ledger = this.requestStatus(lease.activity, runtime.runId);
      check(ledger.events.some(({ step }) => step && sameSourceAck(step.source, ref)), 'capture-output-not-recorded');
      return this.#archiveRef(ref);
    });
  }

  captureRuntime(lease: CaptureLease): { job: CaptureJob; budget: ProbeBudget; deadline: number; runId: string | null } {
    return this.withActivity(lease.activity, () => {
      const job = this.#captureLease(lease);
      const row = this.#db.prepare('SELECT * FROM capture_work WHERE job_id=?').get(job.jobId)!;
      return { job, budget: this.#captureWorkBudget(row), deadline: Number(row.deadline), runId: row.run_id as string | null };
    });
  }

  startCaptureRun(lease: CaptureLease, configHash: string): RequestRun {
    return this.withActivity(lease.activity, () => {
      const job = this.#captureLease(lease);
      check(/^[a-f0-9]{64}$/.test(configHash), 'invalid-capture-config');
      const row = this.#db.prepare('SELECT * FROM capture_work WHERE job_id=?').get(job.jobId)!;
      if (row.run_id !== null) {
        check(row.config_hash === configHash, 'capture-config-mismatch');
        this.#captureWorkBudget(row);
        return this.#requestRun(lease.activity, String(row.run_id));
      }
      const capture = this.#db.prepare('SELECT payload_hash FROM capture_jobs WHERE job_id=?').get(job.jobId)!;
      const run = this.authorizeRequestRun(lease.activity, randomUUID(), { budget: this.#captureWorkBudget(row),
        intent: { eventId: job.source.eventId, hash: String(capture.payload_hash) }, relatedRunId: null });
      this.#db.prepare('UPDATE capture_work SET run_id=?,config_hash=? WHERE job_id=?').run(run.runId, configHash, job.jobId);
      return run;
    });
  }

  recordCaptureStep(lease: CaptureLease, input: { phase: 'proposer' | 'verifier' | 'historian'; kind: 'response' | 'tool';
    source: SourceAck; attemptId: string; route: string; fallbackOrdinal: number; configHash: string; inputHash: string;
    outcome: 'response' | 'protocol' | 'temporary-unavailable'; callId?: string; failureClass?: string | null; responseHash?: string | null }): void {
    this.withActivity(lease.activity, () => {
      const job = this.#captureLease(lease, input.kind === 'tool');
      check(input.phase === (job.consumer === 'historian' ? 'historian' : job.stage === 'proposing' ? 'proposer' : 'verifier')
        && ['response','tool'].includes(input.kind) && ['response','protocol','temporary-unavailable'].includes(input.outcome)
        && Number.isSafeInteger(input.fallbackOrdinal) && input.fallbackOrdinal >= 0 && input.fallbackOrdinal <= 2
        && /^[a-f0-9]{64}$/.test(input.configHash) && /^[a-f0-9]{64}$/.test(input.inputHash), 'invalid-capture-step');
      const work = this.#db.prepare('SELECT run_id,config_hash FROM capture_work WHERE job_id=?').get(job.jobId)!;
      check(work.run_id && work.config_hash === input.configHash, 'capture-config-mismatch');
      const ledger = this.requestStatus(lease.activity, String(work.run_id));
      const attempt = ledger.attempts.find(item => item.attemptId === input.attemptId);
      check(attempt?.outcome === 'received', 'response-not-received');
      const assembly = ledger.assemblies.find(item => item.assemblyId === attempt.assemblyId)!;
      const route = this.#db.prepare('SELECT capture_phase,fallback_ordinal FROM request_assemblies WHERE assembly_id=?').get(assembly.assemblyId);
      check(input.route === assembly.route && input.inputHash === attempt.payloadHash
        && route?.capture_phase === input.phase && route.fallback_ordinal === input.fallbackOrdinal, 'capture-route-mismatch');
      check(this.#archiveRef(input.source).role === (input.kind === 'response' ? 'assistant' : 'tool'), 'capture-output-role-mismatch');
      check((input.failureClass == null || ['temporary-unavailable','timeout','rate-limit','protocol','permanent','structured-output'].includes(input.failureClass))
        && (input.responseHash == null || /^[a-f0-9]{64}$/.test(input.responseHash)), 'invalid-capture-transport');
      const callId = input.callId ?? null;
      check(callId === null || typeof callId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(callId), 'invalid-tool-call');
      check((input.kind === 'tool') === (callId !== null) && captureOutputId(input.attemptId, callId) === input.source.eventId,
        'capture-output-identity');
      if (input.kind === 'tool') {
        const declaration = ledger.events.find(e => e.step?.kind === 'response' && e.attemptId === input.attemptId)?.step;
        check(declaration && sameBinding(declaration.source.binding, input.source.binding), 'capture-output-identity');
      }
      const payload = JSON.stringify({ schema: 'capture/step@v1', runId: ledger.run.runId,
        jobId: job.jobId, phase: input.phase, kind: input.kind, source: input.source, attemptId: input.attemptId,
        route: input.route, fallbackOrdinal: input.fallbackOrdinal, configHash: input.configHash, inputHash: input.inputHash,
        outputHash: input.source.contentHash, outcome: input.outcome, callId, failureClass: input.failureClass ?? null,
        transportResponseHash: input.responseHash ?? null, ttftMs: null, cache: null,
        claimHeadEventId: assembly.claimHeadEventId ?? null,
        promptVersion: input.phase === 'historian' ? 'historian-prompts@1' : 'capture-prompts@2',
        schemaVersion: input.phase === 'historian' ? 'historian-output@1' : 'capture-output@2', adapterVersion: attempt.adapterVersion, modelVersion: 'unknown' });
      const prior = ledger.events.find(event => event.attemptId === input.attemptId && event.step?.callId === callId);
      if (prior) check(prior.payload === payload, 'capture-step-conflict');
      else this.#requestEvent(ledger.run.runId, 'capture/step@v1', input.attemptId, payload, lease.activity.id);
    });
  }

  #registerCaptureOwner(job: CaptureJob): Activity {
    return this.#transaction(() => {
      check(!ownerRecoveryReceipt(this.#db, 'job', job.jobId), 'recovered-stream-blocked');
      this.#ensureStream('job', job.jobId, job.source.eventId);
      return this.register({ kind: 'job', id: job.jobId, authorizationId: job.source.eventId });
    });
  }

  reconcileCaptureJob(activity: Activity, jobId: string): RequestStatus {
    const job = this.readCaptureJob(activity, jobId);
    const row = this.withActivity(activity, () => this.#db.prepare('SELECT run_id FROM capture_work WHERE job_id=?').get(jobId));
    check(row?.run_id, 'capture-run-unavailable');
    const holder = this.#registerCaptureOwner(job);
    let status = this.requestStatus(holder, String(row.run_id));
    for (const attempt of status.attempts) if (attempt.outcome === 'unknown-sent'
      && !status.events.some(event => event.kind === 'model/request-attempt-reconciled@v1' && event.attemptId === attempt.attemptId)) {
      status = this.reconcileRequestAttempt(holder, attempt.attemptId);
    }
    return status;
  }

  stopCapture(lease: CaptureLease, stage: 'complete' | 'blocked' | 'unknown', reason: string): CaptureJob {
    return this.withActivity(lease.activity, () => {
      const row = this.#db.prepare('SELECT * FROM capture_work WHERE job_id=?').get(lease.jobId);
      check(row && row.lease_token === lease.token && row.lease_activity === lease.activity.id
        && row.generation === lease.generation, 'capture-lease-stale');
      check(['complete','blocked','unknown'].includes(stage) && /^[a-z0-9-]{1,128}$/.test(reason), 'invalid-capture-result');
      // An abandoned step has no verdict to which its transient discoveries could belong.
      if (row.stage === 'comparing') this.#db.prepare('DELETE FROM capture_work_sources WHERE job_id=?').run(lease.jobId);
      this.#db.prepare('UPDATE capture_work SET stage=?,reason=?,lease_token=NULL,lease_activity=NULL WHERE job_id=?')
        .run(stage, reason, lease.jobId);
      if (row.run_id && stage !== 'unknown') this.sealRequestRun(lease.activity, String(row.run_id));
      return this.#captureJob(lease.jobId);
    });
  }

  #captureWorkBudget(row: Record<string, unknown>): ProbeBudget {
    check(row.budget !== null && row.budget_hash === sha256(String(row.budget)), 'capture-evidence-gap');
    const budget: ProbeBudget = {
      version: 'probe-budget@1', contextLimit: Number(row.context_limit), outputReserve: Number(row.output_reserve),
      safetyMargin: Number(row.safety_margin), maxModelAttempts: Number(row.max_model_attempts),
      maxToolCalls: Number(row.max_tool_calls), maxTotalTokens: Number(row.max_total_tokens),
      wallClockMs: Number(row.wall_clock_ms), toolTimeoutMs: Number(row.tool_timeout_ms),
    };
    validateBudget(budget);
    const saved = JSON.parse(String(row.budget));
    const keys = Object.keys(budget) as (keyof ProbeBudget)[];
    check(keys.every(key => budget[key] === saved?.[key]), 'capture-evidence-gap');
    if (row.run_id !== null) {
      const stream = this.#db.prepare("SELECT stream_id FROM execution_streams WHERE owner_kind='job' AND owner_id=?").get(String(row.job_id));
      check(stream, 'request-scope-mismatch');
      const run = this.#requestRun({ streamId: String(stream.stream_id) }, String(row.run_id));
      check(keys.every(key => budget[key] === run.budget[key]), 'capture-evidence-gap');
    }
    return budget;
  }

  #captureWorkSourceDigest(jobId: string, ordinal: number, sourceOwner: string, sourceEventId: string,
    unitId: string | null, startOffset: number, endOffset: number, refJson: string): string {
    return sha256(JSON.stringify([jobId, ordinal, sourceOwner, sourceEventId, unitId, startOffset, endOffset, refJson]));
  }

  #captureWorkExpandDigest(digest: string, offset: number, limit: number, excerptHash: string): string {
    return sha256(JSON.stringify(['expanded', digest, offset, limit, excerptHash]));
  }

  #captureAllowedRaw(lease: CaptureLease, job: CaptureJob): SourceAck[] {
    return this.#stepRawSources(job.range, this.captureComparison(lease));
  }

  #stepRawSources(range: SourceAck[], comparison: Pick<MemoryComparison, 'peer' | 'feedback'> | null): SourceAck[] {
    if (!comparison) return range;
    const allowed = [...range];
    for (const ref of [comparison.peer.source, ...comparison.feedback])
      if (!allowed.some(other => sameSourceAck(ref, other))) allowed.push(ref);
    return allowed;
  }

  #captureWorkSources(jobId: string, scope: MemoryScope, allowedRaw: readonly SourceAck[],
    projects: readonly string[] = localProjects(this.#binding), binding: Binding = this.#binding) {
    const rows = this.#db.prepare('SELECT * FROM capture_work_sources WHERE job_id=? ORDER BY ordinal').all(jobId);
    return rows.map((row, index) => {
      const ordinal = Number(row.ordinal), start = Number(row.start_offset), end = Number(row.end_offset);
      const unitId = row.unit_id === null ? null : String(row.unit_id);
      const refJson = String(row.ref_json);
      check(ordinal === index && this.#captureWorkSourceDigest(jobId, ordinal, String(row.source_owner),
        String(row.source_event_id), unitId, start, end, refJson) === row.digest, 'capture-evidence-gap');
      const ref = JSON.parse(refJson) as SourceAck;
      check(ref?.schema === 'cli-source-ack@1' && ref.binding?.sessionId === row.source_owner
        && ref.eventId === row.source_event_id, 'capture-evidence-gap');
      const points = Array.from(this.#archiveRef(ref).text);
      if (unitId !== null) {
        check(scope.kind === 'project', 'capture-evidence-gap');
        const { unit } = this.#sourceUnit(unitId, undefined, scope.id);
        check(unit.projectId === scope.id && sameSourceAck(unit.ref, ref)
          && start === unit.offset && end === unit.offset + unit.length && end <= points.length, 'capture-evidence-gap');
      } else {
        check(start === 0 && end === points.length
          && allowedRaw.some(allowed => sameSourceAck(allowed, ref)), 'capture-evidence-gap');
        this.#validateRawSource(ref, undefined, scope, projects, binding);
      }
      const expanded = row.expanded === 1;
      if (expanded) {
        check(row.expanded_offset !== null && row.expanded_limit !== null, 'capture-evidence-gap');
        const offset = Number(row.expanded_offset), limit = Number(row.expanded_limit);
        check(Number.isSafeInteger(offset) && offset >= start && offset < end
          && Number.isSafeInteger(limit) && limit > 0 && limit <= 4096, 'capture-evidence-gap');
        const slice = points.slice(offset, Math.min(offset + limit, end)).join('');
        check(this.#captureWorkExpandDigest(String(row.digest), offset, limit, sha256(slice)) === row.expanded_hash, 'capture-evidence-gap');
      }
      return { ordinal, ref, unitId, offset: start, end, expanded, digest: String(row.digest) };
    });
  }

  searchCaptureSources(lease: CaptureLease, query: string, cursor?: string): CaptureSourcePage {
    return this.withActivity(lease.activity, () => {
      const job = this.#captureLease(lease, true);
      check(['verifying','comparing'].includes(job.stage), 'capture-stage-mismatch');
      check(typeof query === 'string' && query.trim().length > 0 && Buffer.byteLength(query) <= 512, 'invalid-source-query');
      const terms = query.normalize('NFC').toLocaleLowerCase().trim().split(/\s+/u);
      const range = this.#captureAllowedRaw(lease, job);
      const raw: CaptureSourcePage['results'] = cursor ? [] : range.filter(ref => {
        const text = this.#archiveRef(ref).text.normalize('NFC').toLocaleLowerCase();
        return terms.some(term => text.includes(term));
      }).map(ref => { const points = Array.from(this.#archiveRef(ref).text);
        return { ref, preview: points.slice(0, 160).join(''), offset: 0, end: points.length }; });
      const published = this.searchSources(lease.activity, { query, limit: 16, byteBudget: 16384, ...(cursor ? { cursor } : {}) });
      const hits = [...raw];
      for (const hit of published.results) if (hit.kind !== 'proposal' && hit.projectId === job.scope.id) {
        const { unit, text } = this.#sourceUnit(hit.unitId);
        if (!hits.some(item => sameSourceAck(item.ref, unit.ref))) hits.push({ ref: unit.ref, unitId: unit.unitId,
          preview: Array.from(text).slice(0, 160).join(''), offset: unit.offset, end: unit.offset + unit.length });
      }
      const page: CaptureSourcePage = { status: published.status, results: hits.slice(0, 16),
        truncated: hits.length > 16 || published.truncated, nextCursor: published.nextCursor,
        coverage: { rawEvents: range.length, published: published.coverage } };
      this.#captureSourceBudget(job.jobId, Buffer.byteLength(JSON.stringify(page)));
      const existing = this.#captureWorkSources(job.jobId, job.scope, range);
      for (const hit of page.results) {
        if (existing.some(item => sameSourceAck(item.ref, hit.ref) && item.offset === hit.offset && item.end === hit.end)) continue;
        const ordinal = existing.length, unitId = hit.unitId ?? null, refJson = JSON.stringify(hit.ref);
        const digest = this.#captureWorkSourceDigest(job.jobId, ordinal, hit.ref.binding.sessionId, hit.ref.eventId, unitId, hit.offset, hit.end, refJson);
        this.#db.prepare(`INSERT INTO capture_work_sources
          (job_id,ordinal,source_owner,source_event_id,unit_id,start_offset,end_offset,expanded,expanded_offset,expanded_limit,ref_json,digest,expanded_hash)
          VALUES (?,?,?,?,?,?,?,0,NULL,NULL,?,?,NULL)`)
          .run(job.jobId, ordinal, hit.ref.binding.sessionId, hit.ref.eventId, unitId, hit.offset, hit.end, refJson, digest);
        existing.push({ ordinal, ref: hit.ref, unitId, offset: hit.offset, end: hit.end, expanded: false, digest });
      }
      return page;
    });
  }

  captureSourceReference(lease: CaptureLease, eventId: string): SourceAck {
    return this.withActivity(lease.activity, () => {
      const job = this.#captureLease(lease, true); uuid(eventId);
      const refs = this.#captureWorkSources(lease.jobId, job.scope, this.#captureAllowedRaw(lease, job));
      const hits = refs.filter(item => item.ref.eventId === eventId);
      check(hits.length > 0 && hits.every(item => sameSourceAck(item.ref, hits[0]!.ref)), 'verification-source-not-discovered');
      return structuredClone(hits[0]!.ref);
    });
  }

  expandCaptureSource(lease: CaptureLease, input: { ref: SourceAck; offset: number; limit: number }): SourceExcerpt {
    return this.withActivity(lease.activity, () => {
      const job = this.#captureLease(lease, true);
      check(['verifying','comparing'].includes(job.stage) && input && Object.keys(input).sort().join(',') === 'limit,offset,ref', 'invalid-source-request');
      const refs = this.#captureWorkSources(job.jobId, job.scope, this.#captureAllowedRaw(lease, job));
      const discovered = refs.find(item => sameSourceAck(item.ref, input.ref) && input.offset >= item.offset && input.offset < item.end);
      check(discovered, 'verification-source-not-discovered');
      check(Number.isSafeInteger(input.offset) && input.offset >= 0 && Number.isSafeInteger(input.limit)
        && input.limit > 0 && input.limit <= 4096, 'invalid-range');
      const points = Array.from(this.#archiveRef(input.ref).text);
      check(input.offset < points.length, 'invalid-range');
      const text = points.slice(input.offset, Math.min(input.offset + input.limit, discovered.end)).join('');
      const excerptHash = sha256(text);
      this.#captureSourceBudget(job.jobId, Buffer.byteLength(text));
      const expandedHash = this.#captureWorkExpandDigest(discovered.digest, input.offset, input.limit, excerptHash);
      this.#db.prepare('UPDATE capture_work_sources SET expanded=1,expanded_offset=?,expanded_limit=?,expanded_hash=? WHERE job_id=? AND ordinal=?')
        .run(input.offset, input.limit, expandedHash, job.jobId, discovered.ordinal);
      const end = Math.min(input.offset + input.limit, discovered.end, points.length);
      return { ref: structuredClone(input.ref), text, offset: input.offset, end, total: points.length,
        truncated: input.offset > 0 || end < points.length, excerptHash };
    });
  }

  #captureSourceBudget(jobId: string, bytes: number): void {
    const row = this.#db.prepare('SELECT * FROM capture_work WHERE job_id=?').get(jobId)!;
    this.#captureWorkBudget(row);
    check(Number(row.source_calls) < Number(row.max_tool_calls) && Number(row.source_bytes) + bytes <= Number(row.max_total_tokens), 'capture-source-budget');
    this.#db.prepare('UPDATE capture_work SET source_calls=source_calls+1,source_bytes=source_bytes+? WHERE job_id=?').run(bytes, jobId);
  }

  #captureVerificationEvidence(lease: CaptureLease, job: CaptureJob, result: CaptureVerification, prefix: 'verifier' | 'comparison') {
    check(result && Object.keys(result).every(key => ['result','evidence','reason'].includes(key))
      && ['pass','block','evidence-gap'].includes(result.result) && Array.isArray(result.evidence)
      && result.evidence.length <= 16, 'invalid-verification');
    const expanded = this.#captureWorkSources(job.jobId, job.scope, this.#captureAllowedRaw(lease, job)).filter(item => item.expanded);
    check(result.evidence.every(ref => expanded.some(actual => sameSourceAck(ref, actual.ref)))
      && (result.result !== 'pass' || result.evidence.length > 0), 'verification-independent-evidence-required');
    const reason = result.result === 'pass' ? null : result.reason ?? prefix + '-' + result.result;
    check(reason === null || typeof reason === 'string' && /^[a-z0-9-]{1,128}$/.test(reason), 'invalid-verification-reason');
    const sourceUnits = [...new Set(expanded.filter(item => item.unitId !== null && result.evidence.some(ref => sameSourceAck(ref, item.ref)))
      .map(item => item.unitId!))];
    return { reason, sourceUnits };
  }

  completeCaptureVerification(lease: CaptureLease, result: CaptureVerification): CaptureJob {
    return this.withActivity(lease.activity, () => {
      const job = this.#captureLease(lease, true);
      if (job.stage === 'comparing') return this.#completeMemoryComparison(lease, result);
      check(job.stage === 'verifying' && job.record, 'capture-stage-mismatch');
      const { reason: reportedReason, sourceUnits } = this.#captureVerificationEvidence(lease, job, result, 'verifier');
      let verdict = result.result;
      let reason = reportedReason;
      if (verdict === 'pass') {
        const roles = result.evidence.map(ref => this.#archiveRef(ref).role);
        if (['preference','decision'].includes(job.record.type) && !roles.includes('user')) reason = 'owner-evidence-required';
        const { row: jobRow } = this.#readCaptureJobMetadata(job.jobId, this.#binding);
        if (jobRow.lane === 'reverification' && job.range.some(ref => !result.evidence.some(actual => sameSourceAck(ref, actual))))
          reason = 'reverification-evidence-required';
        this.#verifyAgentIndex();
        const boundaryRunId = jobRow.boundary_run_id === null ? null : String(jobRow.boundary_run_id);
        let completed = false;
        let observed = false;
        if (job.record.type === 'episode' && boundaryRunId !== null) {
          const runRow = this.#db.prepare(`SELECT r.run_id,r.stream_id FROM request_runs r
            JOIN execution_streams s ON s.stream_id=r.stream_id
            WHERE r.run_id=? AND r.redacted=0 AND s.principal_id=? AND (s.project_id=? OR s.project_id IS NULL)`)
            .get(boundaryRunId, this.#binding.ownerId, this.#binding.projectId);
          if (runRow) {
            const ledger = this.#readRequestLedger(this.#requestRun({ streamId: String(runRow.stream_id) }, boundaryRunId));
            const agentState = this.#readAgentLedger(ledger);
            const hasGap = ledger.events.some(event => event.kind === 'run-recovery-gap');
            const hasUnknownTool = Boolean(this.#db.prepare(`SELECT 1 FROM request_events
              WHERE run_id=? AND kind='agent/event@v1' AND agent_kind='tool-result' AND tool_outcome='unknown' LIMIT 1`)
              .get(boundaryRunId));
            const typedCompleted = Boolean(this.#db.prepare(`SELECT 1 FROM request_events t
              JOIN request_events e ON e.run_id=t.run_id AND e.seq<t.seq AND e.response_stop='end'
              JOIN request_attempts a ON a.run_id=e.run_id AND a.attempt_id=e.attempt_id AND a.outcome='received'
              WHERE t.run_id=? AND t.agent_terminal='completed' AND e.attempt_id=?`)
              .get(boundaryRunId, agentState.responses.at(-1)?.attemptId ?? null));
            completed = typedCompleted && agentState.terminal === 'completed' && !hasGap && !hasUnknownTool;
            observed = result.evidence.some(ref => this.#db.prepare(`SELECT e.* FROM request_events e
              WHERE e.run_id=? AND e.kind='agent/event@v1'
                AND e.agent_kind='tool-result' AND e.tool_outcome='success'
                AND e.source_event_id=? AND e.source_owner=?`)
              .all(boundaryRunId, ref.eventId, ref.binding.sessionId).some(row => {
                check(sha256(String(row.payload)) === row.hash, 'capture-evidence-gap');
                return sameSourceAck(JSON.parse(String(row.payload)).event.result.source, ref);
              }));
          }
        }
        const fileObservation = result.evidence.some(ref => this.#db.prepare(`SELECT e.* FROM request_events e
          JOIN request_runs r ON r.run_id=e.run_id JOIN execution_streams s ON s.stream_id=r.stream_id
          WHERE s.principal_id=? AND s.project_id=? AND r.redacted=0 AND e.kind='agent/event@v1'
            AND e.agent_kind='tool-result' AND e.tool_outcome='success' AND e.file_observed=1
            AND e.source_event_id=? AND e.source_owner=?`)
          .all(this.#binding.ownerId, this.#binding.projectId, ref.eventId, ref.binding.sessionId).some(row => {
            check(sha256(String(row.payload)) === row.hash, 'capture-evidence-gap');
            const tool = JSON.parse(String(row.payload)).event.result;
            return sameSourceAck(tool.source, ref);
          }));
        if (job.record.type === 'fact' && !fileObservation) reason = 'objective-fact-authority-required';
        if (job.record.type === 'episode' && !(completed && observed)) reason = 'task-outcome-required';
        if (reason) verdict = 'evidence-gap';
      }
      const current = job.record;
      const runId = this.#saveVerification(current, verdict, result.evidence, 'independent-verifier@1', reason, sourceUnits);
      const after = this.#withMemoryHash({ ...current, verificationRunId: runId,
        lifecycle: verdict === 'block' && current.lifecycle !== 'tombstoned' ? 'rejected'
          : verdict === 'pass' && current.lifecycle === 'active' ? 'candidate' : current.lifecycle,
        verification: verdict === 'pass' ? 'verified' : 'unverified', headEventId: randomUUID() });
      this.#appendMemoryEvent(current, after, 'verify', current.source.eventId,
        { runId, result: verdict, evidence: result.evidence, lane: 'normal-capture', jobId: job.jobId,
          ...(sourceUnits.length ? { sourceUnits } : {}) },
        this.#requestDigest('verify', current, { jobId: job.jobId, verdict, evidence: result.evidence, sourceUnits }));
      this.#db.prepare(`UPDATE capture_work SET stage=?,reason=?,expected_head_id=?,lease_token=NULL,lease_activity=NULL WHERE job_id=?`)
        .run(verdict === 'pass' ? 'complete' : 'blocked', reason, after.headEventId, job.jobId);
      return this.#captureJob(job.jobId);
    });
  }

  queueOwnerCapture(activity: Activity, input: SourceAck, noActiveProject = false): { jobId: string; stage: CaptureJob['stage']; reason: string | null } {
    return this.withActivity(activity, () => {
      check(typeof noActiveProject === 'boolean' && input?.binding && this.#ownerSourceBinding(input), 'source-scope-mismatch');
      this.#validateRawSource(input);
      const owner = this.#archiveRef(input);
      check(owner.role === 'user', 'memory-owner-source-required');
      check(isUntypedRemember(owner.text), 'memory-statement-not-explicit');
      const existing = this.#db.prepare("SELECT * FROM capture_jobs WHERE source_owner=? AND source_event_id=? AND consumer='memory'")
        .get(input.binding.sessionId, input.eventId);
      if (existing) {
        const payload = JSON.parse(String(existing.payload));
        check(sha256(String(existing.payload)) === existing.payload_hash && payload.schema === 'capture-job@1'
          && JSON.stringify(payload.source) === JSON.stringify(input) && existing.status === 'pending'
          && payload.reason === 'memory-type-required', 'capture-evidence-gap');
        const status = this.#captureJob(String(existing.job_id));
        return { jobId: status.jobId, stage: status.stage, reason: status.reason };
      }
      const scope: MemoryScope = noActiveProject || input.binding.projectId === null ? { kind: 'session', id: this.#binding.sessionId, resolved: false }
        : localScope(this.#binding);
      this.#validateScope(scope);
      const jobId = this.#issueOwner('job');
      // No guessed type, claim or verified memory: the normal lane owns extraction from this durable job.
      const payload = JSON.stringify({ schema: 'capture-job@1', source: input, range: [input], scope,
        ownerId: this.#binding.ownerId, recordId: null, lane: 'owner-untyped', reason: 'memory-type-required' });
      this.#insertCaptureJob(jobId, input, null, 'pending', payload);
      return { jobId, stage: 'pending', reason: 'memory-type-required' };
    });
  }

  readMemoryProposal(activity: Activity, ref: SourceAck): OwnerMemoryStatement | null {
    return this.withActivity(activity, () => {
      this.#validateRawSource(ref);
      return this.#memoryProposal(ref);
    });
  }

  #memoryProposal(ref: SourceAck): OwnerMemoryStatement | null {
    const raw = this.#archiveRef(ref);
    check(raw.role === 'assistant', 'memory-proposal-role-required');
    const response = this.#db.prepare(`SELECT r.run_id,r.stream_id FROM request_events e JOIN request_runs r ON r.run_id=e.run_id
      WHERE e.agent_kind='response' AND e.source_event_id=? AND e.source_owner=?`).get(ref.eventId, ref.binding.sessionId);
    if (!response) return parseMemoryProposal(raw.text);
    const ledger = this.#readRequestLedger(this.#requestRun({ streamId: String(response.stream_id) }, String(response.run_id)));
    check(this.#readAgentLedger(ledger).responses.some(item => sameSourceAck(item.source, ref)), 'source-evidence-gap');
    return parseMemoryProposal((JSON.parse(raw.text) as { text: string }).text);
  }

  rememberMemory(activity: Activity, request: RememberRequest): RememberResult {
    return this.withActivity(activity, () => {
      check(request && typeof request === 'object' && Object.keys(request).every(key => ['input', 'hostInfo', 'noActiveProject'].includes(key))
        && ['durable', 'unavailable'].includes(request.hostInfo)
        && (request.noActiveProject === undefined || request.noActiveProject === true), 'invalid-remember-request');
      let { input } = request;
      check(input && typeof input === 'object' && input.binding && this.#ownerSourceBinding(input), 'source-scope-mismatch');
      this.#validateRawSource(input);
      const owner = this.#archiveRef(input);
      check(owner.role === 'user', 'memory-owner-source-required');
      let statement: OwnerMemoryStatement | null = parseOwnerStatement(owner.text);
      let range: SourceAck[] = [input];
      if (!statement) {
        const agreement = parseOwnerAgreement(owner.text);
        check(agreement, 'memory-statement-not-explicit');
        const proposal = agreement.proposal;
        check(proposal.binding && this.#ownerSourceBinding(proposal) && proposal.eventId !== input.eventId, 'memory-proposal-scope-mismatch');
        this.#validateRawSource(proposal);
        statement = this.#memoryProposal(proposal);
        check(statement, 'memory-proposal-not-explicit');
        if (agreement.input) {
          const original = this.#sourceAcknowledgement(this.#binding, agreement.input.eventId);
          check(original && original.locator === agreement.input.locator && this.#ownerSourceBinding(original)
            && original.eventId !== input.eventId && original.eventId !== proposal.eventId, 'memory-agreement-evidence-gap');
          this.#validateRawSource(original);
          const source = this.#archiveRef(original);
          check(source.role === 'user' && source.text === agreement.text, 'memory-agreement-evidence-gap');
          input = original;
        }
        range = [proposal, input];
      }
      const scope: MemoryScope = request.noActiveProject || input.binding.projectId === null
        ? { kind: 'session', id: this.#binding.sessionId, resolved: false }
        : localScope(this.#binding);
      this.#validateScope(scope);
      const existing = this.#db.prepare("SELECT job_id,record_id,lane FROM capture_jobs WHERE source_owner=? AND source_event_id=? AND consumer='memory'")
        .get(input.binding.sessionId, input.eventId);
      let record: MemoryRecord;
      if (existing) {
        const { payload: job } = this.#readCaptureJobMetadata(String(existing.job_id), input.binding);
        check(job.recordId === existing.record_id, 'capture-evidence-gap');
        check(existing.lane === 'owner-fast-lane' && JSON.stringify(job.range) === JSON.stringify(range), 'identity-conflict');
        // Identity is the captured claim; a later correct/revise legitimately changes the current content.
        const captured = this.#capturedSnapshot(String(existing.record_id));
        check(captured.content === statement.content && captured.type === statement.type, 'identity-conflict');
        record = this.#readMemoryUnsafe(String(existing.record_id));
      } else {
        const claimKey = statement.content.normalize('NFC');
        const corroborated = this.#corroboratedRecord(input);
        if (corroborated) {
          return this.#rememberResult('no_op', corroborated, range, corroborated.lifecycle === 'active' ? 'claim-already-active' : 'later-memory-change');
        }
        const duplicate = this.#activeClaim(claimKey, statement, scope, null);
        if (duplicate) {
          this.#assertStreamNotRecovered(activity.streamId);
          this.#corroborate(duplicate, range); // Ticket 08 §10: new evidence for the same claim only appends provenance.
          return this.#rememberResult('no_op', duplicate, range, 'claim-already-active');
        }
        const suppressed = this.#suppressed(claimKey, range, scope, []);
        if (suppressed) return this.#rememberResult('no_op', suppressed, range, 'memory-suppressed');
        this.#assertStreamNotRecovered(activity.streamId);
        record = this.#withMemoryHash({ schema: 'memory-record@1', recordId: randomUUID(), revisionId: randomUUID(), revision: 1,
          claimKey, content: statement.content, contentHash: sha256(statement.content), type: statement.type,
          lifecycle: 'candidate', verification: 'unverified', scope, appliesTo: [], source: structuredClone(input),
          validFrom: null, validUntil: null, conflictSetId: null, verificationRunId: null, headEventId: randomUUID() });
        this.#insertCandidate(record, { lane: 'owner-fast-lane', range },
          this.#requestDigest('remember-capture', null, { input, statement, range }), range.slice(0, -1));
      }
      return this.#finishOwnerCapture(activity, record, range, request.hostInfo, existing ? String(existing.job_id) : null);
    });
  }

  #finishOwnerCapture(activity: Activity, record: MemoryRecord, range: SourceAck[], hostInfo: RememberRequest['hostInfo'], jobId: string | null): RememberResult {
    // Only the fast lane's own continuation heads may resume; any later event (rollback, correct,
    // forget, conflict, another lane) is the owner's current state and a replay must not undo it.
    const head = this.#fastLaneHead(record);
    if (!head) return this.#rememberResult('no_op', record, range, 'later-memory-change');
    if (head === 'activate') return this.#rememberResult('no_op', record, range, null);
    if (!record.scope.resolved) return this.#rememberResult('blocked', record, range, 'scope-unresolved');
    if (record.verification === 'unverified') {
      const prior = record.verificationRunId ? this.#verificationOf(record) : null;
      if (prior?.verifier === 'owner-fast-lane@1') return this.#rememberResult('blocked', record, range, prior.reason);
    }
    if (record.verification === 'verified' && hostInfo !== 'durable')
      return this.#rememberResult('blocked', record, range, 'host-info-unavailable');
    this.#assertStreamNotRecovered(activity.streamId);
    check(!jobId || !this.#requestRecoveryStatus('job', jobId).recovery, 'recovered-stream-blocked');
    if (record.verification === 'unverified') {
      const ambiguous = this.#suppressionPeers(range, record.scope, record.appliesTo).length > 0;
      const reason = ambiguous ? 'suppression-identity-evidence-gap'
        : record.type === 'fact' ? 'objective-fact-authority-required' : null;
      const result = reason ? 'evidence-gap' : 'pass';
      const runId = this.#saveVerification(record, result, range, 'owner-fast-lane@1', reason);
      const verified = this.#withMemoryHash({ ...record, verificationRunId: runId,
        verification: result === 'pass' ? 'verified' : 'unverified', headEventId: randomUUID() });
      this.#appendMemoryEvent(record, verified, 'verify', record.source.eventId,
        { runId, result, evidence: structuredClone(range), verifier: 'owner-fast-lane@1', reason, lane: 'owner-fast-lane' },
        this.#requestDigest('remember-verify', record, { runId }));
      record = verified;
      if (result !== 'pass') return this.#rememberResult('blocked', record, range, reason);
    }
    if (hostInfo !== 'durable') return this.#rememberResult('blocked', record, range, 'host-info-unavailable');
    if (this.#suppressed(record.claimKey, this.#memorySources(record), record.scope, record.appliesTo)) {
      return this.#rememberResult('blocked', record, range, 'memory-suppressed');
    }
    if (this.#suppressionPeers(this.#memorySources(record), record.scope, record.appliesTo).length) {
      return this.#rememberResult('blocked', record, range, 'suppression-identity-evidence-gap');
    }
    if (this.#activeClaim(record.claimKey, { type: record.type as OwnerMemoryStatement['type'], content: record.content }, record.scope, record.recordId)) {
      return this.#rememberResult('blocked', record, range, 'claim-already-active');
    }
    const active = this.#withMemoryHash({ ...record, lifecycle: 'active', headEventId: randomUUID() });
    this.#eligible(active);
    this.#appendMemoryEvent(record, active, 'activate', record.source.eventId, { automatic: true, lane: 'owner-fast-lane' },
      this.#requestDigest('remember-activate', record, { recordId: record.recordId }));
    return this.#rememberResult('activated', active, range, null);
  }

  inspectMemory(activity: Activity, recordId: string) {
    return this.withActivity(activity, () => ({
      record: this.#readMemoryUnsafe(recordId),
      history: this.#db.prepare('SELECT event_id,seq,kind,payload,payload_hash FROM memory_events WHERE record_id=? ORDER BY seq').all(recordId)
        .map(row => ({ eventId: String(row.event_id), seq: Number(row.seq), kind: String(row.kind), payload: String(row.payload), digest: String(row.payload_hash) })),
    }));
  }

  inspectMemoryPresentation(activity: Activity, recordIds: string[]): MemoryPresentation {
    return this.withActivity(activity, () => {
      check(Array.isArray(recordIds) && recordIds.length > 0 && recordIds.length <= 32
        && new Set(recordIds).size === recordIds.length, 'invalid-presentation-targets');
      const targets = recordIds.map(id => this.readMemory(activity, id));
      return this.#savePresentation(activity, { kind: 'inspect', targets, operationId: null, originatingPresentationId: null,
        supersedesOperationId: null, input: null, content: null, batchId: null, eventIds: [], updateEventIds: [], batchPayload: null, batchDigest: null });
    });
  }

  previewMemoryOperation(activity: Activity, inspectToken: string, change: MemoryChange): MemoryPresentation {
    return this.withActivity(activity, () => {
      const inspect = this.readMemoryPresentation(activity, inspectToken);
      check(inspect.kind === 'inspect' && inspect.epoch === activity.epoch, 'invalid-presentation-identity');
      const targets = inspect.targets.map(target => this.#assertMemoryExpected(target.recordId, target));
      check(change && ['correct','forget','restore','rollback'].includes(change.kind), 'invalid-memory-operation');
      const keys = change.kind === 'correct' ? ['kind','input','content'] : change.kind === 'rollback' ? ['kind','batchId','eventIds'] : ['kind'];
      check(Object.keys(change).every(key => keys.includes(key)), 'invalid-memory-operation');
      let batch: ActivationBatch | null = null;
      if (change.kind === 'correct') {
        check(targets.length === 1 && targets[0]!.lifecycle !== 'tombstoned', 'tombstoned-not-actionable');
        check(typeof change.content === 'string' && Buffer.byteLength(change.content) <= 65536, 'invalid-memory-content');
        this.#validateRawSource(change.input, undefined, targets[0]!.scope);
      } else if (change.kind === 'rollback') {
        batch = this.#readActivationBatch(change.batchId);
        check(Array.isArray(change.eventIds) && change.eventIds.length === targets.length
          && new Set(change.eventIds).size === change.eventIds.length, 'invalid-batch-selection');
        for (const [index, target] of targets.entries()) {
          const event = batch.events.find(event => event.eventId === change.eventIds[index]);
          check(event && event.recordId === target.recordId, 'invalid-batch-selection');
          this.#assertRollbackTarget(target, event.eventId);
        }
      } else {
        for (const target of targets) {
          check(target.lifecycle === (change.kind === 'forget' ? 'active' : 'tombstoned'), 'memory-not-actionable');
          if (change.kind === 'restore') this.#eligible(target);
        }
      }
      const previous = this.#db.prepare("SELECT p.token FROM pending_operations o JOIN host_presentations p ON p.presentation_id=o.presentation_id WHERE o.session_id=? AND o.state='pending'")
        .get(this.#binding.sessionId);
      const old = previous ? this.readMemoryPresentation(activity, String(previous.token)) : null;
      if (old) this.#settleOperation(old, 'superseded', [], [], 'new-preview');
      const presentation = this.#savePresentation(activity, { kind: change.kind, targets, operationId: randomUUID(),
        originatingPresentationId: inspect.presentationId, supersedesOperationId: old?.operationId ?? null,
        input: change.kind === 'correct' ? change.input : null, content: change.kind === 'correct' ? change.content : null,
        batchId: batch?.batchId ?? null, batchPayload: batch?.payload ?? null, batchDigest: batch?.digest ?? null,
        eventIds: change.kind === 'rollback' ? change.eventIds : [], updateEventIds: targets.map(() => randomUUID()) });
      this.#db.prepare("INSERT INTO pending_operations (operation_id,session_id,presentation_id,state,result,result_hash,presentation_hash) VALUES (?,?,?,'pending',NULL,NULL,?)")
        .run(presentation.operationId!, presentation.sessionId, presentation.presentationId, presentation.hash);
      return presentation;
    });
  }

  #savePresentation(activity: Activity,
    body: Pick<MemoryPresentation, 'kind' | 'targets' | 'operationId' | 'originatingPresentationId' | 'supersedesOperationId'
      | 'input' | 'content' | 'batchId' | 'batchPayload' | 'batchDigest' | 'eventIds' | 'updateEventIds'>): MemoryPresentation {
    const ordinal = Number(this.#db.prepare('SELECT COALESCE(MAX(ordinal),0)+1 AS n FROM host_presentations WHERE session_id=?').get(this.#binding.sessionId)!.n);
    const snapshot: Omit<MemoryPresentation, 'hash'> = { schema: 'memory-presentation@1', presentationId: randomUUID(), token: randomUUID(),
      sessionId: this.#binding.sessionId, branchId: this.#binding.branchId, epoch: activity.epoch, ordinal, ...structuredClone(body) };
    const payload = JSON.stringify(snapshot);
    const hash = sha256(payload);
    this.#db.prepare(`INSERT INTO host_presentations
      (presentation_id,session_id,branch_id,ordinal,epoch,token,kind,operation_id,originating_id,supersedes_operation_id,batch_id,batch_digest,payload,payload_hash)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(snapshot.presentationId, snapshot.sessionId, snapshot.branchId, ordinal, snapshot.epoch, snapshot.token, snapshot.kind,
        snapshot.operationId, snapshot.originatingPresentationId, snapshot.supersedesOperationId, snapshot.batchId, snapshot.batchDigest, payload, hash);
    for (const [index, target] of snapshot.targets.entries()) {
      this.#db.prepare('INSERT INTO presentation_targets VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(snapshot.presentationId, index, target.recordId, target.revisionId, target.headEventId, target.lifecycle, target.verification,
          target.scope.kind, target.scope.id, snapshot.eventIds[index] ?? null, this.#snapshotBytes(target), target.hash, snapshot.updateEventIds[index] ?? null);
    }
    return { ...snapshot, hash };
  }

  readMemoryPresentation(activity: Activity, token: string): MemoryPresentation {
    return this.withActivity(activity, () => this.#readMemoryPresentation(token));
  }

  #readMemoryPresentation(token: string, binding: Binding = this.#binding): MemoryPresentation {
    const row = this.#db.prepare('SELECT * FROM host_presentations WHERE token=? AND session_id=? AND branch_id=?')
      .get(token, binding.sessionId, binding.branchId);
    check(row && sha256(String(row.payload)) === row.payload_hash, 'invalid-presentation-identity');
    const value = JSON.parse(String(row.payload)) as Omit<MemoryPresentation, 'hash'>;
    check(value.schema === 'memory-presentation@1' && value.presentationId === row.presentation_id && value.token === row.token
      && value.sessionId === row.session_id && value.branchId === row.branch_id && value.epoch === row.epoch && value.ordinal === row.ordinal
      && value.kind === row.kind && value.operationId === row.operation_id && value.originatingPresentationId === row.originating_id
      && value.supersedesOperationId === row.supersedes_operation_id && value.batchId === row.batch_id && value.batchDigest === row.batch_digest
      && Array.isArray(value.eventIds) && Array.isArray(value.updateEventIds)
      && value.updateEventIds.length === (value.kind === 'inspect' ? 0 : value.targets.length)
      && value.eventIds.length === (value.kind === 'rollback' ? value.targets.length : 0)
      && (value.kind === 'correct' ? typeof value.content === 'string' && value.input !== null && value.targets.length === 1
        : value.content === null && value.input === null),
    'presentation-evidence-gap');
    if (value.operationId) {
      const operation = this.#db.prepare('SELECT presentation_hash FROM pending_operations WHERE operation_id=? AND presentation_id=?')
        .get(value.operationId, value.presentationId);
      check(operation?.presentation_hash === row.payload_hash, 'presentation-evidence-gap');
    }
    const targets = this.#db.prepare('SELECT * FROM presentation_targets WHERE presentation_id=? ORDER BY ordinal').all(value.presentationId);
    check(targets.length === value.targets.length && targets.length > 0, 'presentation-evidence-gap');
    for (const [index, target] of value.targets.entries()) {
      const stored = targets[index]!;
      if (value.kind !== 'inspect') uuid(value.updateEventIds[index]!);
      check(stored.ordinal === index && stored.record_id === target.recordId && stored.revision_id === target.revisionId
        && stored.head_event_id === target.headEventId && stored.lifecycle === target.lifecycle && stored.verification === target.verification
        && stored.scope_kind === target.scope.kind && stored.scope_id === target.scope.id
        && stored.selected_event_id === (value.eventIds[index] ?? null) && stored.update_event_id === (value.updateEventIds[index] ?? null)
        && stored.snapshot === this.#snapshotBytes(target)
        && stored.snapshot_hash === target.hash && target.hash === sha256(String(stored.snapshot)), 'presentation-evidence-gap');
      if (value.kind !== 'rollback') {
        const event = this.#db.prepare('SELECT after_snapshot FROM memory_events WHERE event_id=? AND record_id=?').get(target.headEventId, target.recordId);
        check(event?.after_snapshot === stored.snapshot, 'presentation-evidence-gap');
      }
    }
    if (value.batchId) {
      // Read the immutable presentation independently of later canonical damage. Commit
      // revalidates the live batch inside its transaction and durably settles stale selections.
      check(typeof value.batchPayload === 'string' && sha256(value.batchPayload) === value.batchDigest, 'batch-evidence-gap');
      const batch = JSON.parse(value.batchPayload);
      check(batch.schema === 'activation-batch@1' && batch.batchId === value.batchId
        && batch.ownerId === binding.ownerId && Array.isArray(batch.events) && batch.events.length > 0
        && new Set(value.eventIds).size === value.eventIds.length && new Set(value.targets.map(target => target.recordId)).size === value.targets.length
        && value.eventIds.every((eventId, index) => batch.events.some((event: { eventId: string; recordId: string }) =>
          event.eventId === eventId && event.recordId === value.targets[index]!.recordId)), 'batch-evidence-gap');
    }
    return { ...value, hash: String(row.payload_hash) };
  }

  // Durable output acknowledgement only. The synthetic driver supplies it after
  // output; a production Host must establish real input authority before commit.
  acknowledgeMemoryPresentation(activity: Activity, token: string, digest: string): void {
    this.withActivity(activity, () => {
      const presentation = this.readMemoryPresentation(activity, token);
      check(presentation.hash === digest && presentation.epoch === activity.epoch, 'invalid-presentation-identity');
      this.#db.prepare('UPDATE host_presentations SET acknowledged=1 WHERE presentation_id=?').run(presentation.presentationId);
    });
  }

  memoryOperationStatus(activity: Activity, token: string): MemoryOperationResult {
    return this.withActivity(activity, () => {
      const row = this.#db.prepare(`SELECT o.* FROM pending_operations o JOIN host_presentations p ON p.presentation_id=o.presentation_id
        WHERE p.token=? AND p.session_id=? AND p.branch_id=?`).get(token, this.#binding.sessionId, this.#binding.branchId);
      if (!row) return { status: 'invalid_identity', operationId: null, receiptIds: [], expected: [], current: [], reason: 'unknown-token' };
      const result = this.#readMemoryOperation(row, this.readMemoryPresentation(activity, token));
      for (const id of result.receiptIds) this.readOwnerReceipt(activity, id);
      return result;
    });
  }

  #readMemoryOperation(row: Record<string, unknown>, presentation: MemoryPresentation): MemoryOperationResult {
    check(row.operation_id === presentation.operationId && row.presentation_id === presentation.presentationId
      && row.session_id === presentation.sessionId && row.presentation_hash === presentation.hash, 'operation-evidence-gap');
    if (row.state === 'pending') return { status: 'pending', operationId: presentation.operationId,
      receiptIds: [], expected: presentation.targets, current: [], reason: null };
    check(sha256(String(row.result)) === row.result_hash, 'operation-evidence-gap');
    const result = JSON.parse(String(row.result)) as MemoryOperationResult;
    check(result.status === row.state && result.operationId === row.operation_id
      && JSON.stringify(result.expected) === JSON.stringify(presentation.targets), 'operation-evidence-gap');
    const receipts = this.#db.prepare('SELECT receipt_id FROM memory_events WHERE operation_id=? ORDER BY origin_seq').all(result.operationId!);
    check(JSON.stringify(result.receiptIds) === JSON.stringify(receipts.map(event => event.receipt_id)), 'operation-evidence-gap');
    return result;
  }

  registerCorrectionDelivery(activity: Activity, token: string) {
    return this.withActivity(activity, () => {
      const presentation = this.readMemoryPresentation(activity, token);
      check(isLiveMemoryOperation(presentation.kind) && presentation.operationId, 'correction-token-required');
      this.#db.prepare('INSERT OR IGNORE INTO host_operation_delivery(operation_id,summary_event_id) VALUES (?,?)')
        .run(presentation.operationId, sourceEventId('correction-summary', presentation.operationId));
      return this.correctionDelivery(activity, token);
    });
  }

  correctionDelivery(activity: Activity, token: string) {
    return this.withActivity(activity, () => this.#readCorrectionDelivery(this.readMemoryPresentation(activity, token)));
  }

  #readCorrectionDelivery(presentation: MemoryPresentation, binding: Binding = this.#binding) {
    const row = this.#db.prepare('SELECT * FROM host_operation_delivery WHERE operation_id=?').get(presentation.operationId!);
    check(row, 'operation-delivery-missing');
    check(row.summary_event_id === sourceEventId('correction-summary', presentation.operationId!), 'operation-delivery-evidence-gap');
    const source = (field: 'approval' | 'model'): SourceAck | null => {
      if (row[`${field}_source`] === null) return null;
      const payload = String(row[`${field}_source`]);
      check(sha256(payload) === row[`${field}_hash`], 'operation-delivery-evidence-gap');
      const ref = JSON.parse(payload) as SourceAck;
      check(sameBinding({ ...ref.binding, projectId: binding.projectId }, binding)
        && (ref.binding.projectId === null || ref.binding.projectId === binding.projectId), 'operation-delivery-evidence-gap');
      if (field === 'approval') this.#validateRawSource(ref, undefined, { kind: 'session', id: binding.sessionId, resolved: false }, localProjects(binding), binding);
      else this.#archiveRef(ref);
      return ref;
    };
    return { operationId: presentation.operationId!, summaryEventId: String(row.summary_event_id),
      ownerDelivered: row.owner_ack === 1, approval: source('approval'), model: source('model') };
  }

  recordCorrectionApproval(activity: Activity, token: string, input: SourceAck): void {
    this.withActivity(activity, () => {
      const presentation = this.readMemoryPresentation(activity, token);
      this.#validateRawSource(input);
      const raw = this.#archiveRef(input);
      const command = parseCorrectionCommand(raw.text);
      check(raw.role === 'user' && sameBinding(input.binding, this.#binding)
        && matchesMemoryApproval(command, presentation), 'correction-approval-mismatch');
      const delivery = this.correctionDelivery(activity, token);
      check(!delivery.approval && this.memoryOperationStatus(activity, token).status === 'pending', 'operation-already-settled');
      const payload = JSON.stringify(input);
      this.#db.prepare('UPDATE host_operation_delivery SET approval_source=?,approval_hash=? WHERE operation_id=?')
        .run(payload, sha256(payload), presentation.operationId!);
    });
  }

  acknowledgeCorrectionOwner(activity: Activity, token: string): void {
    this.withActivity(activity, () => {
      const result = this.memoryOperationStatus(activity, token);
      check(result.operationId && result.status !== 'pending' && result.status !== 'invalid_identity', 'operation-not-settled');
      this.#db.prepare('UPDATE host_operation_delivery SET owner_ack=1 WHERE operation_id=?').run(result.operationId);
    });
  }

  correctionVerificationQueued(activity: Activity, token: string): boolean {
    return this.withActivity(activity, () => {
      const presentation = this.readMemoryPresentation(activity, token);
      const result = this.memoryOperationStatus(activity, token);
      if (presentation.kind !== 'correct' || result.status !== 'committed') return false;
      const job = this.#db.prepare("SELECT lane,target_record_id,expected_head_id,payload,payload_hash FROM capture_jobs WHERE source_owner=? AND source_event_id=? AND consumer='memory'")
        .get(presentation.input!.binding.sessionId, presentation.input!.eventId);
      if (!job) return false;
      check(sha256(String(job.payload)) === job.payload_hash, 'capture-job-integrity');
      const payload = JSON.parse(String(job.payload));
      check((payload.lane ?? null) === job.lane && (payload.recordId ?? null) === job.target_record_id
        && (payload.expectedHead ?? null) === job.expected_head_id, 'capture-job-integrity');
      return job.lane === 'reverification' && job.target_record_id === result.current[0]!.recordId
        && job.expected_head_id === result.current[0]!.headEventId;
    });
  }

  correctionSummary(activity: Activity, token: string) {
    return this.withActivity(activity, () => memoryOperationSummary(this.readMemoryPresentation(activity, token), this.memoryOperationStatus(activity, token)));
  }

  acknowledgeCorrectionModel(activity: Activity, token: string, source: SourceAck): void {
    this.withActivity(activity, () => {
      const delivery = this.correctionDelivery(activity, token);
      const summary = this.correctionSummary(activity, token);
      const raw = this.#archiveRef(source);
      check(delivery.ownerDelivered && source.eventId === delivery.summaryEventId && sameBinding(source.binding, this.#binding)
        && raw.role === 'tool' && raw.text === JSON.stringify(summary), 'operation-summary-mismatch');
      const payload = JSON.stringify(source);
      this.#db.prepare('UPDATE host_operation_delivery SET model_source=?,model_hash=? WHERE operation_id=?')
        .run(payload, sha256(payload), delivery.operationId);
    });
  }

  correctionDeliveries(activity: Activity) {
    return this.withActivity(activity, () => this.#db.prepare(`SELECT p.token FROM host_operation_delivery d
      JOIN pending_operations o ON o.operation_id=d.operation_id JOIN host_presentations p ON p.presentation_id=o.presentation_id
      WHERE p.session_id=? AND p.branch_id=? AND o.state!='pending' ORDER BY p.ordinal`)
      .all(this.#binding.sessionId, this.#binding.branchId).map(row => {
        const token = String(row.token);
        return { token, result: this.memoryOperationStatus(activity, token), delivery: this.correctionDelivery(activity, token) };
      }));
  }

  correctionModelSummaries(activity: Activity) {
    return this.withActivity(activity, () => this.correctionDeliveries(activity).map(({ token, result, delivery }) =>
      this.#readCorrectionModelSummary(this.readMemoryPresentation(activity, token), result, delivery)));
  }

  #readCorrectionModelSummary(presentation: MemoryPresentation, result: MemoryOperationResult,
    delivery: { ownerDelivered: boolean; model: SourceAck | null }) {
    check(delivery.ownerDelivered && delivery.model, 'operation-presentation-recovery-required');
    const summary = memoryOperationSummary(presentation, result);
    check(this.#archiveRef(delivery.model).text === JSON.stringify(summary), 'operation-summary-mismatch');
    return summary;
  }

  correctionModelContext(activity: Activity, budget: Pick<ProbeBudget, 'contextLimit' | 'outputReserve' | 'safetyMargin'>, selection: 'bounded' | 'latest' = 'bounded') {
    const all = this.correctionModelSummaries(activity);
    const byteBudget = Math.floor((budget.contextLimit - budget.outputReserve - budget.safetyMargin) / 3);
    let first = all.length;
    let bytes = 2;
    while (first > 0) {
      const size = Buffer.byteLength(JSON.stringify(all[first - 1])) + 1;
      if (first < all.length && (selection === 'latest' || bytes + size > byteBudget)) break;
      bytes += size; first--;
    }
    return { operationSummaries: all.slice(first), ...(first ? { operationArchive: {
      schema: 'memory-operation-archive@1' as const, count: all.length, omitted: first,
      digest: sha256(JSON.stringify(all)), recoveryQuery: 'memory-operation-summary@1',
      status: 'Historical results are archived. Inspect current memory state before using prior values.',
    } } : {}) };
  }

  recoverMemoryOperations(activity: Activity) {
    return this.withActivity(activity, () => this.#db.prepare(`SELECT p.token,p.acknowledged FROM pending_operations o
      JOIN host_presentations p ON p.presentation_id=o.presentation_id WHERE p.session_id=? AND p.branch_id=? ORDER BY p.ordinal`)
      .all(this.#binding.sessionId, this.#binding.branchId).map(row => ({
        presentation: this.readMemoryPresentation(activity, String(row.token)),
        result: this.memoryOperationStatus(activity, String(row.token)), acknowledged: row.acknowledged === 1,
      })));
  }

  #settleOperation(presentation: MemoryPresentation, status: Exclude<MemoryOperationResult['status'], 'pending' | 'invalid_identity' | 'settled'>,
    current: MemoryRecord[], receiptIds: string[], reason: string | null): MemoryOperationResult {
    check(status !== 'committed' || receiptIds.length === presentation.targets.length, 'operation-receipt-gap');
    check(status === 'committed' || receiptIds.length === 0, 'operation-receipt-gap');
    const result: MemoryOperationResult = { status, operationId: presentation.operationId, receiptIds,
      expected: presentation.targets, current, reason };
    const payload = JSON.stringify(result);
    const changed = this.#db.prepare("UPDATE pending_operations SET state=?,result=?,result_hash=? WHERE operation_id=? AND state='pending'")
      .run(status, payload, sha256(payload), presentation.operationId!);
    check(changed.changes === 1, 'operation-already-settled');
    return result;
  }

  cancelMemoryOperation(activity: Activity, token: string): MemoryOperationResult {
    return this.withActivity(activity, () => {
      const status = this.memoryOperationStatus(activity, token);
      if (status.status === 'invalid_identity') return status;
      if (status.status !== 'pending') return { ...status, status: 'settled' };
      return this.#settleOperation(this.readMemoryPresentation(activity, token), 'cancelled', [], [], null);
    });
  }

  // Store transaction seam for the controlled synthetic Host. ProbeSession keeps
  // memory.commit unavailable; this primitive is not an approval signal or UI.
  commitMemoryOperation(activity: Activity, token: string, options: { reverify?: boolean } = {}): MemoryOperationResult {
    return this.withActivity(activity, () => {
      const status = this.memoryOperationStatus(activity, token);
      if (status.status === 'invalid_identity') return status;
      if (status.status !== 'pending') return { ...status, status: 'settled' };
      const presentation = this.readMemoryPresentation(activity, token);
      if (presentation.epoch !== activity.epoch) return this.#settleOperation(presentation, 'stale', [], [], 'epoch-changed');
      const ack = this.#db.prepare('SELECT acknowledged FROM host_presentations WHERE presentation_id=?').get(presentation.presentationId)!;
      if (ack.acknowledged !== 1) return this.#settleOperation(presentation, 'unavailable', [], [], 'presentation-not-acknowledged');
      const current: MemoryRecord[] = [];
      let validated = false;
      try {
        return this.#transaction(() => {
          if (presentation.kind === 'rollback') {
            const batch = this.#readActivationBatch(presentation.batchId!);
            check(batch.digest === presentation.batchDigest && batch.payload === presentation.batchPayload, 'batch-evidence-gap');
          }
          for (const expected of presentation.targets) current.push(this.#readMemoryUnsafe(expected.recordId));
          for (const [index, expected] of presentation.targets.entries()) {
            check(expected.hash === current[index]!.hash && this.#snapshotBytes(expected) === this.#snapshotBytes(current[index]!), 'memory-stale');
            if (presentation.kind === 'rollback') this.#assertRollbackTarget(current[index]!, presentation.eventIds[index]!);
          }
          validated = true;
          check(this.#committingOperation === null, 'nested-owner-operation');
          this.#committingOperation = presentation.operationId;
          try {
            const changed = current.map((target, index) => {
              if (presentation.kind === 'correct') {
                const changed = this.correctMemory(activity, target.recordId, target, presentation.input!, presentation.content!);
                if (options.reverify && changed.status === 'committed') this.queueMemoryVerification(activity, target.recordId, changed.record);
                return changed;
              }
              if (presentation.kind === 'forget') return this.forgetMemory(activity, target.recordId, target);
              if (presentation.kind === 'restore') return this.restoreMemory(activity, target.recordId, target);
              check(presentation.kind === 'rollback', 'invalid-memory-operation');
              return this.rollbackMemory(activity, target.recordId, target, presentation.eventIds[index]!);
            });
            const receipts = this.#db.prepare('SELECT receipt_id FROM memory_events WHERE operation_id=? ORDER BY origin_seq').all(presentation.operationId!);
            return this.#settleOperation(presentation, changed.every(item => item.status === 'no_op') ? 'no_op' : 'committed',
              changed.map(item => item.record), receipts.map(row => String(row.receipt_id)), null);
          } finally { this.#committingOperation = null; }
        });
      } catch (error) {
        const reason = (error as Error).message;
        return this.#settleOperation(presentation, reason === 'memory-stale' || presentation.kind === 'rollback' && !validated ? 'stale' : 'error', current, [], reason);
      }
    });
  }

  readOwnerReceipt(activity: Activity, receiptId: string): OwnerReceipt {
    return this.withActivity(activity, () => {
      uuid(receiptId);
      const row = this.#db.prepare('SELECT * FROM memory_events WHERE receipt_id=?').get(receiptId);
      check(row, 'receipt-evidence-gap');
      const receipt = this.#readOwnerReceipt(row);
      if (row.record_id !== null) this.#validateScope(this.#readMemoryUnsafe(String(row.record_id)).scope);
      return receipt;
    });
  }

  #readOwnerReceipt(row: Record<string, unknown>): OwnerReceipt {
    check(sha256(String(row.receipt_payload)) === row.receipt_hash, 'receipt-evidence-gap');
    const receipt = JSON.parse(String(row.receipt_payload)) as OwnerReceipt;
    check(receipt.schema === 'owner-receipt@1' && receipt.receiptId === row.receipt_id && receipt.kind === row.kind
      && receipt.outcome === 'committed' && (row.record_id === null
        ? Object.keys(receipt).sort().join(',') === 'afterRevision,beforeRevision,kind,operationId,outcome,receiptId,schema,subjectRef'
          && row.payload === null && row.operation_id === null
        : receipt.operationId === (row.operation_id ?? row.event_id)
          && JSON.stringify(JSON.parse(String(row.payload)).ownerReceipt) === row.receipt_payload),
    'receipt-evidence-gap');
    return receipt;
  }

  /** One owner-facing receipt derived from the immutable, atomically committed member receipts. */
  rollbackReceipt(activity: Activity, token: string) {
    return this.withActivity(activity, () => {
      const presentation = this.readMemoryPresentation(activity, token);
      const result = this.memoryOperationStatus(activity, token);
      check(presentation.kind === 'rollback' && result.status === 'committed', 'rollback-receipt-unavailable');
      const members = presentation.eventIds.map((eventId, index) => {
        const row = this.#db.prepare('SELECT * FROM memory_events WHERE event_id=? AND operation_id=?')
          .get(presentation.updateEventIds[index]!, presentation.operationId!);
        check(row && row.kind === 'rollback' && row.target_event_id === eventId
          && row.record_id === presentation.targets[index]!.recordId && sha256(String(row.payload)) === row.payload_hash
          && row.before_snapshot === this.#snapshotBytes(result.expected[index]!)
          && row.after_snapshot === this.#snapshotBytes(result.current[index]!)
          && row.receipt_id === result.receiptIds[index], 'operation-receipt-gap');
        return { eventId, recordId: String(row.record_id), revocationEventId: String(row.event_id),
          receipt: this.readOwnerReceipt(activity, String(row.receipt_id)), before: result.expected[index]!, after: result.current[index]! };
      });
      const receipt = { schema: 'batch-rollback-receipt@1', operationId: presentation.operationId!,
        batchId: presentation.batchId!, batchDigest: presentation.batchDigest!, outcome: 'committed', members };
      return { ...receipt, hash: sha256(JSON.stringify(receipt)) };
    });
  }

  #assertRollbackTarget(current: MemoryRecord, targetEventId: string): MemoryRecord {
    uuid(targetEventId);
    const event = this.#db.prepare('SELECT * FROM memory_events WHERE event_id=?').get(targetEventId);
    check(event && event.record_id === current.recordId && ['activate','auto-revise'].includes(String(event.kind))
      && event.before_snapshot && sha256(String(event.payload)) === event.payload_hash, 'rollback-not-actionable');
    checkMemoryEventFacts(event, JSON.parse(String(event.payload)));
    check(Number(event.automatic) === 1, 'rollback-not-actionable');
    const targetAfter = this.#parseMemorySnapshot(String(event.after_snapshot));
    check(this.#businessSnapshot(current) === this.#businessSnapshot(targetAfter), 'memory-stale');
    check(!this.#db.prepare("SELECT 1 FROM memory_events WHERE record_id=? AND kind='rollback' AND target_event_id=?")
      .get(current.recordId, targetEventId), 'rollback-not-actionable');
    const before = this.#parseMemorySnapshot(String(event.before_snapshot));
    check(before.verification === 'verified' && ['candidate','active'].includes(before.lifecycle), 'rollback-not-actionable');
    this.#eligible(before);
    return before;
  }

  // Both outboxes write the same FTS. Commit the lease before reading jobs; a new
  // maintenance epoch fences every earlier holder, including a restored snapshot's.
  #projectBatch<T>(activity: Activity, limit: number, leaseMs: number, apply: () => T): T {
    check(Number.isSafeInteger(limit) && limit > 0 && limit <= 128, 'invalid-projection-limit');
    return this.#withProjectionLease(activity, leaseMs, apply);
  }

  #withProjectionLease<T>(activity: Activity, leaseMs: number, apply: () => T): T {
    check(this.#depth === 0, 'projection-requires-own-transaction');
    check(Number.isSafeInteger(leaseMs) && leaseMs > 0 && leaseMs <= 30000, 'invalid-projection-lease');
    const token = randomUUID();
    this.withActivity(activity, () => {
      const now = Date.now();
      this.#db.prepare(`UPDATE owner_activities SET projection_until=NULL,projection_token=NULL
        WHERE store_id=? AND epoch=? AND projection_until<=?`).run(this.#storeId, activity.epoch, now);
      const claim = this.#db.prepare(`UPDATE owner_activities SET projection_until=?,projection_token=? WHERE id=?
        AND NOT EXISTS (SELECT 1 FROM owner_activities WHERE store_id=? AND epoch=? AND projection_until IS NOT NULL)`)
        .run(now + leaseMs, token, activity.id, this.#storeId, activity.epoch);
      check(claim.changes === 1, 'projection-lease-busy');
    });
    // A live worker rolls its writes back to a savepoint and gives up just its
    // own token. Process death leaves the durable claim for expiry/takeover.
    let released = false;
    try {
      let releasedInTx = false;
      const outcome = this.withActivity(activity, () => {
        const claim = this.#db.prepare('SELECT projection_until FROM owner_activities WHERE id=? AND projection_token=?')
          .get(activity.id, token);
        check(claim, 'projection-lease-stale');
        const until = Number(claim.projection_until);
        try {
          const value = this.#transaction(() => {
            check(Date.now() < until, 'projection-lease-stale');
            const result = apply();
            check(Date.now() < until, 'projection-lease-stale');
            return result;
          });
          return { ok: true as const, value };
        } catch (error) {
          return { ok: false as const, error };
        } finally {
          // An SQLite-wide rollback leaves the durable claim for expiry, never write in autocommit.
          if (this.#db.isTransaction) {
            check(this.#db.prepare(`UPDATE owner_activities SET projection_until=NULL,projection_token=NULL
              WHERE id=? AND projection_token=?`).run(activity.id, token).changes === 1, 'projection-lease-stale');
            releasedInTx = true;
          }
        }
      });
      released = releasedInTx;
      if (!outcome.ok) throw outcome.error;
      return outcome.value;
    } catch (error) {
      if (!released) {
        try {
          this.withActivity(activity, () => {
            this.#db.prepare(`UPDATE owner_activities SET projection_until=NULL,projection_token=NULL
              WHERE id=? AND projection_token=?`).run(activity.id, token);
          });
        } catch { /* Another writer or closed fence still owns the store; lease expires naturally. */ }
      }
      throw error;
    }
  }

  #searchGeneration(record: MemoryRecord): number {
    const event = this.#db.prepare('SELECT seq FROM memory_events WHERE event_id=? AND record_id=?')
      .get(record.headEventId, record.recordId);
    check(event, 'memory-head-evidence-gap');
    return Number(event.seq);
  }

  drainSearchProjection(activity: Activity, limit = SEARCH_PROJECTION_BATCH, leaseMs = 30000): SearchProjectionReceipt[] {
    return this.#applySearchBatch(activity, limit, leaseMs, 'worker');
  }

  #searchIndexIntact(): boolean {
    const sql = this.#db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='search_fts'").get()?.sql;
    if (sql !== `CREATE VIRTUAL TABLE search_fts USING ${searchFTS}`
      && sql !== `CREATE VIRTUAL TABLE "search_fts" USING ${searchFTS}`) return false;
    try { this.#db.exec("INSERT INTO search_fts(search_fts,rank) VALUES ('integrity-check',1)"); }
    catch { return false; }
    return true;
  }

  #applySearchBatch(activity: Activity, limit: number, leaseMs: number, mode: 'worker' | 'read'): SearchProjectionReceipt[] {
    return this.#projectBatch(activity, limit, leaseMs, () => {
      const jobs = this.#db.prepare(`SELECT j.*, e.record_id FROM projection_jobs j JOIN memory_events e ON e.event_id=j.event_id
        LEFT JOIN search_projection_jobs p ON p.job_id=j.job_id
        WHERE j.kind='search' AND p.job_id IS NULL AND j.owner_id=? AND ${this.#visibleScopeSql('j')}
        ORDER BY j.rowid LIMIT ?`).all(this.#binding.ownerId, ...this.#scopeParameters(), mode === 'read' ? limit + 1 : limit);
      if (mode === 'read') {
        if (!jobs.length || jobs.length > limit) return [];
        // Only catch up a verifiable backlog. A read must not repair a corrupt projection.
        if (!this.#searchIndexIntact()) return [];
        const damaged = this.#db.prepare(`SELECT 1 FROM search_documents d
          LEFT JOIN memory_revisions v ON v.revision_id=d.revision_id AND v.record_id=d.record_id
          WHERE (d.unit_id=? OR d.record_id=?) AND (d.owner_kind!='memory' OR d.owner_id!=? OR d.unit_id IS NOT d.record_id
            OR v.revision_id IS NULL OR d.source_seq!=v.revision OR d.content_hash!=v.content_hash OR d.tokenizer_version!='latin-cjk@3'
            OR NOT euler_memory_text_matches(v.content,v.content_hash,d.content))`);
        if (jobs.some(job => damaged.get(job.record_id!, job.record_id!, this.#binding.ownerId))) return [];
      }
      const ready = [];
      for (const job of jobs) {
        this.#validateMemoryOutbox(job);
        const record = this.#readMemoryHead(String(job.record_id));
        const generation = this.#searchGeneration(record);
        const exposure = memoryProjectionExposure(record);
        if (exposure === 'normal') {
          try { this.#validateMemorySources(record); }
          catch (error) {
            if (mode !== 'read' || !sourceInvalidated(error)) throw error;
            this.revalidateMemory(activity, record.recordId);
            return [];
          }
        }
        ready.push({ job, record, generation, exposure });
      }
      const receipts: SearchProjectionReceipt[] = [];
      for (const { job, record, generation, exposure } of ready) {
        const old = this.#db.prepare('SELECT rowid FROM search_documents WHERE unit_id=?').get(record.recordId);
        if (old) this.#db.prepare('DELETE FROM search_fts WHERE rowid=?').run(Number(old.rowid));
        this.#db.prepare('DELETE FROM search_documents WHERE unit_id=?').run(record.recordId);
        if (exposure) {
          const indexed = indexedMemoryText(record.content);
          this.#db.prepare(`INSERT INTO search_documents
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(record.recordId, this.#binding.ownerId, record.recordId, record.revisionId,
            this.#memoryProject(record), record.scope.kind, record.scope.id, record.lifecycle, record.verification, exposure, indexed,
            record.contentHash, record.revision, 'latin-cjk@3', generation, 'memory');
          const row = this.#db.prepare('SELECT rowid FROM search_documents WHERE unit_id=?').get(record.recordId);
          this.#db.prepare('INSERT INTO search_fts(rowid,content) VALUES (?,?)').run(Number(row!.rowid), indexed);
        }
        this.#db.prepare('INSERT INTO search_projection_jobs VALUES (?,?,?,?,?)')
          .run(String(job.job_id), 'done', generation, new Date().toISOString(), null);
        receipts.push({ jobId: String(job.job_id), eventId: String(job.event_id), status: 'done', generation, reason: null });
      }
      return receipts;
    });
  }

  rebuildSearchProjection(activity: Activity): SearchProjectionReceipt[] {
    return this.#withProjectionLease(activity, 30000, () => {
      const canonical = this.#db.prepare(`SELECT record_id FROM memory_heads
        WHERE ${this.#visibleScopeSql('memory_heads')}`).all(...this.#scopeParameters());
      this.#db.prepare(`DELETE FROM search_documents WHERE (owner_kind='memory' AND owner_id=? AND ${this.#visibleScopeSql('search_documents')})
        OR EXISTS (SELECT 1 FROM memory_heads h JOIN memory_records r ON r.record_id=h.record_id
          WHERE h.record_id=search_documents.record_id AND r.owner_id=? AND ${this.#visibleScopeSql('h')})`)
        .run(this.#binding.ownerId, ...this.#scopeParameters(), this.#binding.ownerId, ...this.#scopeParameters());
      const receipts: SearchProjectionReceipt[] = [];
      for (const row of canonical) {
        const record = this.#readMemoryHead(String(row.record_id));
        const exposure = memoryProjectionExposure(record);
        if (!exposure) continue;
        if (exposure === 'normal') this.#validateMemorySources(record);
        const indexed = indexedMemoryText(record.content);
        const generation = this.#searchGeneration(record);
        this.#db.prepare(`INSERT INTO search_documents VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(record.recordId, this.#binding.ownerId,
          record.recordId, record.revisionId, this.#memoryProject(record), record.scope.kind, record.scope.id, record.lifecycle,
          record.verification, exposure, indexed, record.contentHash, record.revision, 'latin-cjk@3', generation, 'memory');
        receipts.push({ jobId: '', eventId: record.headEventId, status: 'done', generation, reason: 'rebuild' });
      }
      const { canonical: joins, active, indexLag } = memoryProjectionSql;
      const args = [this.#binding.ownerId, ...this.#scopeParameters()];
      const matched = this.#db.prepare(`SELECT count(*) AS n FROM memory_heads h ${joins}
        WHERE r.owner_id=? AND ${this.#visibleScopeSql('h')} AND ${active} AND NOT (${indexLag})
          AND euler_memory_text_matches(v.content,v.content_hash,d.content)`).get(...args);
      const projected = this.#db.prepare(`SELECT count(*) AS n FROM search_documents d
        WHERE d.owner_kind='memory' AND d.owner_id=? AND ${this.#visibleScopeSql('d')}`).get(...args);
      // The unique record key makes equal matched, expected and projected counts a two-way check.
      check(matched?.n === receipts.length && projected?.n === receipts.length, 'search-projection-rebuild-incomplete');
      this.#replaceSearchIndex();
      return receipts;
    });
  }

  // Rebuild only the caller's documents, but carry all other slices into the
  // shared index. The surrounding transaction also rolls back a failed switch.
  #replaceSearchIndex(): void {
    this.#db.exec(`CREATE VIRTUAL TABLE search_fts_next USING ${searchFTS};
      INSERT INTO search_fts_next(search_fts_next) VALUES ('rebuild');`);
    this.#db.exec("INSERT INTO search_fts_next(search_fts_next,rank) VALUES ('integrity-check',1)");
    this.#db.exec('DROP TABLE IF EXISTS search_fts; ALTER TABLE search_fts_next RENAME TO search_fts;');
  }

  #indexSourceUnit(unitId: string, mode: 'batch' | 'rebuild'): void {
    const { unit, text } = this.#sourceUnit(unitId);
    const indexed = `${normalizeSearchText(text)} ${cjkBigrams(text)}`.trim();
    if (mode === 'batch') {
      const old = this.#db.prepare("SELECT rowid FROM search_documents WHERE unit_id=? AND owner_kind='session'").get(unit.unitId);
      if (old) this.#db.prepare('DELETE FROM search_fts WHERE rowid=?').run(Number(old.rowid));
      this.#db.prepare("DELETE FROM search_documents WHERE unit_id=? AND owner_kind='session'").run(unit.unitId);
    }
    this.#db.prepare('INSERT INTO search_documents VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(unit.unitId, unit.ref.binding.sessionId, unit.unitId, unit.unitId, unit.projectId, 'project', unit.projectId,
        'published', 'unverified', 'normal', indexed, unit.contentHash, unit.version, 'latin-cjk@3', unit.version, 'session');
    if (mode === 'rebuild') return;
    const projected = this.#db.prepare('SELECT rowid FROM search_documents WHERE unit_id=? AND owner_kind=\'session\'').get(unit.unitId)!;
    this.#db.prepare('INSERT INTO search_fts(rowid,content) VALUES (?,?)').run(Number(projected.rowid), indexed);
  }

  #indexProposal(proposalId: string, projects: readonly string[], mode: 'batch' | 'rebuild'): void {
    const proposal = this.#proposalForProjects(proposalId, projects);
    check(proposal.scope.kind === 'project', 'proposal-scope-unavailable');
    const content = `${proposal.target} ${proposal.expectedChange}`;
    const indexed = `${normalizeSearchText(content)} ${cjkBigrams(content)}`.trim();
    if (mode === 'batch') {
      const old = this.#db.prepare("SELECT rowid FROM search_documents WHERE unit_id=? AND owner_kind='proposal'").get(proposal.proposalId);
      if (old) this.#db.prepare('DELETE FROM search_fts WHERE rowid=?').run(Number(old.rowid));
      this.#db.prepare("DELETE FROM search_documents WHERE unit_id=? AND owner_kind='proposal'").run(proposal.proposalId);
    }
    this.#db.prepare('INSERT INTO search_documents VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(proposal.proposalId, proposal.proposalId, proposal.proposalId, proposal.proposalId,
        proposal.scope.id, 'project', proposal.scope.id, 'published', 'unverified', 'normal', indexed,
        proposal.hash, proposal.version, 'latin-cjk@3', proposal.version, 'proposal');
    if (mode === 'rebuild') return;
    const projected = this.#db.prepare("SELECT rowid FROM search_documents WHERE unit_id=? AND owner_kind='proposal'").get(proposal.proposalId)!;
    this.#db.prepare('INSERT INTO search_fts(rowid,content) VALUES (?,?)').run(Number(projected.rowid), indexed);
  }

  rebuildSourceProjection(activity: Activity): number {
    return this.#withProjectionLease(activity, 30000, () => {
      const projectId = requireProject(this.#binding);
      const sources = this.#db.prepare('SELECT unit_id FROM source_units WHERE owner_id=? AND project_id=? ORDER BY rowid')
        .all(this.#binding.ownerId, projectId);
      const proposals = this.#db.prepare(`SELECT proposal_id FROM evolution_proposals
        WHERE owner=? AND scope_kind='project' AND scope_id=? ORDER BY rowid`)
        .all(this.#binding.ownerId, projectId);
      this.#db.prepare(`DELETE FROM search_documents WHERE (owner_kind IN ('session','proposal') AND project_id=?)
        OR EXISTS (SELECT 1 FROM source_units s WHERE s.unit_id=search_documents.unit_id AND s.owner_id=? AND s.project_id=?)
        OR EXISTS (SELECT 1 FROM evolution_proposals p WHERE p.proposal_id=search_documents.unit_id
          AND p.owner=? AND p.scope_kind='project' AND p.scope_id=?)`)
        .run(projectId, this.#binding.ownerId, projectId, this.#binding.ownerId, projectId);
      for (const row of sources) this.#indexSourceUnit(String(row.unit_id), 'rebuild');
      for (const row of proposals) this.#indexProposal(String(row.proposal_id), [projectId], 'rebuild');
      // The rebuilt rows and job settlements are validated together before commit.
      this.#db.prepare(`UPDATE source_projection_jobs SET status='done',processed_at=?,reason='rebuild'
        WHERE status IN ('pending','failed') AND project_id=? AND (owner_kind,unit_id,owner_id,generation,content_hash) IN (
          SELECT owner_kind,unit_id,owner_id,projection_generation,content_hash FROM search_documents
          WHERE project_id=? AND owner_kind IN ('session','proposal'))`)
        .run(new Date().toISOString(), projectId, projectId);
      this.#replaceSearchIndex();
      check(this.#sourceProjectionHealthy(projectId), 'source-projection-rebuild-incomplete');
      this.#db.prepare('INSERT OR REPLACE INTO source_projection_health VALUES (?,0)').run(projectId);
      return sources.length + proposals.length;
    });
  }

  #sourceProjectionHealthy(projectId: string): boolean {
    const missing = this.#db.prepare(`SELECT 1 FROM source_units s LEFT JOIN search_documents d ON d.unit_id=s.unit_id
      WHERE s.owner_id=? AND s.project_id=? AND (d.unit_id IS NULL OR d.owner_kind!='session'
        OR d.owner_id!=s.source_owner OR d.project_id!=s.project_id OR d.scope_kind!='project'
        OR d.scope_id!=s.project_id OR d.revision_id!=s.unit_id OR d.record_id!=s.unit_id
        OR d.lifecycle!='published' OR d.verification!='unverified' OR d.exposure_mode!='normal'
        OR d.content_hash!=s.content_hash OR d.source_seq!=s.version
        OR d.projection_generation!=s.version OR d.tokenizer_version!='latin-cjk@3') LIMIT 1`)
      .get(this.#binding.ownerId, projectId);
    const extra = this.#db.prepare(`SELECT 1 FROM search_documents d LEFT JOIN source_units s ON s.unit_id=d.unit_id
      WHERE d.owner_kind='session' AND d.project_id=?
        AND (s.unit_id IS NULL OR s.owner_id!=? OR s.project_id!=d.project_id) LIMIT 1`)
      .get(projectId, this.#binding.ownerId);
    const missingProposal = this.#db.prepare(`SELECT 1 FROM evolution_proposals p LEFT JOIN search_documents d ON d.unit_id=p.proposal_id
      WHERE p.owner=? AND p.scope_kind='project' AND p.scope_id=?
        AND (d.unit_id IS NULL OR d.owner_kind!='proposal' OR d.owner_id!=p.proposal_id
          OR d.project_id!=p.scope_id OR d.scope_kind!='project' OR d.scope_id!=p.scope_id
          OR d.revision_id!=p.proposal_id OR d.record_id!=p.proposal_id
          OR d.lifecycle!='published' OR d.verification!='unverified' OR d.exposure_mode!='normal'
          OR d.content_hash!=p.payload_hash OR d.source_seq!=p.version
          OR d.projection_generation!=p.version OR d.tokenizer_version!='latin-cjk@3') LIMIT 1`)
      .get(this.#binding.ownerId, projectId);
    const extraProposal = this.#db.prepare(`SELECT 1 FROM search_documents d LEFT JOIN evolution_proposals p ON p.proposal_id=d.unit_id
      WHERE d.owner_kind='proposal' AND d.project_id=?
        AND (p.proposal_id IS NULL OR p.owner!=? OR p.scope_id!=d.project_id) LIMIT 1`)
      .get(projectId, this.#binding.ownerId);
    if (missing || extra || missingProposal || extraProposal) return false;
    if (this.#db.prepare(`SELECT 1 FROM source_projection_jobs j LEFT JOIN search_documents d ON d.unit_id=j.unit_id
      WHERE j.status!='done' AND (j.project_id=? OR (d.project_id=? AND d.owner_kind IN ('session','proposal'))) LIMIT 1`)
      .get(projectId, projectId)) return false;
    try {
      const sources = this.#db.prepare('SELECT unit_id FROM source_units WHERE owner_id=? AND project_id=?').all(this.#binding.ownerId, projectId);
      for (const row of sources) {
        const { unit, text } = this.#sourceUnit(String(row.unit_id));
        const document = this.#db.prepare("SELECT content FROM search_documents WHERE unit_id=? AND owner_kind='session'")
          .get(unit.unitId);
        const expected = `${normalizeSearchText(text)} ${cjkBigrams(text)}`.trim();
        if (!document || String(document.content) !== expected) return false;
      }
      const proposals = this.#db.prepare("SELECT proposal_id FROM evolution_proposals WHERE owner=? AND scope_kind='project' AND scope_id=?")
        .all(this.#binding.ownerId, projectId);
      for (const row of proposals) {
        const proposal = this.#proposalForProjects(String(row.proposal_id), [projectId]);
        const document = this.#db.prepare("SELECT content FROM search_documents WHERE unit_id=? AND owner_kind='proposal'")
          .get(proposal.proposalId);
        const content = `${proposal.target} ${proposal.expectedChange}`;
        const expected = `${normalizeSearchText(content)} ${cjkBigrams(content)}`.trim();
        if (!document || String(document.content) !== expected.trim()) return false;
      }
    } catch { return false; }
    return this.#searchIndexIntact();
  }

  drainSourceProjection(activity: Activity, limit = 32, leaseMs = 30000): number {
    return this.#projectBatch(activity, limit, leaseMs, () => {
      const jobs = this.#db.prepare(`SELECT * FROM source_projection_jobs
        WHERE status='pending' ORDER BY rowid LIMIT ?`).all(limit);
      // Document triggers also see this worker's writes. A batch may clear
      // only its own dirty marks; prior damage requires a verified rebuild.
      const clean = new Set<string>();
      for (const job of jobs) {
        const projectId = String(job.project_id);
        if (!this.#db.prepare('SELECT 1 FROM source_projection_health WHERE project_id=? AND dirty=1').get(projectId))
          clean.add(projectId);
        try {
          this.#transaction(() => {
            if (job.owner_kind === 'session') {
              const canonical = this.#sourceUnit(String(job.unit_id)).unit;
              check(canonical.ref.binding.sessionId === job.owner_id && canonical.projectId === projectId
                && canonical.version === Number(job.generation)
                && canonical.contentHash === String(job.content_hash), 'source-projection-job-stale');
              this.#indexSourceUnit(canonical.unitId, 'batch');
            } else {
              const canonical = this.#proposalForProjects(String(job.unit_id), [projectId]);
              check(canonical.proposalId === job.owner_id && canonical.scope.kind === 'project' && canonical.scope.id === projectId
                && canonical.version === Number(job.generation) && canonical.hash === String(job.content_hash), 'source-projection-job-stale');
              this.#indexProposal(canonical.proposalId, [projectId], 'batch');
            }
            check(this.#db.prepare(`UPDATE source_projection_jobs
              SET status='done',processed_at=?,reason=NULL
              WHERE job_id=? AND status='pending' AND generation=? AND content_hash=?`).run(
              new Date().toISOString(), String(job.job_id), Number(job.generation), String(job.content_hash)).changes === 1,
            'source-projection-job-race');
          });
        } catch (error) {
          if (!this.#db.isTransaction) throw error;
          const reason = error instanceof Error ? error.message.split(':', 1)[0] ?? 'source-projection-failed' : 'source-projection-failed';
          check(this.#db.prepare(`UPDATE source_projection_jobs
            SET status='failed',processed_at=?,reason=?
            WHERE job_id=? AND status='pending' AND generation=? AND content_hash=?`).run(
            new Date().toISOString(), reason, String(job.job_id), Number(job.generation), String(job.content_hash)).changes === 1,
          'source-projection-job-race');
        }
      }
      for (const projectId of clean) this.#db.prepare('UPDATE source_projection_health SET dirty=0 WHERE project_id=?').run(projectId);
      return jobs.length;
    });
  }

  #sourceSearchHash(request: SourceSearchRequest): string {
    return sha256(JSON.stringify({ sessionId: this.#binding.sessionId, grantId: request.grantId,
      query: request.query, limit: request.limit ?? 10, byteBudget: request.byteBudget ?? 8192, cursor: request.cursor ?? null, mode: request.mode }));
  }

  #sourceQueryDigest(row: Record<string, unknown>): string {
    return sha256(JSON.stringify([row.grant_id, row.query_id, row.request_hash, row.page_hash, row.result_count, row.byte_length, row.result_refs]));
  }

  #readSourceQueryReceipt(row: Record<string, unknown>): void {
    check(this.#sourceQueryDigest(row) === row.receipt_hash, 'source-query-evidence-gap');
    const refs = JSON.parse(String(row.result_refs));
    check(Array.isArray(refs) && refs.length === row.result_count && refs.every(ref =>
      ref && Object.keys(ref).sort().join(',') === 'contentHash,kind,unitId,version'
      && ['source','report-section','handoff','proposal'].includes(ref.kind) && typeof ref.unitId === 'string'
      && Number.isSafeInteger(ref.version) && ref.version > 0 && /^[a-f0-9]{64}$/u.test(ref.contentHash)), 'source-query-evidence-gap');
  }

  #sourceQueryReceipt(grantId: string, queryId: string) {
    const row = this.#db.prepare('SELECT * FROM source_query_receipts WHERE grant_id=? AND query_id=?').get(grantId, queryId);
    if (row) this.#readSourceQueryReceipt(row);
    return row;
  }

  #recordSourceQueryReceipt(grantId: string, queryId: string, requestHash: string, pageHash: string, count: number, bytes: number,
    results: Pick<SourceSearchHit, 'unitId' | 'kind' | 'version' | 'contentHash'>[]): void {
    const refs = JSON.stringify(results.map(({ unitId, kind, version, contentHash }) => ({ unitId, kind, version, contentHash })));
    const digest = this.#sourceQueryDigest({ grant_id: grantId, query_id: queryId, request_hash: requestHash,
      page_hash: pageHash, result_count: count, byte_length: bytes, result_refs: refs });
    this.#db.prepare('INSERT INTO source_query_receipts VALUES (?,?,?,?,?,?,?,?)').run(grantId, queryId, requestHash, pageHash, count, bytes, digest, refs);
  }

  assertSourceSearchResult(activity: Activity, request: SourceSearchRequest, page: SourceSearchPage): void {
    this.withActivity(activity, () => {
      check(request.grantId && request.queryId, 'source-query-id-required');
      const projects = this.#discoveryProjects(activity, request.grantId).projects;
      const receipt = this.#sourceQueryReceipt(request.grantId, request.queryId);
      check(receipt && receipt.request_hash === this.#sourceSearchHash(request)
        && receipt.page_hash === sha256(JSON.stringify(page)), 'source-query-result-stale');
      // The frozen page describes its original query. Later budget consumption
      // cannot change those bytes; only current authority and evidence are rechecked.
      for (const hit of page.results) {
        if (hit.kind === 'proposal') {
          const proposal = this.#proposalForProjects(hit.unitId, projects);
          check(proposal.hash === hit.contentHash && proposal.version === hit.version && proposal.scope.id === hit.projectId,
            'source-query-result-stale');
        } else {
          const { unit } = this.#sourceUnit(hit.unitId);
          check(projects.includes(unit.projectId) && unit.projectId === hit.projectId && unit.kind === hit.kind
            && unit.contentHash === hit.contentHash && unit.version === hit.version, 'source-query-result-stale');
        }
      }
    });
  }

  searchSources(activity: Activity, request: SourceSearchRequest): SourceSearchPage {
    return this.withActivity(activity, () => {
      check(request && Object.keys(request).every(key => ['query','limit','byteBudget','cursor','grantId','queryId','mode'].includes(key))
        && typeof request.query === 'string' && Buffer.byteLength(request.query) <= 4096, 'invalid-source-search');
      const literal = singleHanLiteral(request.query, request.mode);
      const limit = request.limit ?? 10, byteBudget = request.byteBudget ?? 8192;
      check(Number.isSafeInteger(limit) && limit > 0 && limit <= 32
        && Number.isSafeInteger(byteBudget) && byteBudget > 0 && byteBudget <= 65536, 'invalid-source-search');
      check((!request.grantId && request.queryId === undefined)
        || (typeof request.grantId === 'string' && typeof request.queryId === 'string'), 'source-query-id-required');
      if (request.grantId) { uuid(request.grantId); uuid(request.queryId!); }
      const requestHash = this.#sourceSearchHash(request);
      const receipt = request.grantId ? this.#sourceQueryReceipt(request.grantId, request.queryId!) : null;
      check(!receipt || receipt.request_hash === requestHash, 'source-query-identity-conflict');
      let baseGrant: { projects: string[]; remaining: number; remainingBytes: number;
        remainingQueries: number; targets: Map<string, SearchTarget> } | null = null;
      if (request.grantId) {
        try { baseGrant = this.#discoveryProjects(activity, request.grantId); }
        catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (receipt && (message === 'source-evidence-gap' || message.startsWith('archive-integrity'))) {
            return { status: 'unavailable', results: [], coverage: { allowedProjects: [], inspectedProjects: [],
              unavailableProjects: [], candidateCount: null, complete: false, reason: 'query-result-stale' },
              truncated: true, nextCursor: null };
          }
          throw error;
        }
      }
      const grant = baseGrant && receipt ? { ...baseGrant, remaining: baseGrant.remaining + Number(receipt.result_count),
        remainingBytes: baseGrant.remainingBytes + Number(receipt.byte_length), remainingQueries: baseGrant.remainingQueries + 1 } : baseGrant;
      const projects = grant?.projects ?? localProjects(this.#binding);
      const coverage: SourceSearchPage['coverage'] = { allowedProjects: projects, inspectedProjects: [], unavailableProjects: [],
        candidateCount: null, complete: false, reason: null };
      const unavailable = (reason: string, status: SourceSearchPage['status'] = 'unavailable'): SourceSearchPage =>
        ({ status, results: [], coverage: { ...coverage, unavailableProjects: projects, reason }, truncated: true, nextCursor: null });
      if (grant && !grant.remainingQueries) return unavailable('task-query-budget-exhausted');
      const finalize = (page: SourceSearchPage): SourceSearchPage => {
        if (!grant) return page;
        const hash = sha256(JSON.stringify(page));
        if (receipt) return receipt.page_hash === hash ? page : unavailable('query-result-stale');
        const count = page.results.length;
        const bytes = page.results.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0);
        check(this.#db.prepare(`UPDATE memory_discovery_grants
          SET used_queries=used_queries+1, used_results=used_results+?, used_bytes=used_bytes+?
          WHERE grant_id=? AND state='active' AND used_queries<max_queries
            AND used_results+?<=max_results AND used_bytes+?<=max_bytes`)
          .run(count, bytes, request.grantId!, count, bytes).changes === 1, 'discovery-budget-stale');
        this.#recordSourceQueryReceipt(request.grantId!, request.queryId!, requestHash, hash, count, bytes, page.results);
        return page;
      };
      const ids = projects.map(() => '?').join(',');
      const failed = this.#db.prepare(`SELECT 1 FROM source_projection_jobs
        WHERE project_id IN (${ids}) AND status='failed' LIMIT 1`).get(...projects);
      if (failed) return finalize(unavailable('index-failed'));
      const pending = this.#db.prepare(`SELECT 1 FROM source_projection_jobs
        WHERE project_id IN (${ids}) AND status='pending' LIMIT 1`).get(...projects);
      if (pending) return finalize(unavailable('index-lag', 'dirty'));
      if (this.#db.prepare(`SELECT 1 FROM source_projection_health WHERE project_id IN (${ids}) AND dirty=1 LIMIT 1`)
        .get(...projects)) return finalize(unavailable('index-damaged', 'dirty'));
      if (!literal) {
        const missing = this.#db.prepare(`SELECT 1 FROM source_units s LEFT JOIN search_documents d ON d.unit_id=s.unit_id
          WHERE s.owner_id=? AND s.project_id IN (${ids}) AND (d.unit_id IS NULL OR d.owner_kind!='session'
            OR d.owner_id!=s.source_owner OR d.project_id!=s.project_id OR d.scope_kind!='project'
            OR d.scope_id!=s.project_id OR d.revision_id!=s.unit_id OR d.record_id!=s.unit_id
            OR d.content_hash!=s.content_hash
            OR d.source_seq!=s.version OR d.projection_generation!=s.version OR d.tokenizer_version!='latin-cjk@3') LIMIT 1`)
          .get(this.#binding.ownerId, ...projects);
        const extra = this.#db.prepare(`SELECT 1 FROM search_documents d LEFT JOIN source_units s ON s.unit_id=d.unit_id
          WHERE d.owner_kind='session' AND d.project_id IN (${ids})
            AND (s.unit_id IS NULL OR s.owner_id!=? OR s.project_id!=d.project_id) LIMIT 1`)
          .get(...projects, this.#binding.ownerId);
        const missingProposal = this.#db.prepare(`SELECT 1 FROM evolution_proposals p
          LEFT JOIN search_documents d ON d.unit_id=p.proposal_id
          WHERE p.owner=? AND p.scope_kind='project' AND p.scope_id IN (${ids})
            AND (d.unit_id IS NULL OR d.owner_kind!='proposal' OR d.owner_id!=p.proposal_id
              OR d.project_id!=p.scope_id OR d.scope_id!=p.scope_id OR d.revision_id!=p.proposal_id
              OR d.content_hash!=p.payload_hash OR d.source_seq!=p.version OR d.projection_generation!=p.version
              OR d.tokenizer_version!='latin-cjk@3') LIMIT 1`)
          .get(this.#binding.ownerId, ...projects);
        const extraProposal = this.#db.prepare(`SELECT 1 FROM search_documents d
          LEFT JOIN evolution_proposals p ON p.proposal_id=d.unit_id
          WHERE d.owner_kind='proposal' AND d.project_id IN (${ids})
            AND (p.proposal_id IS NULL OR p.owner!=? OR p.scope_id!=d.project_id) LIMIT 1`)
          .get(...projects, this.#binding.ownerId);
        if (missing || extra || missingProposal || extraProposal) return finalize(unavailable('index-lag', 'dirty'));
        if (!this.#searchIndexIntact()) return finalize(unavailable('fts-integrity-gap', 'dirty'));
      }
      const terms = literal ? [literal] : searchTerms(request.query);
      if (!terms.length) return finalize({ status: 'ready', results: [], coverage: { ...coverage, reason: 'unsupported-query' }, truncated: false, nextCursor: null });
      if (terms.length > 16) return finalize(unavailable('query-term-limit'));
      if (grant && (!grant.remaining || !grant.remainingBytes)) return finalize(unavailable('task-budget-exhausted'));
      const match = terms.map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ');
      const visible = `d.owner_kind IN ('session','proposal') AND d.project_id IN (${ids})`;
      let rows: Record<string, unknown>[];
      try {
        rows = literal ? this.#db.prepare(`WITH scoped(unit_id,project_id,owner_id,content_hash,version,owner_kind) AS MATERIALIZED (
          SELECT unit_id,project_id,source_owner,content_hash,version,'session' FROM source_units
            WHERE owner_id=? AND project_id IN (${ids})
          UNION ALL SELECT proposal_id,scope_id,proposal_id,payload_hash,version,'proposal' FROM evolution_proposals
            WHERE owner=? AND scope_kind='project' AND scope_id IN (${ids})
          LIMIT ${SEARCH_CANDIDATE_LIMIT + 1}
        ) SELECT d.* FROM scoped s LEFT JOIN search_documents d ON d.unit_id=s.unit_id
          AND d.project_id=s.project_id AND d.owner_id=s.owner_id AND d.owner_kind=s.owner_kind
          AND d.scope_kind='project' AND d.scope_id=s.project_id AND d.record_id=s.unit_id AND d.revision_id=s.unit_id
          AND d.content_hash=s.content_hash AND d.source_seq=s.version AND d.projection_generation=s.version
          AND d.tokenizer_version='latin-cjk@3' ORDER BY d.rowid`).all(this.#binding.ownerId, ...projects, this.#binding.ownerId, ...projects)
          : this.#db.prepare(`SELECT d.* FROM search_fts JOIN search_documents d ON d.rowid=search_fts.rowid
            WHERE search_fts MATCH ? AND ${visible} ORDER BY d.rowid LIMIT ${SEARCH_CANDIDATE_LIMIT + 1}`).all(match, ...projects);
      } catch { return finalize(unavailable('index-unavailable')); }
      if (rows.length > SEARCH_CANDIDATE_LIMIT) return finalize(unavailable(literal ? 'single-han-scan-limit' : 'candidate-limit'));
      if (literal) {
        if (rows.some(row => row.unit_id === null)) return finalize(unavailable('index-lag', 'dirty'));
        rows = rows.filter(row => String(row.content).includes(literal));
      }
      const candidates: SourceSearchHit[] = [];
      for (const row of rows) {
        try {
          if (row.owner_kind === 'proposal') {
            const proposal = this.#proposalForProjects(String(row.unit_id), projects);
            const indexed = `${normalizeSearchText(`${proposal.target} ${proposal.expectedChange}`)} ${cjkBigrams(`${proposal.target} ${proposal.expectedChange}`)}`.trim();
            check(row.owner_id === proposal.proposalId && row.record_id === proposal.proposalId
              && row.revision_id === proposal.proposalId && row.project_id === proposal.scope.id
              && row.scope_kind === 'project' && row.scope_id === proposal.scope.id
              && row.content_hash === proposal.hash && row.source_seq === proposal.version
              && row.content === indexed && row.lifecycle === 'published' && row.exposure_mode === 'normal', 'source-evidence-gap');
            const proposalRow = this.#db.prepare('SELECT payload FROM evolution_proposals WHERE proposal_id=?').get(proposal.proposalId)!;
            const total = Array.from(String(proposalRow.payload)).length;
            candidates.push({ unitId: proposal.proposalId, locator: sourceUnitLocator('proposal', proposal.proposalId, proposal.version),
              kind: 'proposal', projectId: proposal.scope.id,
              sourceProjectId: proposal.input.binding.projectId, version: proposal.version, contentHash: proposal.hash,
              range: { offset: 0, end: total, total },
              status: 'inert', preview: Array.from(proposal.expectedChange).slice(0, 128).join('') });
            continue;
          }
          const { unit, text } = this.#sourceUnit(String(row.unit_id));
          const indexed = `${normalizeSearchText(text)} ${cjkBigrams(text)}`.trim();
          check(row.owner_id === unit.ref.binding.sessionId && row.record_id === unit.unitId
            && row.revision_id === unit.unitId && row.project_id === unit.projectId
            && row.scope_kind === 'project' && row.scope_id === unit.projectId
            && row.content_hash === unit.contentHash && row.source_seq === unit.version
            && row.content === indexed && row.lifecycle === 'published' && row.exposure_mode === 'normal', 'source-evidence-gap');
          candidates.push({ unitId: unit.unitId, locator: sourceUnitLocator(unit.kind, unit.unitId, unit.version),
            kind: unit.kind, projectId: unit.projectId,
            sourceProjectId: unit.ref.binding.projectId, version: unit.version, contentHash: unit.contentHash,
            range: { offset: 0, end: unit.length, total: unit.length },
            status: 'available', preview: Array.from(text).slice(0, 128).join('') });
        } catch { return finalize(unavailable('source-evidence-gap')); }
      }
      coverage.inspectedProjects = projects;
      coverage.candidateCount = candidates.length;
      const fingerprint = sha256(JSON.stringify(candidates.map(hit => [hit.unitId, hit.contentHash])));
      const scope = sha256(JSON.stringify([this.#binding.sessionId, request.grantId ?? null, request.query, projects,
        ...(request.mode ? [request.mode] : [])]));
      let offset = 0;
      if (request.cursor !== undefined) {
        check(typeof request.cursor === 'string' && request.cursor.length <= 2048, 'invalid-source-cursor');
        let cursor: { schema?: string; scope?: string; fingerprint?: string; offset?: number };
        try { cursor = JSON.parse(Buffer.from(request.cursor, 'base64url').toString('utf8')); }
        catch { throw new Error('invalid-source-cursor'); }
        check(cursor.schema === 'source-search-cursor@1' && cursor.scope === scope && cursor.fingerprint === fingerprint
          && Number.isSafeInteger(cursor.offset) && cursor.offset! > 0 && cursor.offset! <= candidates.length, 'invalid-source-cursor');
        offset = cursor.offset!;
      }
      const results: SourceSearchHit[] = [];
      let bytes = 0, end = offset;
      const availableBytes = Math.min(byteBudget, grant?.remainingBytes ?? byteBudget);
      for (; end < candidates.length && results.length < Math.min(limit, grant?.remaining ?? limit); end++) {
        const candidate = candidates[end]!;
        const size = Buffer.byteLength(JSON.stringify(candidate));
        if (size > availableBytes || bytes + size > availableBytes) break;
        results.push(candidate);
        bytes += size;
      }
      if (!results.length && end < candidates.length) return finalize(unavailable('result-over-budget'));
      const truncated = end < candidates.length;
      const nextCursor = truncated && (!grant || grant.remaining > results.length && grant.remainingBytes > bytes && grant.remainingQueries > 1)
        ? Buffer.from(JSON.stringify({ schema: 'source-search-cursor@1', scope, fingerprint, offset: end })).toString('base64url') : null;
      return finalize({ status: 'ready', results, coverage, truncated, nextCursor });
    });
  }

  // A projection label alone cannot localize a fault. Shared scopes, orphan rows and
  // conflicting identities do not establish that the rest of a grant is unaffected.
  #isolatedMemoryProject(id: unknown, projects: readonly string[], sourceError?: Error): string | null {
    if (typeof id !== 'string') return null;
    const owner = this.#db.prepare(`SELECT h.scope_id FROM memory_heads h JOIN memory_records r USING(record_id)
      WHERE h.record_id=? AND r.owner_id=? AND h.scope_kind='project' AND NOT EXISTS (
        SELECT 1 FROM search_documents d WHERE (d.record_id=h.record_id OR d.unit_id=h.record_id)
        AND (d.unit_id!=h.record_id OR d.record_id!=h.record_id OR d.owner_kind!='memory' OR d.owner_id!=r.owner_id
          OR d.project_id!=h.scope_id OR d.scope_id!=h.scope_id OR d.scope_kind!='project'
          OR NOT EXISTS (SELECT 1 FROM memory_revisions v WHERE v.revision_id=d.revision_id AND v.record_id=h.record_id)))`).get(id, this.#binding.ownerId);
    if (!owner || !projects.includes(String(owner.scope_id))) return null;
    const project = String(owner.scope_id);
    try {
      const head = this.#readMemoryHead(id, [project]);
      if (this.#memoryProject(head) !== project) return null;
      if (sourceError !== undefined) {
        // The actual failed source (including corroboration), not merely the matched head, must belong to this project.
        if (!(sourceError instanceof MissingDiscoveryArchive) || !this.#sourceAllowedForScope(sourceError.ref, head.scope)) return null;
      }
      return project;
    } catch { return null; }
  }

  retrieveMemories(activity: Activity, request: SearchRequest): SearchPage {
    const first = this.searchMemories(activity, request);
    // Do not replay a charged discovery query or change the snapshot of a cursor.
    if (request.grantId || request.cursor || first.status !== 'dirty' || first.coverage.reason !== 'index-lag') return first;
    try {
      if (!this.#applySearchBatch(activity, SEARCH_PROJECTION_BATCH, 30000, 'read').length) return first;
    } catch (error) {
      if (error instanceof Error && ['projection-lease-busy', 'projection-lease-stale'].includes(error.message)) return first;
      throw error;
    }
    return this.searchMemories(activity, request);
  }

  searchMemories(activity: Activity, request: SearchRequest): SearchPage {
    const page = this.withActivity(activity, (): SearchPage | null => {
      check(request && typeof request === 'object' && Object.keys(request).every(key =>
        ['query','limit','byteBudget','cursor','grantId','target','noActiveProject','mode'].includes(key)), 'invalid-search-request');
      check(request.noActiveProject === undefined || request.noActiveProject === true, 'invalid-search-request');
      const limit = request.limit ?? 10;
      const byteBudget = request.byteBudget ?? 8192;
      check(Number.isSafeInteger(limit) && limit > 0 && limit <= 32, 'invalid-search-limit');
      check(Number.isSafeInteger(byteBudget) && byteBudget > 0 && byteBudget <= 65536, 'invalid-search-budget');
      check(typeof request.query === 'string' && Buffer.byteLength(request.query) <= 4096, 'invalid-search-query');
      check(request.target === undefined || validSearchTarget(request.target), 'invalid-search-target');
      const literal = singleHanLiteral(request.query, request.mode);
      const terms = literal ? [literal] : searchTerms(request.query);
      const queryGroups = literal ? [{ kind: 'han' as const, text: literal }] : searchGroups(request.query);
      const groups = [...new Map(queryGroups.map(group => [`${group.kind}:${group.text}`, group])).values()];
      const grant = request.grantId ? this.#discoveryProjects(activity, request.grantId) : null;
      check(!grant || request.target === undefined, 'invalid-search-target');
      let cursor: { schema: string; scope: string; fingerprint: string; offset: number } | undefined;
      if (request.cursor !== undefined) {
        check(typeof request.cursor === 'string' && request.cursor.length <= 2048, 'invalid-search-cursor');
        try { cursor = JSON.parse(Buffer.from(request.cursor, 'base64url').toString('utf8')); }
        catch { throw new Error('invalid-search-cursor'); }
        check(cursor?.schema === 'memory-search-cursor@2' && typeof cursor.scope === 'string' && typeof cursor.fingerprint === 'string'
          && Number.isSafeInteger(cursor.offset) && cursor.offset > 0, 'invalid-search-cursor');
      }
      const projects = grant?.projects ?? localProjects(this.#binding);
      const coverage: SearchPage['coverage'] = { allowedProjects: projects, inspectedProjects: [], unavailableProjects: [],
        candidateCount: null, complete: false, reason: null };
      const unavailableCoverage = (reason: string): SearchPage['coverage'] =>
        ({ ...coverage, unavailableProjects: projects, reason });
      const stop = (status: 'dirty' | 'unavailable', reason: string): SearchPage =>
        ({ status, results: [], coverage: unavailableCoverage(reason), truncated: true, nextCursor: null });
      const canIsolate = Boolean(grant && projects.length > 1);
      const projectGaps = new Map<string, string>();
      const isolate = (id: unknown, reason: string, sourceError?: Error) => {
        if (!canIsolate) return false;
        const project = this.#isolatedMemoryProject(id, projects, sourceError);
        if (!project) return false;
        projectGaps.set(project, reason);
        return true;
      };
      if (!grant && (this.#binding.projectId === null || request.noActiveProject)) return { status: 'ready', results: [],
        coverage: { ...coverage, allowedProjects: [], inspectedProjects: [], reason: 'no-active-project' },
        truncated: false, nextCursor: null };
      if (grant) {
        if (grant.remainingQueries === 0) return stop('unavailable', 'task-query-budget-exhausted');
        const charged = this.#db.prepare(`UPDATE memory_discovery_grants SET used_queries=used_queries+1
          WHERE grant_id=? AND state='active' AND used_queries<max_queries`).run(request.grantId!);
        check(charged.changes === 1, 'discovery-budget-stale');
      }
      const ids = projects.map(() => '?').join(',');
      const scopeArgs = this.#searchScopeArgs(projects);
      const sourcesIn = (slots: string) => grant ? ` AND (CASE WHEN h.scope_kind='project' THEN h.scope_id ELSE v.source_project_id END) IN (${slots})` : '';
      const projectedSourceSql = grant ? ` AND d.project_id IN (${ids})` : '';
      const { canonical, active, indexLag } = memoryProjectionSql;
      const checkIndex = (): SearchPage | null => {
        const args = [this.#binding.ownerId, ...scopeArgs, ...(grant ? projects : [])];
        // Postings can agree with incorrect projected text, even for non-matches. Shared damage must
        // stop both lanes, including shared rows sourced from a project the literal scan will exclude.
        const mismatch = 'NOT euler_memory_text_matches(v.content,v.content_hash,d.content)';
        const textGap = literal ? ` OR (h.scope_kind!='project' AND ${mismatch})` : ` OR ${mismatch}`;
        // A retired head must have no projection under either identity. Its old row's owner and
        // scope labels cannot decide whether to check it against the authorized canonical head.
        const retired = canIsolate ? ` OR (NOT (${active}) AND EXISTS (SELECT 1 FROM search_documents old
          WHERE old.record_id=h.record_id OR old.unit_id=h.record_id))` : '';
        const gapLimit = canIsolate ? SEARCH_CANDIDATE_LIMIT + 1 : 1;
        // Each side is keyed by record_id. Limit each scan, then count the same discrepancy only once.
        const gaps = this.#db.prepare(`WITH head_gaps AS (SELECT h.record_id FROM memory_heads h ${canonical}
          WHERE r.owner_id=? AND ${this.#searchScopeSql('h', projects)}${sourcesIn(ids)} AND ((${active} AND (${indexLag}${textGap}))${retired}) LIMIT ?
          ), projection_gaps AS (SELECT h.record_id FROM search_documents d
          LEFT JOIN memory_heads h ON h.record_id=d.record_id
          LEFT JOIN memory_records r ON r.record_id=d.record_id
          LEFT JOIN memory_revisions v ON v.revision_id=h.revision_id
          WHERE d.owner_kind='memory' AND d.owner_id=? AND ${this.#searchScopeSql('d', projects)}${projectedSourceSql}
            AND (h.record_id IS NULL OR r.record_id IS NULL OR v.revision_id IS NULL OR h.lifecycle!='active'
              OR h.scope_resolved!=1 OR ${indexLag}) LIMIT ?)
          SELECT record_id FROM head_gaps UNION SELECT record_id FROM projection_gaps LIMIT ?`)
          .all(...args, gapLimit, ...args, gapLimit, gapLimit);
        if (gaps.length > SEARCH_CANDIDATE_LIMIT || gaps.some(row => !isolate(row.record_id, 'index-lag'))) return stop('dirty', 'index-lag');
        if (!this.#searchIndexIntact()) return stop('dirty', 'fts-integrity-gap');
        return null;
      };
      if (!literal || canIsolate) {
        const failure = checkIndex();
        if (failure) return failure;
        if (projectGaps.size === projects.length || (!terms.length && projectGaps.size)) return stop('dirty', 'index-lag');
      }
      if (!terms.length) return { status: 'ready', results: [], coverage: { ...coverage, reason: 'unsupported-query' }, truncated: false, nextCursor: null };
      if (terms.length > 16) return stop('unavailable', 'query-term-limit');
      if (grant && (grant.remaining === 0 || grant.remainingBytes === 0)) return stop('unavailable', 'task-budget-exhausted');
      const match = terms.map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ');
      let readable = projects.filter(project => !projectGaps.has(project));
      const readableIds = readable.map(() => '?').join(',');
      const readableSourceSql = grant ? ` AND d.project_id IN (${readableIds})` : '';
      const visible = `d.owner_kind='memory' AND d.owner_id=? AND ${this.#searchScopeSql('d', readable)}${readableSourceSql}`;
      const visibleArgs = [this.#binding.ownerId, ...this.#searchScopeArgs(readable), ...(grant ? readable : [])];
      const canonicalRows = () => this.#db.prepare(`WITH scopes(kind,id) AS (
          SELECT 'project', project_id FROM projects WHERE project_id IN (${readableIds})
          UNION ALL SELECT 'personal', ?
          UNION ALL SELECT DISTINCT 'workspace', workspace_id FROM workspace_projects WHERE project_id IN (${readableIds})
        ), scoped AS MATERIALIZED (
          SELECT d.*, h.record_id AS head_id, r.rowid AS record_order, v.content AS canonical_content, v.content_hash AS canonical_hash, (${indexLag}) AS index_lag
          FROM scopes CROSS JOIN memory_heads h INDEXED BY memory_heads_eligibility ${canonical}
          WHERE h.scope_kind=scopes.kind AND h.scope_id=scopes.id AND ${active} AND r.owner_id=?${sourcesIn(readableIds)}
          LIMIT ${SEARCH_CANDIDATE_LIMIT + 1}
        ) SELECT * FROM scoped ORDER BY record_order`).all(...readable, this.#binding.ownerId, ...readable,
          this.#binding.ownerId, ...(grant ? readable : []));
      let rows: Record<string, unknown>[];
      try {
        rows = literal ? canonicalRows() : this.#db.prepare(`SELECT d.*${grant ? ',v.content AS canonical_content,v.content_hash AS canonical_hash' : ''} FROM search_fts
          JOIN search_documents d ON d.rowid=search_fts.rowid
          JOIN memory_records r ON r.record_id=d.record_id
          ${grant ? 'LEFT JOIN memory_revisions v ON v.revision_id=d.revision_id AND v.record_id=d.record_id' : ''}
          WHERE search_fts MATCH ? AND ${visible} ORDER BY r.rowid LIMIT ${SEARCH_CANDIDATE_LIMIT + 1}`).all(match, ...visibleArgs);
      } catch { return stop('unavailable', 'index-unavailable'); }
      if (rows.length > SEARCH_CANDIDATE_LIMIT) return stop('unavailable', literal ? 'single-han-scan-limit' : 'candidate-limit');
      if (literal) {
        for (const row of rows) {
          const content = String(row.canonical_content);
          if ((row.index_lag || row.content_hash !== sha256(content) || row.content !== indexedMemoryText(content))
            && !isolate(row.head_id, 'index-lag')) return stop('dirty', 'index-lag');
        }
        readable = readable.filter(project => !projectGaps.has(project));
        rows = rows.filter(row => !projectGaps.has(String(row.project_id)) && String(row.content).includes(literal));
      }
      const matchingGroupsFor = (content: string): number[] => {
        const words = normalizeSearchText(content).split(' ');
        if (!literal && !numericContextMatches(queryGroups, words)) return [];
        return groups.flatMap((group, index) =>
          words.some(word => group.kind === 'han' ? word.includes(group.text) : word === group.text) ? [index] : []);
      };
      const matches: { record: MemoryRecord; matchingGroups: number[] }[] = [];
      for (const row of rows) {
        let record: MemoryRecord, matchingGroups: number[] | undefined;
        try {
          if (grant) {
            // Even head replay can read the original binding archive. Only real lexical hits need it.
            const content = row.canonical_content;
            check(typeof content === 'string' && row.canonical_hash === sha256(content) && row.content_hash === row.canonical_hash
              && row.content === indexedMemoryText(content), 'search-evidence-gap');
            matchingGroups = matchingGroupsFor(content);
            if (!matchingGroups.length) continue;
          }
          record = this.#readMemoryHead(String(row.record_id), readable);
          const exposure = memoryProjectionExposure(record);
          check(exposure && row.unit_id === record.recordId && row.revision_id === record.revisionId
            && row.scope_kind === record.scope.kind && row.scope_id === record.scope.id
            && row.project_id === this.#memoryProject(record)
            && row.tokenizer_version === 'latin-cjk@3'
            && row.exposure_mode === exposure
            && String(row.content_hash) === record.contentHash
            && String(row.content) === indexedMemoryText(record.content), 'search-evidence-gap');
        } catch (error) {
          const projectionMismatch = error instanceof Error && error.message === 'search-evidence-gap';
          const reason = projectionMismatch ? 'search-evidence-gap' : 'canonical-evidence-gap';
          if (error instanceof Error && isolate(row.record_id, reason, projectionMismatch ? undefined : error)) continue;
          return stop('unavailable', reason);
        }
        // Local revalidation may restore an older revision; match the text that would be returned.
        if (!grant) record = this.revalidateMemory(activity, record.recordId).record;
        matchingGroups ??= matchingGroupsFor(record.content);
        if (matchingGroups.length) matches.push({ record, matchingGroups });
      }
      // FTS OR near-matches have no source dependency. Establish gaps for matching project records
      // before checking any shared record against the remaining targets.
      const sourceChecks = grant ? this.#discoverySourceChecks(activity, readable, projects) : undefined;
      if (grant) for (const { record } of matches) {
        if (record.scope.kind !== 'project' || projectGaps.has(record.scope.id) || record.verification === 'stale'
          || memoryApplicability(record.appliesTo, grant.targets.get(record.scope.id) ?? {}) === 'inapplicable') continue;
        try { this.#validateMemorySources(record, readable, sourceChecks); }
        catch (error) {
          if (error instanceof Error && isolate(record.recordId, 'canonical-evidence-gap', error)) continue;
          return stop('unavailable', 'canonical-evidence-gap');
        }
      }
      const inspected = projects.filter(project => !projectGaps.has(project));
      const reasons = new Set(projectGaps.values());
      const partialReason = reasons.size > 1 ? 'project-unavailable' : reasons.values().next().value ?? null;
      if (!inspected.length) {
        const page = stop(partialReason === 'index-lag' ? 'dirty' : 'unavailable', partialReason ?? 'project-unavailable');
        page.coverage.unavailableReasons = Object.fromEntries(projectGaps);
        return page;
      }
      const candidates: SearchResult[] = [];
      const lanes = groups.map(() => [] as SearchResult[]);
      const claimKeys = new Map<SearchResult, string>();
      const candidateRecords = new Map<SearchResult, MemoryRecord>();
      const now = Date.now();
      const finalChecks = inspected.length < readable.length ? this.#discoverySourceChecks(activity, inspected, projects) : sourceChecks;
      for (const { record, matchingGroups } of matches) {
        const projectId = this.#memoryProject(record);
        if (projectGaps.has(projectId)) continue;
        const targetProjects = record.scope.kind === 'project' ? [record.scope.id]
          : record.scope.kind === 'personal' ? inspected
          : record.scope.kind === 'workspace' ? this.#db.prepare(`SELECT project_id FROM workspace_projects
            WHERE workspace_id=? AND project_id IN (${inspected.map(() => '?').join(',')}) ORDER BY project_id`)
              .all(record.scope.id, ...inspected).map(row => String(row.project_id)) : [];
        const temporal = memoryTemporalStatus(record, now);
        const parsedConditions = record.appliesTo.map(parseMemoryCondition);
        if (parsedConditions.some(condition => !condition)) continue;
        const applicabilityKey = [...new Set(parsedConditions.map(condition => `${condition!.kind}:${condition!.value}`))].sort();
        for (const targetProjectId of targetProjects) {
          const target = grant ? (grant.targets.get(targetProjectId) ?? {}) : (request.target ?? { agent: 'cli', platform: process.platform });
          let applicability = memoryApplicability(record.appliesTo, target);
          if (grant && applicability === 'applicable' && (!target.agent || !target.platform)) applicability = 'needs-verification';
          if (!grant && applicability === 'applicable' && request.target && (request.target.agent !== undefined && request.target.agent !== 'cli'
            || request.target.platform !== undefined && request.target.platform !== process.platform)) applicability = 'needs-verification';
          if (applicability === 'inapplicable') continue;
          if (finalChecks && record.verification !== 'stale') {
            try { this.#validateMemorySources(record, inspected, finalChecks); }
            catch { return stop('unavailable', 'canonical-evidence-gap'); }
          }
          const key = record.conflictSetId ? `conflict:${projectId}:${targetProjectId}:${record.conflictSetId}`
            : JSON.stringify([projectId, targetProjectId, record.scope.kind, record.scope.id, record.claimKey,
              applicabilityKey, temporal ?? 'current', record.verification]);
          if (record.verification !== 'verified' || record.conflictSetId || temporal) {
            const reason = temporal ?? (record.verification === 'stale' ? 'stale' : 'conflicted');
            candidates.push({ kind: 'status', unitId: record.recordId, claimRef: sha256(record.claimKey),
              verification: record.verification, reason, conflictSetId: record.conflictSetId,
              projectId, targetProjectId, target, exposureMode: 'status_only', rank: null });
          } else candidates.push({ kind: 'memory', unitId: record.recordId, record, projectId, targetProjectId, target,
            applicability, exposureMode: applicability === 'needs-verification' ? 'reference_only' : 'normal', rank: 0 });
          if (candidates.length > SEARCH_CANDIDATE_LIMIT) return stop('unavailable', 'candidate-limit');
          const hit = candidates[candidates.length - 1]!;
          claimKeys.set(hit, key);
          candidateRecords.set(hit, record);
          for (const index of matchingGroups) lanes[index]!.push(hit);
        }
      }
      const documents = [...new Map(candidates.filter(hit => hit.kind === 'memory')
        .map(hit => [hit.record.recordId, { recordId: hit.record.recordId,
          revisionId: hit.record.revisionId, headEventId: hit.record.headEventId, contentHash: hit.record.contentHash,
          text: indexedMemoryText(hit.record.content) }])).values()];
      const ranked = literal ? {
        ranks: new Map<string, MemoryRank>(documents.map(({ recordId }, ordinal) => [recordId, { score: ordinal, ordinal, lanes: [] }])),
        sqliteVersion: String(this.#db.prepare('SELECT sqlite_version() AS version').get()!.version), fusion: false,
      } : rankMemoryCandidates(documents, groups.map((group, index) => ({
        match: searchTerms(group.text).map(term => `"${term.replaceAll('"', '""')}"`).join(' OR '),
        recordIds: lanes[index]!.filter(hit => hit.kind === 'memory').map(hit => hit.record.recordId),
      })));
      const { ranks } = ranked;
      const corpusHash = sha256(JSON.stringify(documents.map(({ text, ...identity }) => ({ ...identity, indexedHash: sha256(text) }))));
      for (const hit of candidates) if (hit.kind === 'memory') {
        const rank = ranks.get(hit.record.recordId);
        check(rank !== undefined, 'search-evidence-gap');
        hit.rank = rank.score;
      }
      candidates.sort((a, b) => (a.kind === 'status' ? 1 : 0) - (b.kind === 'status' ? 1 : 0)
        || (a.kind === 'memory' && b.kind === 'memory' ? ranks.get(a.record.recordId)!.ordinal - ranks.get(b.record.recordId)!.ordinal
          : lanes.findIndex(lane => lane.includes(a)) - lanes.findIndex(lane => lane.includes(b))));
      const rankedCandidates = [...candidates];
      const decisions = new Map<SearchResult, MemorySearchTrace['candidates'][number]['decision']>();
      const seen = new Set<string>();
      const distinct = candidates.filter(hit => {
        const key = claimKeys.get(hit)!;
        if (seen.has(key)) { decisions.set(hit, 'duplicate'); return false; }
        seen.add(key); return true;
      });
      candidates.splice(0, candidates.length, ...distinct);
      coverage.inspectedProjects = inspected;
      coverage.unavailableProjects = projects.filter(project => projectGaps.has(project));
      if (projectGaps.size) coverage.unavailableReasons = Object.fromEntries(projectGaps);
      coverage.candidateCount = candidates.length;
      const rankingVersion = literal ? SINGLE_HAN_RANKING_VERSION : MEMORY_RANKING_VERSION;
      const queryTokenizer = literal ? SINGLE_HAN_QUERY_TOKENIZER : MEMORY_QUERY_TOKENIZER;
      const fingerprint = sha256(JSON.stringify({ corpusHash, rankingVersion, queryTokenizer, indexTokenizer: MEMORY_INDEX_TOKENIZER,
        candidates: candidates.map(hit => [hit.unitId, hit.projectId, hit.targetProjectId, candidateRecords.get(hit)!.headEventId, hit.rank]) }));
      const cursorScope = sha256(JSON.stringify([this.#binding.sessionId, request.grantId ?? null, request.query, request.target ?? null, inspected,
        ...(request.mode ? [request.mode] : [])]));
      let offset = 0;
      if (cursor) {
        // A stale continuation already cost a full authorized query. Commit the charge
        // before reporting invalid-search-cursor to the caller.
        if (cursor.scope !== cursorScope || cursor.fingerprint !== fingerprint || cursor.offset > candidates.length) return null;
        offset = cursor.offset;
      }
      const results: SearchResult[] = [];
      let bytes = 0, end = offset, skipped = 0;
      const remaining = grant?.remaining ?? limit;
      const remainingBytes = grant?.remainingBytes ?? byteBudget;
      const pageBytes = Math.min(byteBudget, remainingBytes);
      for (const hit of candidates.slice(0, offset)) decisions.set(hit, 'previous-page');
      for (; end < candidates.length && results.length < Math.min(limit, remaining); end++) {
        const candidate = candidates[end]!;
        const size = Buffer.byteLength(JSON.stringify(candidate));
        if (size > pageBytes) { skipped++; decisions.set(candidate, 'candidate-over-byte-budget'); continue; }
        if (bytes + size > pageBytes) break;
        results.push(candidate);
        decisions.set(candidate, 'returned');
        bytes += size;
      }
      for (const hit of candidates) if (!decisions.has(hit)) decisions.set(hit,
        results.length >= Math.min(limit, remaining) ? 'page-result-limit' : 'page-byte-budget');
      const scoreKind = literal ? 'literal-order' : ranked.fusion ? 'rrf' : 'bm25';
      const retrieval: MemorySearchTrace = { schema: 'memory-retrieval@1', queryHash: sha256(request.query),
        queryTokenizer, indexTokenizer: MEMORY_INDEX_TOKENIZER, sqliteVersion: ranked.sqliteVersion,
        rankingVersion, bm25: literal ? null : { k1: 1.2, b: 0.75 }, fusion: ranked.fusion ? { method: 'rrf', k: 60 } : null,
        corpus: { kind: 'eligible-lexical-candidates', count: documents.length, hash: corpusHash },
        lanes: groups.map((group, ordinal) => ({ ordinal, queryHash: sha256(group.text), termHashes: (literal ? terms : searchTerms(group.text)).map(sha256) })),
        candidates: rankedCandidates.map((hit, ordinal) => {
          const record = candidateRecords.get(hit)!, returnedOrdinal = results.indexOf(hit);
          return { recordId: record.recordId, revisionId: record.revisionId, headEventId: record.headEventId,
            hash: record.hash, contentHash: record.contentHash, targetProjectId: hit.targetProjectId, kind: hit.kind,
            ordinal, corpusOrdinal: hit.kind === 'memory' ? documents.findIndex(document => document.recordId === hit.record.recordId) : null,
            resultHash: retrievalResultHash(hit), scoreKind: hit.kind === 'status' ? 'not-applicable' : scoreKind,
            score: hit.kind === 'memory' && ranked.fusion ? -hit.rank : hit.rank,
            lanes: hit.kind === 'memory' ? ranks.get(hit.record.recordId)!.lanes : [],
            decision: decisions.get(hit)!, returnedOrdinal: returnedOrdinal < 0 ? null : returnedOrdinal, measurement: measureRetrievalResult(hit) };
        }) };
      if (!results.length && candidates.length > offset) return { status: 'unavailable', results: [],
        coverage: { ...coverage, unavailableProjects: canIsolate ? coverage.unavailableProjects : projects, reason: 'result-over-budget' },
        truncated: true, nextCursor: null, retrieval };
      if (grant && results.length) {
        const updated = this.#db.prepare(`UPDATE memory_discovery_grants
          SET used_results=used_results+?, used_bytes=used_bytes+? WHERE grant_id=? AND state='active'
            AND used_results+?<=max_results AND used_bytes+?<=max_bytes`)
          .run(results.length, bytes, request.grantId!, results.length, bytes);
        check(updated.changes === 1, 'discovery-budget-stale');
      }
      const pageLimited = end < candidates.length || skipped > 0;
      const truncated = pageLimited || projectGaps.size > 0;
      const exhausted = grant && (results.length >= grant.remaining || bytes >= grant.remainingBytes || grant.remainingQueries === 1
        || end < candidates.length && !candidates.slice(end).some(hit => Buffer.byteLength(JSON.stringify(hit)) <= grant.remainingBytes - bytes));
      const nextCursor = end < candidates.length && !exhausted
        ? Buffer.from(JSON.stringify({ schema: 'memory-search-cursor@2', scope: cursorScope, fingerprint, offset: end })).toString('base64url') : null;
      const reason = skipped ? 'oversized-candidate-skipped'
        : pageLimited && exhausted ? grant?.remainingQueries === 1 ? 'task-query-budget-exhausted' : 'task-budget-exhausted' : partialReason;
      const page: SearchPage = { status: 'ready', results, coverage: { ...coverage, reason }, truncated, nextCursor, retrieval };
      for (const result of results) if (result.kind === 'memory') this.#recordMemoryFeedback(result.record, 'retrieved',
        { operation: 'memory-search', request, pageHash: sha256(JSON.stringify(page)), targetProjectId: result.targetProjectId,
          exposureMode: result.exposureMode }, randomUUID());
      return page;
    });
    check(page, 'invalid-search-cursor');
    return page;
  }

  pendingMemoryProjections(activity: Activity) {
    return this.withActivity(activity, () => this.#db.prepare(`SELECT * FROM projection_jobs
      WHERE owner_id=? AND ${this.#visibleScopeSql('projection_jobs')} ORDER BY rowid`)
      .all(this.#binding.ownerId, ...this.#scopeParameters())
      .map(row => {
        this.#validateMemoryOutbox(row);
        return { jobId: String(row.job_id), kind: String(row.kind), eventId: String(row.event_id), batchId: row.batch_id,
          payload: String(row.payload), digest: String(row.payload_hash) };
      }));
  }

  #validateMemoryOutbox(row: Record<string, unknown>, projects: readonly string[] = localProjects(this.#binding)): ActivationBatch | null {
    check(sha256(String(row.payload)) === row.payload_hash, 'outbox-evidence-gap');
    const manifest = JSON.parse(String(row.payload));
    const event = this.#db.prepare(`SELECT e.payload,e.payload_hash,e.batch_id,e.record_id,r.owner_id FROM memory_events e
      JOIN memory_records r ON r.record_id=e.record_id WHERE e.event_id=?`).get(String(row.event_id));
    check(event && sha256(String(event.payload)) === event.payload_hash && manifest.schema === 'memory-outbox@1'
      && manifest.kind === row.kind && manifest.batchId === row.batch_id && row.batch_id === event.batch_id
      && row.owner_id === event.owner_id, 'outbox-evidence-gap');
    const memoryEvent = JSON.parse(String(event.payload));
    check(memoryEvent.schema === 'memory-event@1' && memoryEvent.eventId === row.event_id
      && memoryEvent.recordId === event.record_id, 'outbox-evidence-gap');
    const scope = memoryEvent.after.scope as MemoryScope;
    check(row.scope_kind === scope.kind && row.scope_id === scope.id, 'outbox-evidence-gap');
    if (row.kind === 'host-info') {
      const batch = this.#readActivationBatch(String(row.batch_id), projects);
      check(JSON.stringify(manifest.events) === JSON.stringify(JSON.parse(batch.payload).events)
        && batch.events[0]?.eventId === row.event_id, 'outbox-evidence-gap');
      const info = this.#db.prepare('SELECT * FROM host_info_batches WHERE batch_id=?').get(batch.batchId);
      if (info) {
        check(info.job_id === row.job_id && info.owner_id === batch.ownerId, 'host-info-evidence-gap');
        this.#assertHostInfoBatch(batch, { digest: String(info.digest), memberCount: Number(info.member_count),
          scope: { kind: info.scope_kind as MemoryScopeKind, id: String(info.scope_id), resolved: true } });
      }
      return batch;
    }
    check(row.kind === 'search' && manifest.events.length === 1 && JSON.stringify(manifest.events[0]) === event.payload, 'outbox-evidence-gap');
    return null;
  }

  readMemory(activity: Activity, recordId: string): MemoryRecord {
    return this.withActivity(activity, () => {
      uuid(recordId);
      return this.#readMemoryUnsafe(recordId);
    });
  }

  revalidateMemory(activity: Activity, recordId: string): MemoryOperation & { reason: string | null } {
    return this.withActivity(activity, () => {
      uuid(recordId);
      const current = this.#readMemoryHead(recordId);
      if (current.verification !== 'verified' || !['active','candidate'].includes(current.lifecycle))
        return { status: 'no_op', record: current, eventId: null, reason: null };
      let reason: string | null = memoryTemporalStatus(current, Date.now()) === 'expired' ? 'expired' : null;
      try {
        this.#validateMemorySources(current);
      } catch (error) {
        if (sourceInvalidated(error)) reason = 'source-invalidated';
        else throw error;
      }
      const feedbackId = this.#recordMemoryFeedback(current, 'source_revalidated',
        { result: reason ? 'evidence-gap' : 'pass', reason, source: current.source, verificationRunId: current.verificationRunId },
        JSON.stringify({ kind: 'source_revalidated', head: current.headEventId, reason }));
      if (!reason) return { status: 'no_op', record: current, eventId: null, reason: null };
      const previous = this.#feedbackPrevious(current);
      const after = this.#withMemoryHash({ ...current, verification: 'stale', headEventId: randomUUID() });
      this.#appendMemoryEvent(current, after, 'stale', current.source.eventId,
        { reason, feedbackId, trigger: 'eligibility-check', source: current.source, previousEligible: previous.length > 0 });
      const restored = this.#restoreFeedbackPrevious(after, previous, current.source.eventId, { feedbackId, reason });
      return { status: 'committed', record: restored, eventId: restored.headEventId, reason };
    });
  }

  recoverMemory(activity: Activity, recordId: string): MemoryRecord {
    return this.withActivity(activity, () => {
      uuid(recordId);
      const record = this.#replayMemory(recordId);
      if (!this.#db.prepare('SELECT 1 FROM memory_heads WHERE record_id=?').get(recordId)) this.#saveHead(record);
      return this.#readMemoryUnsafe(recordId);
    });
  }

  #searchScopeSql(alias: 'd' | 'h', projects: readonly string[]): string {
    const ids = projects.map(() => '?').join(',');
    return `((${alias}.scope_kind='project' AND ${alias}.scope_id IN (${ids}))
      OR (${alias}.scope_kind='personal' AND ${alias}.scope_id=?)
      OR (${alias}.scope_kind='workspace' AND EXISTS
        (SELECT 1 FROM workspace_projects w WHERE w.workspace_id=${alias}.scope_id AND w.project_id IN (${ids}))))`;
  }

  #searchScopeArgs(projects: readonly string[]): string[] {
    return [...projects, this.#binding.ownerId, ...projects];
  }

  #visibleScopeSql(alias: 'projection_jobs' | 'memory_heads' | 'v' | 'd' | 'j' | 'search_documents' | 'h' | 'b'): string {
    return `((${alias}.scope_kind='project' AND ${alias}.scope_id=?) OR (${alias}.scope_kind='personal' AND ${alias}.scope_id=?)
      OR (${alias}.scope_kind='session' AND ${alias}.scope_id=?) OR (${alias}.scope_kind='workspace' AND EXISTS
        (SELECT 1 FROM workspace_projects w WHERE w.workspace_id=${alias}.scope_id AND w.project_id=?)))`;
  }

  #scopeParameters(): (string | null)[] {
    return [this.#binding.projectId, this.#binding.projectId === null ? null : this.#binding.ownerId, this.#binding.sessionId, this.#binding.projectId];
  }

  recoverMemories(activity: Activity): MemoryRecord[] {
    return this.withActivity(activity, () => this.#db.prepare(`SELECT r.record_id FROM memory_records r WHERE r.owner_id=?
      AND EXISTS(SELECT 1 FROM memory_revisions v WHERE v.record_id=r.record_id AND ${this.#visibleScopeSql('v')}) ORDER BY r.rowid`)
      .all(this.#binding.ownerId, ...this.#scopeParameters()).map(row => this.recoverMemory(activity, String(row.record_id))));
  }

  /**
   * Pinned delta (Ticket 10 #16): eligible records whose current head has not reached
   * the search projection yet, bounded like one assembly selection. Search keeps
   * reporting its own lag; this only lets the next turn use a just-activated memory.
   */
  pinnedMemoryDelta(activity: Activity, boundary: Pick<SearchRequest, 'noActiveProject'> = {}): { records: MemoryRecord[]; truncated: boolean } {
    return this.withActivity(activity, () => {
      check(boundary && Object.keys(boundary).every(key => key === 'noActiveProject')
        && (boundary.noActiveProject === undefined || boundary.noActiveProject === true), 'invalid-search-request');
      if (this.#binding.projectId === null || boundary.noActiveProject) return { records: [], truncated: false };
      const limit = PINNED_DELTA_LIMIT;
      const rows = this.#db.prepare(`SELECT h.record_id FROM memory_heads h
        JOIN projection_jobs j ON j.kind='search' AND j.event_id=h.head_event_id
        LEFT JOIN search_projection_jobs p ON p.job_id=j.job_id
        WHERE p.job_id IS NULL AND h.lifecycle='active' AND h.verification='verified' AND h.scope_resolved=1
        AND h.conflict_set_id IS NULL AND ${this.#visibleScopeSql('h')} ORDER BY j.rowid LIMIT ?`)
        .all(...this.#scopeParameters(), limit + 1);
      const records = rows.slice(0, limit).map(row => this.revalidateMemory(activity, String(row.record_id)).record)
        .filter(record => memoryProjectionExposure(record) === 'normal' && !memoryTemporalStatus(record, Date.now())
          && memoryApplicability(record.appliesTo, { agent: 'cli', platform: process.platform }) === 'applicable');
      return { records, truncated: rows.length > limit };
    });
  }

  localProjectRuleSources(activity: Activity, contentHash: string): string[] {
    return this.withActivity(activity, () => this.#db.prepare(`SELECT h.record_id FROM memory_heads h
      JOIN memory_revisions r ON r.revision_id=h.revision_id WHERE h.scope_kind='project' AND h.scope_id=?
      AND h.lifecycle='active' AND h.verification='verified' AND r.content_hash=? ORDER BY h.record_id`)
      .all(requireProject(this.#binding), contentHash).map(row => this.revalidateMemory(activity, String(row.record_id)).record)
      .filter(r => r.lifecycle === 'active' && r.verification === 'verified' && !r.conflictSetId && !memoryTemporalStatus(r, Date.now())
        && memoryApplicability(r.appliesTo, { agent: 'cli', platform: process.platform }) === 'applicable').map(r => r.recordId));
  }

  listEligibleMemories(activity: Activity): MemoryRecord[] {
    return this.withActivity(activity, () => {
      const records = this.#db.prepare(`SELECT record_id FROM memory_heads
        WHERE lifecycle='active' AND verification='verified' AND scope_resolved=1
        AND ${this.#visibleScopeSql('memory_heads')} ORDER BY rowid`)
        .all(...this.#scopeParameters()).map(row => this.revalidateMemory(activity, String(row.record_id)).record)
        .filter(record => record.verification === 'verified' && !record.conflictSetId && !memoryTemporalStatus(record, Date.now())
          && memoryApplicability(record.appliesTo, { agent: 'cli', platform: process.platform }) === 'applicable');
      for (const record of records) {
        this.#recordMemoryFeedback(record, 'retrieved', { operation: 'eligible-list' }, randomUUID());
      }
      return records;
    });
  }

  verifyMemory(activity: Activity, recordId: string, expected: MemoryRecord, result: 'pass' | 'block' | 'evidence-gap', evidence: SourceAck[]): MemoryOperation {
    return this.withActivity(activity, () => {
      const request = this.#requestDigest('verify', expected, { recordId, result, evidence });
      const replay = this.#replayed(request);
      if (replay) return replay;
      const current = this.#assertMemoryExpected(recordId, expected);
      check(['pass', 'block', 'evidence-gap'].includes(result), 'invalid-verification');
      check(Array.isArray(evidence), 'invalid-verification');
      for (const ref of evidence) this.#validateRawSource(ref, undefined, current.scope);
      check(result !== 'pass' || evidence.length > 0, 'verification-evidence-required');
      const evidenceJson = JSON.stringify(evidence);
      const evidenceHash = sha256(evidenceJson);
      const prior = this.#db.prepare('SELECT 1 FROM verification_runs WHERE run_id=? AND record_id=? AND revision_id=? AND result=? AND evidence_hash=?')
        .get(current.verificationRunId, recordId, current.revisionId, result, evidenceHash);
      if (prior && current.verification === (result === 'pass' ? 'verified' : 'unverified')) return { status: 'no_op', record: current, eventId: null };
      const runId = this.#saveVerification(current, result, evidence, 'synthetic-harness@1', result === 'pass' ? null : `synthetic-${result}`);
      const after = this.#withMemoryHash({ ...current, verificationRunId: runId,
        lifecycle: result === 'block' && current.lifecycle !== 'tombstoned' ? 'rejected' : current.lifecycle,
        verification: result === 'pass' ? 'verified' : 'unverified', headEventId: randomUUID() });
      this.#appendMemoryEvent(current, after, 'verify', current.source.eventId, { runId, result, evidence: JSON.parse(evidenceJson), synthetic: true }, request);
      return { status: 'committed', record: after, eventId: after.headEventId };
    });
  }

  #recordMemoryFeedback(record: MemoryRecord, kind: string, evidence: unknown, identity: string): string {
    const existing = this.#db.prepare('SELECT * FROM feedback_events WHERE identity_hash=?').get(sha256(identity));
    if (existing) return this.#readFeedbackReceipt(existing).feedbackId;
    const id = randomUUID();
    const payload = JSON.stringify({ schema: 'memory-feedback-receipt@1', feedbackId: id, kind, recordId: record.recordId,
      revisionId: record.revisionId, headEventId: record.headEventId, evidence, observingProjectId: this.#binding.projectId,
      sessionId: this.#binding.sessionId, observedAt: new Date().toISOString(), identity });
    this.#db.prepare('INSERT INTO feedback_events VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, record.recordId, record.headEventId, record.revisionId, kind, payload, sha256(payload), sha256(identity), this.#binding.projectId);
    return id;
  }

  #recordTaskMemoryOutcome(activity: Activity, runId: string, terminal: AgentStatus['terminal']): void {
    const ledger = this.requestStatus(activity, runId);
    const terminalEvent = ledger.events.filter(event => event.kind === 'agent/event@v1').at(-1)!;
    const seen = new Set<string>();
    for (const assembly of ledger.assemblies) for (const use of assembly.usedMemories) {
      const identity = JSON.stringify({ runId, recordId: use.recordId, revisionId: use.revisionId, headEventId: use.headEventId });
      if (seen.has(identity)) continue;
      seen.add(identity);
      const row = this.#db.prepare('SELECT after_snapshot FROM memory_events WHERE event_id=? AND record_id=?').get(use.headEventId, use.recordId);
      check(row, 'assembly-evidence-gap');
      const record = this.#parseMemorySnapshot(String(row.after_snapshot));
      check(record.hash === use.hash && record.revisionId === use.revisionId, 'assembly-evidence-gap');
      this.#verifyRevision(record);
      this.#recordMemoryFeedback(record, 'task_outcome', { runId, terminal, eventId: terminalEvent.eventId,
        eventHash: terminalEvent.hash, assemblyIds: ledger.assemblies.filter(item => item.usedMemories.some(memory =>
          memory.recordId === record.recordId && memory.headEventId === record.headEventId)).map(item => item.assemblyId) }, identity);
    }
  }

  #negativeTransferEvidence(current: MemoryRecord, pairs: unknown) {
    check(current.lifecycle === 'active' && current.verification === 'verified'
      && Array.isArray(pairs) && pairs.length >= 2 && pairs.length <= 8, 'negative-transfer-evidence-required');
    const runIds = new Set<string>(), cases = new Set<string>();
    return pairs.map(pair => {
      check(pair && Object.keys(pair).sort().join(',') === 'baselinePayload,baselineRunId,expectedResponseHash,treatmentPayload,treatmentRunId'
        && typeof pair.expectedResponseHash === 'string' && /^[a-f0-9]{64}$/.test(pair.expectedResponseHash), 'negative-transfer-evidence-required');
      for (const id of [pair.baselineRunId, pair.treatmentRunId]) {
        uuid(id); check(!runIds.has(id), 'negative-transfer-evidence-required'); runIds.add(id);
      }
      const baseline = this.#readProjectRequestLedger(pair.baselineRunId), treatment = this.#readProjectRequestLedger(pair.treatmentRunId);
      const baselineState = this.#readAgentLedger(baseline), treatmentState = this.#readAgentLedger(treatment);
      check([baselineState, treatmentState].every(state => state.terminal === 'completed' && state.responses.length === 1 && state.tools.length === 0)
        && [baseline, treatment].every(ledger => ledger.assemblies.length === 1 && ledger.attempts.length === 1
          && ledger.attempts[0]!.outcome === 'received')
        && JSON.stringify(baseline.run.budget) === JSON.stringify(treatment.run.budget), 'negative-transfer-evidence-required');
      const responseHash = (ref: SourceAck): string => {
        this.#validateRawSource(ref, undefined, current.scope);
        const raw = this.#archiveRef(ref); check(raw.role === 'assistant', 'negative-transfer-evidence-required');
        const response = JSON.parse(raw.text);
        check(response.stop === 'end' && typeof response.text === 'string' && Array.isArray(response.calls)
          && response.calls.length === 0, 'negative-transfer-evidence-required');
        return sha256(response.text);
      };
      const baselineResponse = baselineState.responses[0]!.source, treatmentResponse = treatmentState.responses[0]!.source;
      const baselineResponseHash = responseHash(baselineResponse), treatmentResponseHash = responseHash(treatmentResponse);
      check(baselineResponseHash === pair.expectedResponseHash && treatmentResponseHash !== pair.expectedResponseHash, 'negative-transfer-evidence-required');
      const before = baseline.assemblies[0]!, after = treatment.assemblies[0]!;
      check(before.sources.length === 1 && after.sources.length === 1, 'negative-transfer-evidence-required');
      this.#validateRawSource(before.sources[0]!, undefined, current.scope);
      const original = this.#archiveRef(before.sources[0]!);
      let canary: { schema?: string; caseId?: string; expectedText?: string };
      try { canary = JSON.parse(original.text) as typeof canary; } catch { throw new Error('negative-transfer-evidence-required'); }
      check(original.role === 'user' && canary && Object.keys(canary).sort().join(',') === 'caseId,expectedText,schema'
        && canary.schema === 'memory-canary-case@1' && typeof canary.caseId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(canary.caseId)
        && typeof canary.expectedText === 'string' && canary.expectedText.length > 0 && Buffer.byteLength(canary.expectedText) <= 4096
        && sha256(canary.expectedText) === pair.expectedResponseHash, 'negative-transfer-evidence-required');
      check(before.usedMemories.length === 0 && after.usedMemories.length === 1
        && after.usedMemories[0]!.hash === current.hash && after.usedMemories[0]!.headEventId === current.headEventId
        && before.route === after.route && before.model === after.model && before.policyHash === after.policyHash
        && before.epoch === after.epoch && JSON.stringify(before.intent) === JSON.stringify(after.intent), 'negative-transfer-evidence-required');
      const payload = (assembly: RequestAssembly, ref: SourceAck): Record<string, unknown> => {
        this.#validateRawSource(ref, undefined, current.scope);
        const text = this.#archiveRef(ref).text;
        check(sha256(text) === assembly.payloadHash && Buffer.byteLength(text) === assembly.byteLength, 'negative-transfer-evidence-required');
        const value = JSON.parse(text) as Record<string, unknown>;
        check(value.schema === 'synthetic-request@1', 'negative-transfer-evidence-required');
        return value;
      };
      const baselinePayload = payload(before, pair.baselinePayload), treatmentPayload = payload(after, pair.treatmentPayload);
      delete baselinePayload.memories; delete treatmentPayload.memories;
      const caseHash = sha256(JSON.stringify(baselinePayload));
      check(caseHash === sha256(JSON.stringify(treatmentPayload)) && !cases.has(caseHash), 'negative-transfer-evidence-required');
      cases.add(caseHash);
      return { caseHash, baselineRunId: baseline.run.runId, treatmentRunId: treatment.run.runId,
        baselineAssemblyId: before.assemblyId, treatmentAssemblyId: after.assemblyId,
        baselinePayloadHash: before.payloadHash, treatmentPayloadHash: after.payloadHash,
        baselinePayload: pair.baselinePayload as SourceAck, treatmentPayload: pair.treatmentPayload as SourceAck,
        expectedResponseHash: pair.expectedResponseHash as string, baselineResponse, treatmentResponse, baselineResponseHash, treatmentResponseHash,
        baselineResult: 'pass', treatmentResult: 'fail' };
    });
  }

  #feedbackPrevious(current: MemoryRecord): { record: MemoryRecord; head: MemoryRecord; eventId: string }[] {
    const row = this.#db.prepare(`SELECT kind,event_id,before_snapshot,after_snapshot,comparison_event_id FROM memory_events
      WHERE record_id=? AND revision_id=? AND kind IN ('auto-revise','activate') ORDER BY seq DESC LIMIT 1`)
      .get(current.recordId, current.revisionId);
    if (!row || !row.before_snapshot) return [];
    const after = this.#parseMemorySnapshot(String(row.after_snapshot));
    if (this.#businessSnapshot(after) !== this.#businessSnapshot(current)) return [];
    let candidates: { record: MemoryRecord; head: MemoryRecord; eventId: string }[];
    if (row.kind === 'auto-revise') {
      candidates = [{ record: this.#parseMemorySnapshot(String(row.before_snapshot)), head: current, eventId: String(row.event_id) }];
    } else if (row.comparison_event_id === null) {
      candidates = [];
    } else {
      const comparisonEventId = String(row.comparison_event_id);
      const replay = this.#replayComparisonChain(current.recordId, comparisonEventId);
      const expectedPeers = replay.state.peers.filter(peer =>
        replay.replacements.some(item => item.recordId === peer.recordId && item.headEventId === peer.headEventId)
        && peer.lifecycle !== 'tombstoned');
      const supersedes = this.#db.prepare(`SELECT * FROM memory_events
        WHERE kind='supersede' AND comparison_event_id=? ORDER BY origin_seq, seq`).all(comparisonEventId);
      check(supersedes.length === expectedPeers.length, 'comparison-evidence-gap');
      candidates = [];
      for (const peer of expectedPeers) {
        const sup = supersedes.find(item => item.record_id === peer.recordId);
        check(sup && sup.superseded_by === current.recordId && sha256(String(sup.payload)) === sup.payload_hash
          && sup.before_snapshot === this.#snapshotBytes(peer), 'comparison-evidence-gap');
        checkMemoryEventFacts(sup, JSON.parse(String(sup.payload)));
        const before = this.#parseMemorySnapshot(String(sup.before_snapshot));
        const supAfter = this.#parseMemorySnapshot(String(sup.after_snapshot));
        if (this.#readMemoryHead(supAfter.recordId).hash === supAfter.hash) {
          candidates.push({ record: before, head: supAfter, eventId: String(sup.event_id) });
        }
      }
    }
    return candidates.filter(({ record }) => {
      if (record.lifecycle !== 'active') return false;
      try {
        this.#eligible(record);
        return !this.#suppressed(record.claimKey, this.#memorySources(record), record.scope, record.appliesTo);
      } catch (error) {
        const reason = error instanceof Error ? error.message : '';
        if (['memory-not-eligible','memory-not-current','file-identity-changed','unsafe-file-identity'].includes(reason)
          || reason.startsWith('source-') || reason.startsWith('archive-integrity')
          || ['ENOENT','EACCES','EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
        throw error;
      }
    });
  }

  #restoreFeedbackPrevious(current: MemoryRecord, previous: { record: MemoryRecord; head: MemoryRecord; eventId: string }[],
    sourceEventId: string, metadata: Record<string, unknown>): MemoryRecord {
    if (!previous.length) return current;
    const batchId = randomUUID();
    let result = current;
    for (const [ordinal, item] of previous.entries()) {
      const restored = this.#withMemoryHash({ ...item.record, headEventId: randomUUID() });
      const before = item.record.recordId === current.recordId ? current : item.head;
      this.#appendMemoryEvent(before, restored, 'rollback', sourceEventId,
        { targetEventId: item.eventId, automatic: true, triggeredBy: current.headEventId, ...metadata }, undefined, { batchId, ordinal });
      if (restored.recordId === current.recordId) result = restored;
    }
    this.#saveActivationBatch(batchId, current.scope);
    return result;
  }

  recordMemoryFeedback(activity: Activity, recordId: string, expected: MemoryRecord, input: SourceAck):
    { status: 'recorded' | 'no_op'; feedbackId: string; record: MemoryRecord } {
    return this.withActivity(activity, () => {
      this.#validateRawSource(input, undefined, expected.scope);
      const source = this.#archiveRef(input);
      check(source.role === 'user', 'memory-owner-source-required');
      let value: Record<string, unknown>;
      try { value = JSON.parse(source.text) as Record<string, unknown>; }
      catch { throw new Error('invalid-memory-feedback'); }
      check(value && Object.keys(value).filter(key => key !== 'pairs').sort().join(',') === 'headEventId,kind,recordId,revisionId,schema'
        && value.schema === 'memory-feedback@1' && ['user_helpful','user_wrong','user_stale','negative_transfer','safety_violation'].includes(String(value.kind))
        && (value.kind === 'negative_transfer' || value.pairs === undefined)
        && value.recordId === recordId && value.revisionId === expected.revisionId
        && value.headEventId === expected.headEventId, 'invalid-memory-feedback');
      const identity = JSON.stringify(input);
      const prior = this.#db.prepare('SELECT * FROM feedback_events WHERE identity_hash=?').get(sha256(identity));
      if (prior) {
        this.#readFeedbackReceipt(prior);
        check(prior.record_id === recordId, 'feedback-identity-conflict');
        return { status: 'no_op', feedbackId: String(prior.feedback_id), record: this.#readMemoryUnsafe(recordId) };
      }
      const current = this.#assertMemoryExpected(recordId, expected);
      const kind = String(value.kind);
      const pairs = kind === 'negative_transfer' ? this.#negativeTransferEvidence(current, value.pairs) : undefined;
      const feedbackId = this.#recordMemoryFeedback(current, kind, { source: input, ...(pairs ? { pairs } : {}) }, identity);
      if (kind === 'user_helpful') return { status: 'recorded', feedbackId, record: current };
      check(current.lifecycle !== 'tombstoned', 'memory-not-eligible');
      const after = this.#withMemoryHash({ ...current, ...(kind === 'negative_transfer' ? { lifecycle: 'rejected' as const }
        : { verification: 'stale' as const }), headEventId: randomUUID() });
      const previous = this.#feedbackPrevious(current);
      this.#appendMemoryEvent(current, after, kind === 'negative_transfer' ? 'reject' : 'stale', input.eventId,
        { feedbackId, reason: kind, source: input, previousEligible: previous.length > 0 });
      const restored = this.#restoreFeedbackPrevious(after, previous, input.eventId, { feedbackId, reason: kind, source: input });
      return { status: 'recorded', feedbackId, record: restored };
    });
  }

  #readFeedbackReceipt(row: Record<string, unknown>) {
    check(sha256(String(row.payload)) === row.payload_hash, 'feedback-evidence-gap');
    const payload = JSON.parse(String(row.payload));
    check(payload.schema === 'memory-feedback-receipt@1' && payload.feedbackId === row.feedback_id && payload.kind === row.kind
      && payload.observingProjectId === row.observing_project_id
      && typeof payload.identity === 'string' && sha256(payload.identity) === row.identity_hash
      && payload.recordId === row.record_id && payload.revisionId === row.revision_id && payload.headEventId === row.head_event_id, 'feedback-evidence-gap');
    return { feedbackId: String(row.feedback_id), kind: String(row.kind), revisionId: String(row.revision_id),
      headEventId: String(row.head_event_id), evidence: payload.evidence as unknown, hash: String(row.payload_hash) };
  }

  readMemoryFeedback(activity: Activity, recordId: string) {
    return this.withActivity(activity, () => {
      this.#readMemoryHead(recordId);
      const events = this.#db.prepare(`SELECT * FROM feedback_events WHERE record_id=?
        AND observing_project_id=? ORDER BY rowid`).all(recordId, this.#binding.projectId)
        .map(row => this.#readFeedbackReceipt(row));
      this.#verifyAssemblyMemories();
      const runs = this.#db.prepare(`SELECT DISTINCT a.run_id FROM request_assembly_memories m
        JOIN request_assemblies a ON a.assembly_id=m.assembly_id
        JOIN request_runs r ON r.run_id=a.run_id
        JOIN execution_streams s ON s.stream_id=r.stream_id
        WHERE s.principal_id=? AND s.project_id=? AND r.redacted=0 AND m.record_id=?`)
        .all(this.#binding.ownerId, this.#binding.projectId, recordId);
      const injected = runs.flatMap(row => this.#readProjectRequestLedger(String(row.run_id)).assemblies.flatMap(assembly =>
        assembly.usedMemories.filter(use => use.recordId === recordId).map(use => ({ ...use, assemblyId: assembly.assemblyId,
          runId: assembly.runId, payloadHash: assembly.payloadHash }))));
      return { events, injected };
    });
  }

  promoteCaptureJob(activity: Activity, jobId: string): CaptureJob {
    return this.withActivity(activity, () => {
      const job = this.#captureJob(jobId);
      check(job.stage === 'complete' && job.record?.lifecycle === 'candidate' && job.record.verification === 'verified', 'capture-stage-mismatch');
      try {
        const result = this.promoteMemory(activity, job.record.recordId, job.record);
        if (result.status === 'activated') this.#db.prepare('UPDATE capture_work SET expected_head_id=? WHERE job_id=?')
          .run(result.record.headEventId, jobId);
      } catch (error) {
        const reason = error instanceof Error ? error.message : '';
        if (!['memory-not-eligible','memory-not-current','memory-suppressed','comparison-coverage-gap','source-evidence-gap',
          'source-scope-mismatch','verification-evidence-gap','archive-integrity'].includes(reason)) throw error;
        this.#db.prepare("UPDATE capture_work SET stage='blocked',reason=? WHERE job_id=?").run(reason, jobId);
      }
      return this.#captureJob(jobId);
    });
  }

  #promotionPeers(candidate: MemoryRecord): MemoryRecord[] {
    const rows = this.#db.prepare(`SELECT record_id FROM memory_heads WHERE scope_kind='project' AND scope_id=? AND record_id!=?
      AND (lifecycle IN ('active','tombstoned','rejected') OR (lifecycle='candidate' AND verification IN ('verified','conflicted')))
      ORDER BY record_id LIMIT 33`)
      .all(candidate.scope.id, candidate.recordId);
    check(rows.length <= 32, 'comparison-coverage-gap');
    const peers = rows.map(row => this.#readMemoryHead(String(row.record_id)));
    return peers.filter(peer => {
      const visited = new Set<string>();
      let current = peer;
      while (current.lifecycle === 'rejected' && current.verification === 'verified') {
        check(!visited.has(current.recordId), 'comparison-evidence-gap');
        visited.add(current.recordId);
        const rejection = this.#db.prepare('SELECT duplicate_of,comparison_event_id FROM memory_events WHERE event_id=?')
          .get(current.headEventId)!;
        if (!rejection.duplicate_of) return true;
        this.#checkComparisonEvidence(current, localProjects(this.#binding), false);
        const proof = this.#db.prepare(`SELECT record_id,revision_id,comparison_peer_id,comparison_peer_revision_id
          FROM memory_events WHERE event_id=?`).get(rejection.comparison_event_id!)!;
        const target = this.#readMemoryHead(String(rejection.duplicate_of));
        const isPeer = proof.comparison_peer_id === current.recordId;
        const endpointId = isPeer ? String(proof.comparison_peer_id) : String(proof.record_id);
        const endpointRev = isPeer ? String(proof.comparison_peer_revision_id) : String(proof.revision_id);
        const counterpartId = isPeer ? String(proof.record_id) : String(proof.comparison_peer_id);
        const counterpartRev = isPeer ? String(proof.revision_id) : String(proof.comparison_peer_revision_id);
        if (endpointId !== current.recordId || endpointRev !== current.revisionId
          || target.recordId !== counterpartId || target.revisionId !== counterpartRev) return true;
        if (target.lifecycle === 'superseded') return false;
        if (target.recordId !== candidate.recordId && !peers.some(record => record.recordId === target.recordId)) return true;
        if (target.lifecycle !== 'rejected' || target.recordId === candidate.recordId) return false;
        current = target;
      }
      return true;
    }).map(peer => this.#readMemoryUnsafe(peer.recordId));
  }

  #readComparisonPeers(eventId: string): MemoryRecord[] {
    const rows = this.#db.prepare('SELECT * FROM comparison_peers WHERE event_id=? ORDER BY ordinal').all(eventId);
    check(rows.length > 0 && rows.length <= 32, 'comparison-evidence-gap');
    const peers = rows.map((row, index) => {
      check(Number(row.ordinal) === index, 'comparison-evidence-gap');
      const peerEvent = this.#db.prepare(`SELECT after_snapshot,payload,payload_hash FROM memory_events
        WHERE record_id=? AND event_id=? AND revision_id=?`).get(row.peer_record_id!, row.peer_head_id!, row.peer_revision_id!);
      check(peerEvent && sha256(String(peerEvent.payload)) === peerEvent.payload_hash, 'comparison-evidence-gap');
      const peer = this.#parseMemorySnapshot(String(peerEvent.after_snapshot));
      check(peer.recordId === row.peer_record_id && peer.revisionId === row.peer_revision_id
        && peer.headEventId === row.peer_head_id, 'comparison-evidence-gap');
      return peer;
    });
    check(peers.every((peer, index) => index === 0 || peers[index - 1]!.recordId < peer.recordId), 'comparison-evidence-gap');
    return peers;
  }

  #checkComparisonPayloadState(recorded: MemoryComparisonState | undefined, expected: MemoryComparisonState): void {
    check(recorded?.schema === 'memory-comparison-state@1' && recorded.jobId === expected.jobId
      && recorded.originHeadId === expected.originHeadId && recorded.peerIndex === expected.peerIndex
      && recorded.relation === expected.relation
      && JSON.stringify(recorded.candidate) === JSON.stringify(expected.candidate)
      && JSON.stringify(recorded.peers) === JSON.stringify(expected.peers)
      && JSON.stringify(recorded.replacements) === JSON.stringify(expected.replacements)
      && JSON.stringify(recorded.conflicts) === JSON.stringify(expected.conflicts), 'comparison-evidence-gap');
  }

  #replayComparisonChain(recordId: string, finalEventId: string, expectedJobId?: string): {
    state: MemoryComparisonState;
    replacements: { recordId: string; headEventId: string }[];
    sameClaimCandidates: { recordId: string; headEventId: string; comparisonEventId: string }[];
    lastEvaluatedPeer: MemoryRecord | null;
    continuing: boolean;
    pendingCheckpoint: boolean;
  } {
    const final = this.#db.prepare("SELECT * FROM memory_events WHERE event_id=? AND record_id=? AND kind='comparison'")
      .get(finalEventId, recordId);
    check(final && sha256(String(final.payload)) === final.payload_hash, 'comparison-evidence-gap');
    checkMemoryEventFacts(final, JSON.parse(String(final.payload)));
    check(expectedJobId === undefined || final.comparison_job_id === expectedJobId, 'comparison-evidence-gap');
    const jobId = String(final.comparison_job_id);
    const originHeadId = String(final.comparison_origin_id);
    const origin = this.#db.prepare('SELECT seq,after_snapshot,payload,payload_hash FROM memory_events WHERE record_id=? AND event_id=?')
      .get(recordId, originHeadId);
    check(origin && Number(origin.seq) < Number(final.seq) && sha256(String(origin.payload)) === origin.payload_hash, 'comparison-evidence-gap');
    const originCandidate = this.#parseMemorySnapshot(String(origin.after_snapshot));
    const events = this.#db.prepare('SELECT * FROM memory_events WHERE record_id=? AND seq>? AND seq<=? ORDER BY seq')
      .all(recordId, origin.seq!, final.seq!);
    check(events.length > 0 && events.at(-1)!.event_id === finalEventId, 'comparison-evidence-gap');
    const parsedEvents = events.map(event => {
      check(sha256(String(event.payload)) === event.payload_hash, 'comparison-evidence-gap');
      const payload = JSON.parse(String(event.payload)) as Record<string, unknown>;
      checkMemoryEventFacts(event, payload);
      return { event, payload };
    });
    const first = parsedEvents[0]!;
    check(first.event.kind === 'comparison' && first.event.verification_run_id === null
      && first.event.comparison_origin_id === originHeadId && first.event.comparison_job_id === jobId
      && Number(first.event.comparison_peer_index) === 0 && first.event.comparison_next_relation === 'same-claim'
      && first.event.before_snapshot === this.#snapshotBytes(originCandidate)
      && first.payload.result === null, 'comparison-evidence-gap');
    let currentHead = this.#parseMemorySnapshot(String(first.event.after_snapshot));
    check(this.#businessSnapshot(currentHead) === this.#businessSnapshot(originCandidate), 'comparison-evidence-gap');
    let stateCandidate = originCandidate;
    const peers = this.#readComparisonPeers(String(first.event.event_id));
    let peerIndex = 0;
    let relation: MemoryComparison['relation'] = 'same-claim';
    const replacements: { recordId: string; headEventId: string }[] = [];
    const sameClaimCandidates: { recordId: string; headEventId: string; comparisonEventId: string }[] = [];
    let conflicts: string[] = [];
    let lastEvaluatedPeer: MemoryRecord | null = null;
    let continuing = true;
    let pendingCheckpoint = false;
    let finished = false;
    this.#checkComparisonPayloadState(first.payload.comparison as MemoryComparisonState | undefined, {
      schema: 'memory-comparison-state@1', jobId, candidate: stateCandidate, peers, peerIndex, relation,
      replacements: [], conflicts: [], originHeadId,
    });
    let idx = 1;
    while (idx < parsedEvents.length) {
      check(!finished, 'comparison-evidence-gap');
      const { event, payload } = parsedEvents[idx++]!;
      check(event.kind === 'comparison' && event.verification_run_id !== null
        && event.comparison_origin_id === originHeadId && event.comparison_job_id === jobId
        && event.before_snapshot === this.#snapshotBytes(currentHead) && peerIndex < peers.length, 'comparison-evidence-gap');
      const evaluatedPeerIndex = peerIndex;
      const evaluatedRelation: MemoryComparison['relation'] = relation;
      const expectedPeer = peers[evaluatedPeerIndex]!;
      lastEvaluatedPeer = expectedPeer;
      check(event.comparison_relation === evaluatedRelation
        && event.comparison_peer_id === expectedPeer.recordId
        && event.comparison_peer_revision_id === expectedPeer.revisionId
        && event.comparison_peer_head_id === expectedPeer.headEventId, 'comparison-evidence-gap');
      const proof = this.#db.prepare('SELECT * FROM verification_runs WHERE run_id=?').get(event.verification_run_id!);
      check(proof && proof.record_id === recordId && proof.revision_id === currentHead.revisionId
        && proof.result === payload.result && proof.evidence_json === JSON.stringify(payload.evidence), 'comparison-evidence-gap');
      this.#verificationEvidence(proof, 'comparison-evidence-gap');
      check(JSON.stringify(payload.sourceUnits ?? []) === JSON.stringify(this.#verificationSourceUnits(String(proof.run_id), 'comparison-evidence-gap')),
        'comparison-evidence-gap');
      const verdictResult = String(proof.result);
      const input = payload.input as MemoryComparison | undefined;
      check(input?.schema === 'memory-comparison@1' && input.relation === evaluatedRelation
        && this.#snapshotBytes(input.candidate) === this.#snapshotBytes(currentHead)
        && this.#snapshotBytes(input.peer) === this.#snapshotBytes(expectedPeer)
        && JSON.stringify(input.feedback) === JSON.stringify(this.#unresolvedMemoryFeedback(expectedPeer)), 'comparison-evidence-gap');
      const isSameCandidate = verdictResult === 'pass' && evaluatedRelation === 'same-claim'
        && expectedPeer.lifecycle === 'candidate' && expectedPeer.verification === 'verified';
      check(event.same_claim_candidate_id === (isSameCandidate ? expectedPeer.recordId : null)
        && event.same_claim_candidate_head_id === (isSameCandidate ? expectedPeer.headEventId : null), 'comparison-evidence-gap');
      const isReplacement = verdictResult === 'pass' && evaluatedRelation === 'supersedes';
      check(event.replacement_peer_id === (isReplacement ? expectedPeer.recordId : null)
        && event.replacement_peer_head_id === (isReplacement ? expectedPeer.headEventId : null), 'comparison-evidence-gap');
      if (isReplacement) replacements.push({ recordId: expectedPeer.recordId, headEventId: expectedPeer.headEventId });
      const isolate = verdictResult === 'pass' && (evaluatedRelation === 'conflict'
        || evaluatedRelation === 'same-claim' && (conflicts.length > 0 || expectedPeer.verification === 'conflicted'));
      if (isolate) {
        const members = new Set([...conflicts, ...sameClaimCandidates.map(item => item.recordId), expectedPeer.recordId]);
        const groups = new Set(peers.filter(peer => members.has(peer.recordId) && peer.conflictSetId).map(peer => peer.conflictSetId));
        for (const peer of peers) if (peer.verification === 'conflicted' && peer.lifecycle !== 'tombstoned'
          && peer.conflictSetId && groups.has(peer.conflictSetId)) members.add(peer.recordId);
        conflicts = [...members];
      }
      if (isSameCandidate) {
        sameClaimCandidates.push({ recordId: expectedPeer.recordId, headEventId: expectedPeer.headEventId, comparisonEventId: String(event.event_id) });
      }
      continuing = false;
      const nextRel: MemoryComparison['relation'] | undefined = memoryRelations[memoryRelations.indexOf(evaluatedRelation) + 1];
      if (verdictResult === 'block' && nextRel) {
        relation = nextRel; continuing = true;
      } else if (verdictResult === 'pass'
        && (['distinct','supersedes','conflict'].includes(evaluatedRelation) || isSameCandidate || conflicts.length > 0)
        && peerIndex + 1 < peers.length) {
        peerIndex++; relation = 'same-claim'; continuing = true;
      }
      check(Number(event.comparison_peer_index) === peerIndex && event.comparison_next_relation === relation, 'comparison-evidence-gap');
      this.#checkComparisonPayloadState(payload.comparison as MemoryComparisonState | undefined, {
        schema: 'memory-comparison-state@1', jobId, candidate: stateCandidate, peers, peerIndex, relation,
        replacements: replacements.map(item => item.recordId), conflicts, originHeadId,
      });
      const verdictAfter = this.#parseMemorySnapshot(String(event.after_snapshot));
      check(this.#businessSnapshot(verdictAfter) === this.#businessSnapshot(currentHead), 'comparison-evidence-gap');
      currentHead = verdictAfter;
      const comparisonEventId = String(event.event_id);
      if (verdictResult === 'pass' && evaluatedRelation === 'same-claim') {
        if (isSameCandidate) {
          const corrob = idx < parsedEvents.length ? parsedEvents[idx++]!.event
            : this.#db.prepare("SELECT * FROM memory_events WHERE record_id=? AND kind='corroborate' AND comparison_event_id=?")
              .get(recordId, comparisonEventId);
          check(corrob && corrob.kind === 'corroborate' && corrob.comparison_event_id === comparisonEventId
            && sha256(String(corrob.payload)) === corrob.payload_hash
            && corrob.before_snapshot === this.#snapshotBytes(currentHead), 'comparison-evidence-gap');
          checkMemoryEventFacts(corrob, JSON.parse(String(corrob.payload)));
          currentHead = this.#parseMemorySnapshot(String(corrob.after_snapshot));
        } else {
          const peerCorrob = this.#db.prepare("SELECT * FROM memory_events WHERE record_id=? AND kind='corroborate' AND comparison_event_id=?")
            .get(expectedPeer.recordId, comparisonEventId);
          check(peerCorrob && sha256(String(peerCorrob.payload)) === peerCorrob.payload_hash
            && peerCorrob.before_snapshot === this.#snapshotBytes(expectedPeer), 'comparison-evidence-gap');
          checkMemoryEventFacts(peerCorrob, JSON.parse(String(peerCorrob.payload)));
          peers[evaluatedPeerIndex] = this.#parseMemorySnapshot(String(peerCorrob.after_snapshot));
        }
      }
      if (isolate) {
        const candConflict = idx < parsedEvents.length ? parsedEvents[idx++]!.event
          : this.#db.prepare("SELECT * FROM memory_events WHERE record_id=? AND kind='conflict' AND comparison_event_id=?")
            .get(recordId, comparisonEventId);
        check(candConflict && candConflict.kind === 'conflict' && candConflict.comparison_event_id === comparisonEventId
          && sha256(String(candConflict.payload)) === candConflict.payload_hash
          && candConflict.before_snapshot === this.#snapshotBytes(currentHead), 'comparison-evidence-gap');
        checkMemoryEventFacts(candConflict, JSON.parse(String(candConflict.payload)));
        currentHead = this.#parseMemorySnapshot(String(candConflict.after_snapshot));
        check(currentHead.verification === 'conflicted' && currentHead.conflictSetId !== null, 'comparison-evidence-gap');
        stateCandidate = currentHead;
        for (const [peerPos, peer] of peers.entries()) {
          if (!conflicts.includes(peer.recordId)) continue;
          const peerConflict = this.#db.prepare("SELECT * FROM memory_events WHERE record_id=? AND kind='conflict' AND comparison_event_id=?")
            .get(peer.recordId, comparisonEventId);
          check(peerConflict && sha256(String(peerConflict.payload)) === peerConflict.payload_hash
            && peerConflict.before_snapshot === this.#snapshotBytes(peer), 'comparison-evidence-gap');
          checkMemoryEventFacts(peerConflict, JSON.parse(String(peerConflict.payload)));
          const afterPeer = this.#parseMemorySnapshot(String(peerConflict.after_snapshot));
          check(afterPeer.verification === 'conflicted' && afterPeer.conflictSetId === currentHead.conflictSetId, 'comparison-evidence-gap');
          peers[peerPos] = afterPeer;
        }
      }
      if (continuing && (isolate || isSameCandidate)) {
        if (idx < parsedEvents.length) {
          const checkpoint = parsedEvents[idx++]!;
          check(checkpoint.event.kind === 'comparison' && checkpoint.event.verification_run_id === null
            && checkpoint.event.comparison_origin_id === originHeadId && checkpoint.event.comparison_job_id === jobId
            && Number(checkpoint.event.comparison_peer_index) === peerIndex
            && checkpoint.event.comparison_next_relation === relation
            && checkpoint.event.before_snapshot === this.#snapshotBytes(currentHead)
            && checkpoint.payload.result === null, 'comparison-evidence-gap');
          const checkpointAfter = this.#parseMemorySnapshot(String(checkpoint.event.after_snapshot));
          check(this.#businessSnapshot(checkpointAfter) === this.#businessSnapshot(currentHead), 'comparison-evidence-gap');
          const checkpointPeers = this.#readComparisonPeers(String(checkpoint.event.event_id));
          check(JSON.stringify(checkpointPeers) === JSON.stringify(peers), 'comparison-evidence-gap');
          this.#checkComparisonPayloadState(checkpoint.payload.comparison as MemoryComparisonState | undefined, {
            schema: 'memory-comparison-state@1', jobId, candidate: stateCandidate, peers, peerIndex, relation,
            replacements: replacements.map(item => item.recordId), conflicts, originHeadId,
          });
          currentHead = checkpointAfter;
          pendingCheckpoint = false;
        } else {
          pendingCheckpoint = true;
        }
      } else {
        pendingCheckpoint = false;
      }
      if (!continuing) finished = true;
    }
    return {
      state: {
        schema: 'memory-comparison-state@1', jobId, candidate: stateCandidate, peers, peerIndex, relation,
        replacements: replacements.map(item => item.recordId), conflicts, originHeadId,
      },
      replacements,
      sameClaimCandidates,
      lastEvaluatedPeer,
      continuing,
      pendingCheckpoint,
    };
  }

  #memoryComparisonReplay(jobId: string) {
    const work = this.#db.prepare('SELECT stage,record_id,expected_head_id,comparison_event_id FROM capture_work WHERE job_id=?').get(jobId);
    check(work && work.record_id !== null && work.comparison_event_id !== null, 'comparison-evidence-gap');
    const latest = this.#db.prepare("SELECT event_id FROM memory_events WHERE comparison_job_id=? AND kind='comparison' ORDER BY seq DESC LIMIT 1").get(jobId);
    check(latest?.event_id === work.comparison_event_id, 'comparison-evidence-gap');
    const replay = this.#replayComparisonChain(String(work.record_id), String(work.comparison_event_id), jobId);
    check(!replay.pendingCheckpoint, 'comparison-evidence-gap');
    if (work.stage === 'comparing') {
      check(replay.continuing && work.comparison_event_id === work.expected_head_id, 'comparison-evidence-gap');
    }
    return replay;
  }

  #memoryComparisonState(jobId: string): MemoryComparisonState {
    return this.#memoryComparisonReplay(jobId).state;
  }

  captureComparison(lease: CaptureLease): MemoryComparison | null {
    return this.withActivity(lease.activity, () => {
      const job = this.#captureLease(lease, true);
      if (job.stage !== 'comparing') return null;
      const state = this.#memoryComparisonState(job.jobId);
      check(this.#businessSnapshot(state.candidate) === this.#businessSnapshot(job.record!), 'comparison-stale');
      const peers = this.#promotionPeers(job.record!);
      check(JSON.stringify(peers) === JSON.stringify(state.peers), 'comparison-stale');
      const peer = peers[state.peerIndex];
      check(peer, 'comparison-evidence-gap');
      const input = { schema: 'memory-comparison@1' as const, relation: state.relation, candidate: job.record!, peer,
        feedback: this.#unresolvedMemoryFeedback(peer) };
      return { ...input, key: sha256(JSON.stringify(input)) };
    });
  }

  #settleSameClaimCandidates(state: MemoryComparisonState,
    sameClaimCandidates: readonly { recordId: string; headEventId: string; comparisonEventId: string }[],
    target: MemoryRecord): void {
    for (const { recordId, headEventId, comparisonEventId } of sameClaimCandidates) {
      const record = state.peers.find(peer => peer.recordId === recordId && peer.headEventId === headEventId);
      check(record, 'comparison-evidence-gap');
      this.#assertMemoryExpected(record.recordId, record);
      this.#eligible(record);
      const after = this.#withMemoryHash({ ...record, lifecycle: 'rejected', headEventId: randomUUID() });
      this.#appendMemoryEvent(record, after, 'reject', record.source.eventId,
        { reason: 'duplicate-claim', corroborates: target.recordId, comparisonEventId });
    }
  }

  #completeMemoryComparison(lease: CaptureLease, result: CaptureVerification): CaptureJob {
    const job = this.#captureLease(lease, true);
    const comparison = this.captureComparison(lease)!;
    const { reason, sourceUnits } = this.#captureVerificationEvidence(lease, job, result, 'comparison');
    check(result.result !== 'pass' || [comparison.candidate.source, comparison.peer.source, ...comparison.feedback]
      .every(ref => result.evidence.some(actual => sameSourceAck(ref, actual))), 'verification-independent-evidence-required');
    const runId = this.#saveVerification(comparison.candidate, result.result, result.evidence, 'independent-verifier@1', reason, sourceUnits);
    const replay = this.#memoryComparisonReplay(lease.jobId);
    const state = replay.state;
    const replacements = [...replay.replacements];
    const sameClaimCandidates = [...replay.sameClaimCandidates];
    const sameCandidate = sameClaimCandidate(comparison, result.result) !== null;
    let continuing = false;
    const nextRelation = memoryRelations[memoryRelations.indexOf(comparison.relation) + 1];
    if (result.result === 'pass' && comparison.relation === 'supersedes') {
      const independentPeriod = comparison.peer.lifecycle === 'tombstoned' && laterFactPeriod(comparison.candidate, comparison.peer);
      check((independentPeriod || comparison.peer.verification === 'verified' && !comparison.peer.conflictSetId
        && ['active','candidate'].includes(comparison.peer.lifecycle))
        && JSON.stringify(comparison.peer.appliesTo) === JSON.stringify(comparison.candidate.appliesTo), 'comparison-ineligible');
      state.replacements.push(comparison.peer.recordId);
      replacements.push({ recordId: comparison.peer.recordId, headEventId: comparison.peer.headEventId });
    }
    if (result.result === 'pass' && comparison.relation === 'same-claim') {
      const peer = comparison.peer, candidate = comparison.candidate;
      check((['active','candidate'].includes(peer.lifecycle) && peer.verification === 'verified'
        || ['active','candidate'].includes(peer.lifecycle) && peer.verification === 'conflicted' && Boolean(peer.conflictSetId))
        && JSON.stringify(peer.appliesTo) === JSON.stringify(candidate.appliesTo)
        && peer.validFrom === candidate.validFrom && peer.validUntil === candidate.validUntil, 'comparison-ineligible');
      if (peer.verification === 'verified') this.#eligible(peer);
      else {
        check(!memoryTemporalStatus(peer, Date.now()), 'memory-not-current');
        this.#validateMemorySources(peer);
      }
    }
    if (result.result === 'pass' && comparison.relation === 'conflict') {
      const peer = comparison.peer, candidate = comparison.candidate;
      check((peer.verification === 'verified' || peer.verification === 'conflicted' && Boolean(peer.conflictSetId))
        && peer.lifecycle !== 'tombstoned' && JSON.stringify(peer.scope) === JSON.stringify(candidate.scope)
        && memoryApplicabilityOverlaps(peer.appliesTo, candidate.appliesTo) && memoryPeriodsOverlap(peer, candidate), 'comparison-ineligible');
      this.#validateMemorySources(peer);
    }
    const isolate = result.result === 'pass' && (comparison.relation === 'conflict'
      || comparison.relation === 'same-claim' && (state.conflicts.length > 0 || comparison.peer.verification === 'conflicted'));
    if (isolate) {
      const members = new Set([...state.conflicts, ...sameClaimCandidates.map(item => item.recordId), comparison.peer.recordId]);
      const groups = new Set(state.peers.filter(peer => members.has(peer.recordId) && peer.conflictSetId).map(peer => peer.conflictSetId));
      for (const peer of state.peers) if (peer.verification === 'conflicted' && peer.lifecycle !== 'tombstoned'
        && peer.conflictSetId && groups.has(peer.conflictSetId)) members.add(peer.recordId);
      for (const peer of state.peers.filter(peer => members.has(peer.recordId))) this.#validateMemorySources(peer);
      state.conflicts = [...members];
    }
    if (result.result === 'block' && nextRelation) {
      state.relation = nextRelation; continuing = true;
    } else if (result.result === 'pass' && (['distinct','supersedes','conflict'].includes(comparison.relation) || sameCandidate || state.conflicts.length > 0)
      && state.peerIndex + 1 < state.peers.length) {
      state.peerIndex++; state.relation = 'same-claim'; continuing = true;
    }
    let current = this.#withMemoryHash({ ...comparison.candidate, headEventId: randomUUID() });
    this.#appendMemoryEvent(comparison.candidate, current, 'comparison', current.source.eventId,
      { input: comparison, comparison: state, runId, result: result.result, evidence: result.evidence, sourceUnits });
    const comparisonEventId = current.headEventId;
    if (sameCandidate) {
      sameClaimCandidates.push({ recordId: comparison.peer.recordId, headEventId: comparison.peer.headEventId, comparisonEventId });
    }
    if (result.result === 'pass' && comparison.relation === 'same-claim') {
      const target = sameCandidate ? current : comparison.peer;
      const source = sameCandidate ? comparison.peer.source : current.source;
      this.#corroborate(target, [source]);
      const corroborated = this.#withMemoryHash({ ...target, headEventId: randomUUID() });
      this.#appendMemoryEvent(target, corroborated, 'corroborate', source.eventId, { source, comparisonEventId });
      if (sameCandidate) current = corroborated;
      else state.peers = state.peers.map(record => record.recordId === target.recordId ? corroborated : record);
    }
    if (isolate) {
      const isolated = this.#conflictMemories([current, ...state.peers.filter(peer => state.conflicts.includes(peer.recordId))], [], comparisonEventId);
      current = isolated[0]!.record;
      state.candidate = current;
      state.peers = state.peers.map(peer => isolated.find(item => item.record.recordId === peer.recordId)?.record ?? peer);
    }
    if (continuing) {
      if (isolate || sameCandidate) {
        const after = this.#withMemoryHash({ ...current, headEventId: randomUUID() });
        this.#appendMemoryEvent(current, after, 'comparison', current.source.eventId, { comparison: state, result: null });
        current = after;
      }
      this.#db.prepare(`UPDATE capture_work SET stage='comparing',reason='comparison-evidence-required',expected_head_id=?,comparison_event_id=?,
        lease_token=NULL,lease_activity=NULL,lease_until=0 WHERE job_id=?`)
        .run(current.headEventId, current.headEventId, lease.jobId);
      this.#db.prepare('DELETE FROM capture_work_sources WHERE job_id=?').run(lease.jobId);
      return this.#captureJob(lease.jobId);
    }
    if (result.result !== 'pass') return this.#finishMemoryComparison(lease.jobId, current.headEventId, comparisonEventId, 'blocked', reason);
    if (state.conflicts.length) return this.#finishMemoryComparison(lease.jobId, current.headEventId, comparisonEventId, 'blocked', 'credible-conflict');
    if (['distinct','supersedes'].includes(comparison.relation) || sameCandidate) {
      this.#eligible(current);
      check(replacements.every(item => state.peers.some(peer => peer.recordId === item.recordId && peer.headEventId === item.headEventId)), 'comparison-evidence-gap');
      const previous = state.peers.filter(peer =>
        replacements.some(item => item.recordId === peer.recordId && item.headEventId === peer.headEventId) && peer.lifecycle !== 'tombstoned').map(peer => {
        this.#assertMemoryExpected(peer.recordId, peer);
        this.#checkVerification(peer, true);
        const after = this.#withMemoryHash({ ...peer, lifecycle: 'superseded', headEventId: randomUUID() });
        this.#appendMemoryEvent(peer, after, 'supersede', peer.source.eventId,
          { supersededBy: current.recordId, comparisonEventId });
        return { before: peer, after };
      });
      const active = this.#withMemoryHash({ ...current, lifecycle: 'active', headEventId: randomUUID() });
      const suppressed = this.#suppressed(current.claimKey, this.#memorySources(current), current.scope, current.appliesTo);
      check(!suppressed || suppressed.lifecycle === 'tombstoned' && laterFactPeriod(current, suppressed)
        && replacements.some(item => item.recordId === suppressed.recordId && item.headEventId === suppressed.headEventId), 'memory-suppressed');
      this.#appendMemoryEvent(current, active, 'activate', current.source.eventId,
        { automatic: true, previous, comparisonEventId });
      this.#settleSameClaimCandidates(state, sameClaimCandidates, active);
      return this.#finishMemoryComparison(lease.jobId, active.headEventId, comparisonEventId, 'complete', null);
    }
    if (comparison.relation === 'superseded-by') {
      check(comparison.peer.lifecycle === 'active' && comparison.peer.verification === 'verified' && !comparison.peer.conflictSetId, 'comparison-ineligible');
      const after = this.#withMemoryHash({ ...current, lifecycle: 'superseded', headEventId: randomUUID() });
      this.#appendMemoryEvent(current, after, 'supersede', current.source.eventId,
        { supersededBy: comparison.peer.recordId, comparisonEventId });
      this.#settleSameClaimCandidates(state, sameClaimCandidates, after);
      return this.#finishMemoryComparison(lease.jobId, after.headEventId, comparisonEventId, 'complete', 'superseded-claim');
    }
    check(comparison.relation === 'same-claim', 'comparison-evidence-required');
    const peer = comparison.peer;
    const after = this.#withMemoryHash({ ...current, lifecycle: 'rejected', headEventId: randomUUID() });
    this.#appendMemoryEvent(current, after, 'reject', current.source.eventId,
      { reason: 'duplicate-claim', corroborates: peer.recordId, comparisonEventId });
    this.#settleSameClaimCandidates(state, sameClaimCandidates, after);
    return this.#finishMemoryComparison(lease.jobId, after.headEventId, comparisonEventId, 'complete', 'claim-corroborated');
  }

  #finishMemoryComparison(jobId: string, headEventId: string, comparisonEventId: string, stage: 'complete' | 'blocked', reason: string | null): CaptureJob {
    this.#db.prepare('UPDATE capture_work SET stage=?,reason=?,expected_head_id=?,comparison_event_id=?,lease_token=NULL,lease_activity=NULL,lease_until=0 WHERE job_id=?')
      .run(stage, reason, headEventId, comparisonEventId, jobId);
    return this.#captureJob(jobId);
  }

  promoteMemory(activity: Activity, recordId: string, expected: MemoryRecord): MemoryPromotion {
    return this.withActivity(activity, () => {
      const replay = this.#replayed(this.#requestDigest('activate', expected, { recordId }));
      if (replay) {
        const event = this.#db.prepare('SELECT batch_id FROM memory_events WHERE event_id=?').get(replay.record.headEventId)!;
        return { status: 'no_op', record: replay.record, batchId: String(event.batch_id), reason: null };
      }
      const current = this.#assertMemoryExpected(recordId, expected);
      check(current.lifecycle === 'candidate' && current.scope.kind === 'project', 'memory-not-eligible');
      this.#eligible(current);
      check(this.#verificationOf(current).verifier === 'independent-verifier@1', 'independent-verification-required');
      const peers = this.#promotionPeers(current);
      if (peers.length) {
        const work = this.#db.prepare('SELECT job_id FROM capture_work WHERE record_id=? AND expected_head_id=?').get(recordId, current.headEventId);
        check(work, 'capture-evidence-gap');
        const state: MemoryComparisonState = { schema: 'memory-comparison-state@1', jobId: String(work.job_id),
          candidate: current, peers, peerIndex: 0, relation: 'same-claim', replacements: [], conflicts: [], originHeadId: current.headEventId };
        const after = this.#withMemoryHash({ ...current, headEventId: randomUUID() });
        this.#appendMemoryEvent(current, after, 'comparison', current.source.eventId, { comparison: state, result: null });
        this.#db.prepare(`UPDATE capture_work SET stage='comparing',reason='comparison-evidence-required',expected_head_id=?,
          comparison_event_id=?,lease_token=NULL,lease_activity=NULL,lease_until=0 WHERE job_id=?`)
          .run(after.headEventId, after.headEventId, state.jobId);
        this.#db.prepare('DELETE FROM capture_work_sources WHERE job_id=?').run(state.jobId);
        return { status: 'blocked', record: after, batchId: null, reason: 'comparison-evidence-required' };
      }
      const batch = this.activateMemoryBatch(activity, [current]);
      return { status: 'activated', record: batch.events[0]!.after, batchId: batch.batchId, reason: null };
    });
  }

  activateMemory(activity: Activity, recordId: string, expected: MemoryRecord): MemoryOperation {
    return this.withActivity(activity, () => {
      const request = this.#requestDigest('activate', expected, { recordId });
      const replay = this.#replayed(request);
      if (replay) return replay;
      const current = this.#assertMemoryExpected(recordId, expected);
      if (current.lifecycle === 'active' && current.verification === 'verified') return { status: 'no_op', record: current, eventId: null };
      check(current.lifecycle === 'candidate' && current.verification === 'verified' && current.scope.resolved && !current.conflictSetId, 'memory-not-eligible');
      check(!this.#suppressed(current.claimKey, this.#memorySources(current), current.scope, current.appliesTo), 'memory-suppressed');
      check(!this.#suppressionPeers(this.#memorySources(current), current.scope, current.appliesTo).length, 'suppression-identity-evidence-gap');
      const after = this.#withMemoryHash({ ...current, lifecycle: 'active', headEventId: randomUUID() });
      this.#eligible(after);
      this.#appendMemoryEvent(current, after, 'activate', current.source.eventId, { automatic: true }, request);
      return { status: 'committed', record: after, eventId: after.headEventId };
    });
  }

  activateMemoryBatch(activity: Activity, expected: MemoryRecord[]): ActivationBatch {
    return this.withActivity(activity, () => {
      check(Array.isArray(expected) && expected.length > 0 && expected.length <= 32, 'invalid-activation-batch');
      check(new Set(expected.map(record => record.recordId)).size === expected.length, 'duplicate-batch-target');
      const scope = expected[0]!.scope;
      const current = expected.map(record => this.#assertMemoryExpected(record.recordId, record));
      for (const record of current) {
        check(JSON.stringify(record.scope) === JSON.stringify(scope), 'mixed-batch-scope');
        check(record.lifecycle === 'candidate', 'memory-not-eligible');
        this.#eligible(record);
        check(!this.#suppressed(record.claimKey, this.#memorySources(record), record.scope, record.appliesTo), 'memory-suppressed');
        check(!this.#suppressionPeers(this.#memorySources(record), record.scope, record.appliesTo).length, 'suppression-identity-evidence-gap');
      }
      const batchId = randomUUID();
      for (const [ordinal, record] of current.entries()) {
        const after = this.#withMemoryHash({ ...record, lifecycle: 'active', headEventId: randomUUID() });
        this.#appendMemoryEvent(record, after, 'activate', record.source.eventId, { automatic: true },
          this.#requestDigest('activate', record, { recordId: record.recordId }), { batchId, ordinal });
      }
      this.#saveActivationBatch(batchId, scope);
      return this.#readActivationBatch(batchId);
    });
  }

  readActivationBatch(activity: Activity, batchId: string): ActivationBatch {
    return this.withActivity(activity, () => this.#readActivationBatch(batchId));
  }

  /**
   * Idempotent Info consumer: one durable row per host-info batch, keyed by batch ID. Registers at
   * most a fixed chunk per call; `more` tells the Host to call again before the next dispatch.
   */
  registerHostInfo(activity: Activity): { pending: HostInfo[]; more: boolean } {
    return this.withActivity(activity, () => {
      const jobs = this.#db.prepare(`SELECT j.* FROM projection_jobs j LEFT JOIN host_info_batches b ON b.batch_id=j.batch_id
        WHERE j.kind='host-info' AND b.batch_id IS NULL AND j.owner_id=? AND ${this.#visibleScopeSql('j')}
        ORDER BY j.rowid LIMIT ?`).all(this.#binding.ownerId, ...this.#scopeParameters(), HOST_INFO_REGISTER_LIMIT + 1);
      for (const job of jobs.slice(0, HOST_INFO_REGISTER_LIMIT)) {
        const batch = this.#validateMemoryOutbox(job)!;
        this.#db.prepare(`INSERT INTO host_info_batches(batch_id,job_id,owner_id,scope_kind,scope_id,digest,member_count,delivery,read_state,registered_at)
          VALUES (?,?,?,?,?,?,?,'pending','unread',?)`).run(batch.batchId, String(job.job_id), this.#binding.ownerId,
          batch.scope.kind, batch.scope.id, batch.digest, batch.events.length, new Date().toISOString());
      }
      return { pending: this.#listHostInfo("AND b.delivery='pending'"), more: jobs.length > HOST_INFO_REGISTER_LIMIT };
    });
  }

  listHostInfo(activity: Activity): HostInfo[] {
    return this.withActivity(activity, () => this.#listHostInfo(''));
  }

  /** Frozen manifest plus each member's current canonical state; never re-selects members. */
  readHostInfo(activity: Activity, batchId: string): HostInfoView {
    return this.withActivity(activity, () => {
      const info = this.#hostInfoRow(batchId);
      const batch = this.#readActivationBatch(batchId);
      this.#assertHostInfoBatch(batch, info);
      const members = batch.events.map(event => {
        try {
          const current = this.#readMemoryUnsafe(event.recordId);
          return { recordId: event.recordId, eventId: event.eventId, current, changed: current.headEventId !== event.eventId, unavailable: null };
        } catch (error) {
          return { recordId: event.recordId, eventId: event.eventId, current: null, changed: true,
            unavailable: error instanceof Error ? error.message : 'memory-unavailable' };
        }
      });
      return { info, batch, members };
    });
  }

  /** Recovery proof for the shared physical Info carrier, not a scope-filtered owner query.
   * Never discard a torn tail if ANY delivered identity would be lost, even outside the current scope.
   */
  assertHostInfoCarrier(activity: Activity, entries: HostInfoDelivery[]): void {
    this.withActivity(activity, () => {
      const prefix = new Map(entries.map(entry => [entry.batchId, entry]));
      for (const row of this.#db.prepare("SELECT batch_id,digest,entry_id,entry_hash FROM host_info_batches WHERE delivery='delivered'").all()) {
        const entry = prefix.get(String(row.batch_id));
        check(entry && entry.digest === row.digest && entry.entryId === row.entry_id && entry.entryHash === row.entry_hash,
          'owner-info-evidence-gap');
      }
    });
  }

  /** Records the Host's durable owner entry; repeating the same entry is a no-op. */
  recordHostInfoDelivery(activity: Activity, delivery: HostInfoDelivery): HostInfo {
    return this.withActivity(activity, () => {
      check(delivery && typeof delivery === 'object'
        && Object.keys(delivery).sort().join(',') === 'batchId,digest,entryHash,entryId', 'invalid-host-info-delivery');
      uuid(delivery.entryId);
      check(/^[0-9a-f]{64}$/.test(delivery.digest) && /^[0-9a-f]{64}$/.test(delivery.entryHash), 'invalid-host-info-delivery');
      const info = this.#hostInfoRow(delivery.batchId);
      check(info.digest === delivery.digest, 'host-info-digest-mismatch');
      if (info.delivery === 'delivered') {
        check(info.entryId === delivery.entryId && info.entryHash === delivery.entryHash, 'host-info-delivery-conflict');
        return info;
      }
      this.#db.prepare("UPDATE host_info_batches SET delivery='delivered', entry_id=?, entry_hash=?, delivered_at=? WHERE batch_id=?")
        .run(delivery.entryId, delivery.entryHash, new Date().toISOString(), delivery.batchId);
      return this.#hostInfoRow(delivery.batchId);
    });
  }

  /** Settles unread only after the full batch presentation is durable. */
  acknowledgeHostInfo(activity: Activity, batchId: string): HostInfo {
    return this.withActivity(activity, () => {
      const info = this.#hostInfoRow(batchId);
      check(info.delivery === 'delivered', 'host-info-not-delivered');
      if (info.read === 'read') return info;
      this.#db.prepare("UPDATE host_info_batches SET read_state='read', read_at=? WHERE batch_id=?").run(new Date().toISOString(), batchId);
      return this.#hostInfoRow(batchId);
    });
  }

  #listHostInfo(filter: string): HostInfo[] {
    return this.#db.prepare(`${HOST_INFO_SELECT} WHERE b.owner_id=? AND ${this.#visibleScopeSql('b')} ${filter} ORDER BY b.rowid`)
      .all(this.#binding.ownerId, ...this.#scopeParameters()).map(row => this.#hostInfo(row));
  }
  #hostInfoRow(batchId: string): HostInfo {
    uuid(batchId);
    const row = this.#db.prepare(`${HOST_INFO_SELECT} WHERE b.batch_id=? AND b.owner_id=? AND ${this.#visibleScopeSql('b')}`)
      .get(batchId, this.#binding.ownerId, ...this.#scopeParameters());
    check(row, 'host-info-not-found');
    return this.#hostInfo(row);
  }
  #hostInfo(row: Record<string, unknown>): HostInfo {
    check(row.batch_hash === row.digest && sha256(String(row.batch_payload)) === row.digest, 'host-info-evidence-gap');
    const text = (value: unknown) => value === null ? null : String(value);
    return { schema: 'host-info@1', batchId: String(row.batch_id), digest: String(row.digest),
      scope: { kind: row.scope_kind as MemoryScopeKind, id: String(row.scope_id), resolved: true }, memberCount: Number(row.member_count),
      delivery: row.delivery as HostInfo['delivery'], entryId: text(row.entry_id), entryHash: text(row.entry_hash),
      deliveredAt: text(row.delivered_at), read: row.read_state as HostInfo['read'], readAt: text(row.read_at) };
  }

  #assertHostInfoBatch(batch: ActivationBatch, info: Pick<HostInfo, 'digest' | 'memberCount' | 'scope'>): void {
    check(batch.digest === info.digest && batch.events.length === info.memberCount
      && batch.scope.kind === info.scope.kind && batch.scope.id === info.scope.id, 'host-info-evidence-gap');
  }

  #readActivationBatch(batchId: string, projects: readonly string[] = localProjects(this.#binding)): ActivationBatch {
    uuid(batchId);
    const row = this.#db.prepare('SELECT * FROM activation_batches WHERE batch_id=? AND owner_id=?').get(batchId, this.#binding.ownerId);
    check(row && sha256(String(row.payload)) === row.payload_hash, 'batch-evidence-gap');
    const manifest = JSON.parse(String(row.payload));
    const events = this.#db.prepare('SELECT * FROM memory_events WHERE batch_id=? ORDER BY batch_ordinal').all(batchId);
    check(manifest.schema === 'activation-batch@1' && manifest.batchId === batchId && manifest.ownerId === row.owner_id
      && manifest.scope.kind === row.scope_kind && manifest.scope.id === row.scope_id && manifest.scope.resolved === true
      && events.length === row.member_count && events.length === manifest.events.length, 'batch-evidence-gap');
    this.#validateScope(manifest.scope, projects);
    const members = events.map((event, ordinal) => {
      check(event.batch_ordinal === ordinal && (['activate','auto-revise'].includes(String(event.kind))
        || event.kind === 'rollback' && Number(event.automatic) === 1)
        && sha256(String(event.payload)) === event.payload_hash
        && JSON.stringify(manifest.events[ordinal]) === event.payload, 'batch-evidence-gap');
      this.#replayMemory(String(event.record_id));
      const before = this.#parseMemorySnapshot(String(event.before_snapshot));
      const after = this.#parseMemorySnapshot(String(event.after_snapshot));
      check(JSON.stringify(after.scope) === JSON.stringify(manifest.scope), 'batch-evidence-gap');
      return { eventId: String(event.event_id), recordId: String(event.record_id),
        kind: String(event.kind) as ActivationBatch['events'][number]['kind'], before, after };
    });
    return { schema: 'activation-batch@1', batchId, ownerId: String(row.owner_id), scope: manifest.scope,
      events: members, payload: String(row.payload), digest: String(row.payload_hash) };
  }

  #saveActivationBatch(batchId: string, scope: MemoryScope): void {
    const events = this.#db.prepare('SELECT event_id,payload FROM memory_events WHERE batch_id=? ORDER BY batch_ordinal').all(batchId);
    const payload = JSON.stringify({ schema: 'activation-batch@1', batchId, ownerId: this.#binding.ownerId, scope,
      events: events.map(event => JSON.parse(String(event.payload))) });
    this.#db.prepare('INSERT INTO activation_batches VALUES (?,?,?,?,?,?,?)')
      .run(batchId, this.#binding.ownerId, scope.kind, scope.id, events.length, payload, sha256(payload));
    this.#saveOutbox('host-info', String(events[0]!.event_id), scope, batchId, events.map(event => JSON.parse(String(event.payload))));
  }

  #ownerEventId(recordId: string): string {
    if (!this.#committingOperation) return randomUUID();
    const row = this.#db.prepare(`SELECT t.update_event_id FROM pending_operations o
      JOIN presentation_targets t ON t.presentation_id=o.presentation_id
      WHERE o.operation_id=? AND o.state='pending' AND t.record_id=?`).get(this.#committingOperation, recordId);
    check(row, 'operation-target-mismatch');
    const eventId = String(row.update_event_id);
    uuid(eventId);
    return eventId;
  }

  forgetMemory(activity: Activity, recordId: string, expected: MemoryRecord): MemoryOperation {
    return this.withActivity(activity, () => {
      const request = this.#requestDigest('forget', expected, { recordId });
      const replay = this.#replayed(request);
      if (replay) return replay;
      const current = this.#assertMemoryExpected(recordId, expected);
      check(current.lifecycle === 'active', 'memory-not-active');
      const after = this.#withMemoryHash({ ...current, lifecycle: 'tombstoned', headEventId: this.#ownerEventId(recordId) });
      const suppression = { ownerId: this.#binding.ownerId, recordId, revisionId: current.revisionId,
        headEventId: current.headEventId, scope: current.scope, appliesTo: canonicalMemoryConditions(current.appliesTo),
        claimKey: current.claimKey, contentHash: current.contentHash, sources: this.#memorySources(current) };
      this.#appendMemoryEvent(current, after, 'forget', current.source.eventId, { reversible: true, suppression }, request);
      return { status: 'committed', record: after, eventId: after.headEventId };
    });
  }

  restoreMemory(activity: Activity, recordId: string, expected: MemoryRecord): MemoryOperation {
    return this.withActivity(activity, () => {
      const request = this.#requestDigest('restore', expected, { recordId });
      const replay = this.#replayed(request);
      if (replay) return replay;
      const current = this.#assertMemoryExpected(recordId, expected);
      check(current.lifecycle === 'tombstoned', 'memory-not-tombstoned');
      check(current.verification === 'verified', 'memory-not-eligible');
      this.#eligible(current);
      const after = this.#withMemoryHash({ ...current, lifecycle: 'active', headEventId: this.#ownerEventId(recordId) });
      this.#appendMemoryEvent(current, after, 'restore', current.source.eventId, { reversible: true }, request);
      return { status: 'committed', record: after, eventId: after.headEventId };
    });
  }

  correctMemory(activity: Activity, recordId: string, expected: MemoryRecord, input: SourceAck, content: string): MemoryOperation {
    return this.withActivity(activity, () => {
      const request = this.memoryCorrectionRequestHash(recordId, expected, input, content);
      const replay = this.#replayed(request);
      if (replay) return replay;
      const current = this.#assertMemoryExpected(recordId, expected);
      check(current.lifecycle !== 'tombstoned', 'tombstoned-not-actionable');
      check(typeof content === 'string', 'invalid-memory-content');
      if (content.trim().normalize('NFC') === '' || content.trim().normalize('NFC') === current.content.trim().normalize('NFC')) {
        return { status: 'no_op', record: current, eventId: null };
      }
      this.#validateRawSource(input, content, current.scope);
      const revisionId = randomUUID();
      const nextEventId = this.#ownerEventId(recordId);
      uuid(nextEventId);
      const base = { ...current, revisionId, revision: this.#nextRevision(recordId), content, contentHash: sha256(content),
        lifecycle: current.lifecycle, verification: 'unverified' as const, verificationRunId: null, source: structuredClone(input), headEventId: nextEventId };
      const after = this.#withMemoryHash(base);
      this.#insertRevision(after);
      this.#appendMemoryEvent(current, after, 'correct', input.eventId, { automatic: false }, request);
      return { status: 'committed', record: after, eventId: nextEventId };
    });
  }

  // Synthetic Store input only. A semantic verifier and live approval remain Core work.
  reviseMemory(activity: Activity, recordId: string, expected: MemoryRecord, input: SourceAck, content: string, evidence: SourceAck[]): MemoryOperation {
    return this.withActivity(activity, () => {
      const request = this.#requestDigest('auto-revise', expected, { recordId, input, content, evidence });
      const replay = this.#replayed(request);
      if (replay) return replay;
      const current = this.#assertMemoryExpected(recordId, expected);
      check(current.lifecycle === 'active', 'memory-not-active');
      this.#eligible(current);
      this.#validateRawSource(input, content, current.scope);
      if (content.trim().normalize('NFC') === current.content.trim().normalize('NFC')) return { status: 'no_op', record: current, eventId: null };
      let after = this.#withMemoryHash({ ...current, revisionId: randomUUID(), revision: this.#nextRevision(recordId),
        content, contentHash: sha256(content), source: structuredClone(input), headEventId: randomUUID(), verificationRunId: null });
      this.#insertRevision(after);
      const verificationRunId = this.#saveVerification(after, 'pass', evidence, 'synthetic-harness@1', null);
      after = this.#withMemoryHash({ ...after, verificationRunId });
      this.#appendMemoryEvent(current, after, 'auto-revise', input.eventId,
        { automatic: true, synthetic: true, runId: verificationRunId, result: 'pass', evidence }, request);
      return { status: 'committed', record: after, eventId: after.headEventId };
    });
  }

  #conflictMemories(records: MemoryRecord[], requests: string[], comparisonEventId?: string): MemoryOperation[] {
    const conflictSetId = randomUUID(), members = records.map(record => record.recordId);
    this.#db.prepare('INSERT INTO conflict_sets VALUES (?, ?)').run(conflictSetId, new Date().toISOString());
    return records.map((record, index) => {
      this.#db.prepare('INSERT INTO conflict_members VALUES (?, ?)').run(conflictSetId, record.recordId);
      const after = this.#withMemoryHash({ ...record, verification: 'conflicted', conflictSetId, headEventId: randomUUID() });
      this.#appendMemoryEvent(record, after, 'conflict', record.source.eventId, { conflictSetId, members, comparisonEventId }, requests[index]);
      return { status: 'committed', record: after, eventId: after.headEventId };
    });
  }

  conflictMemory(activity: Activity, leftId: string, leftExpected: MemoryRecord, rightId: string, rightExpected: MemoryRecord): ConflictOperation {
    return this.withActivity(activity, () => {
      check(leftId !== rightId, 'invalid-conflict');
      const leftRequest = this.#requestDigest('conflict', leftExpected, { leftId, rightId, rightExpected });
      const rightRequest = this.#requestDigest('conflict', rightExpected, { leftId, rightId, leftExpected });
      const replayLeft = this.#replayed(leftRequest);
      const replayRight = this.#replayed(rightRequest);
      if (replayLeft || replayRight) {
        check(replayLeft && replayRight && replayLeft.record.conflictSetId === replayRight.record.conflictSetId, 'memory-stale');
        return { status: 'no_op', left: replayLeft, right: replayRight, conflictSetId: replayLeft.record.conflictSetId };
      }
      const left = this.#assertMemoryExpected(leftId, leftExpected);
      const right = this.#assertMemoryExpected(rightId, rightExpected);
      if (left.verification === 'conflicted' && right.verification === 'conflicted' && left.conflictSetId === right.conflictSetId) {
        return { status: 'no_op', left: { status: 'no_op', record: left, eventId: null }, right: { status: 'no_op', record: right, eventId: null }, conflictSetId: null };
      }
      check(left.verification === 'verified' && right.verification === 'verified' && left.lifecycle !== 'tombstoned' && right.lifecycle !== 'tombstoned'
        && JSON.stringify(left.scope) === JSON.stringify(right.scope) && memoryApplicabilityOverlaps(left.appliesTo, right.appliesTo)
        && memoryPeriodsOverlap(left, right), 'invalid-conflict');
      const [nextLeft, nextRight] = this.#conflictMemories([left, right], [leftRequest, rightRequest]);
      return { status: 'committed', left: nextLeft!, right: nextRight!, conflictSetId: nextLeft!.record.conflictSetId };
    });
  }

  rollbackMemory(activity: Activity, recordId: string, expected: MemoryRecord, targetEventId: string): MemoryOperation {
    return this.withActivity(activity, () => {
      uuid(targetEventId);
      const request = this.#requestDigest('rollback', expected, { recordId, targetEventId });
      const replay = this.#replayed(request);
      if (replay) return replay;
      const current = this.#assertMemoryExpected(recordId, expected);
      const before = this.#assertRollbackTarget(current, targetEventId);
      const after = this.#withMemoryHash({ ...before, headEventId: this.#ownerEventId(recordId) });
      this.#appendMemoryEvent(current, after, 'rollback', current.source.eventId, { targetEventId, automatic: true }, request);
      return { status: 'committed', record: after, eventId: after.headEventId };
    });
  }

  saveEvolutionProposal(activity: Activity, input: SourceAck, proposal: EvolutionProposalInput): EvolutionProposal {
    return this.withActivity(activity, () => {
      check(Object.keys(proposal).every(key => ['target','expectedChange','owner','scope','evidenceRefs','sourceUnits','evaluation','supersedes','targetType','risk'].includes(key)), 'invalid-proposal');
      check(typeof proposal.target === 'string' && proposal.target.length > 0 && Buffer.byteLength(proposal.target) <= 4096
        && typeof proposal.expectedChange === 'string' && proposal.expectedChange.length > 0 && Buffer.byteLength(proposal.expectedChange) <= 65536
        && proposal.owner === this.#binding.ownerId, 'invalid-proposal');
      const scope = this.#validateScope(proposal.scope);
      this.#validateRawSource(input, undefined, scope);
      const sourceUnits = proposal.sourceUnits ?? [];
      check(scope.resolved && Array.isArray(proposal.evidenceRefs) && Array.isArray(sourceUnits)
        && proposal.evidenceRefs.length + sourceUnits.length > 0 && proposal.evidenceRefs.length + sourceUnits.length <= 32
        && new Set(sourceUnits).size === sourceUnits.length, 'invalid-proposal');
      for (const unitId of sourceUnits) {
        const { unit } = this.#sourceUnit(unitId);
        check(scope.kind === 'project' && unit.projectId === scope.id, 'source-scope-mismatch');
      }
      for (const ref of proposal.evidenceRefs) this.#validateRawSource(ref, undefined, scope);
      this.#assertProposalPublication(input, proposal);
      const evaluation = proposal.evaluation;
      check(evaluation?.schema === 'evaluation-contract@1' && ['L0','L1','L2','L3'].includes(evaluation.level)
        && Object.keys(evaluation).every(key => ['schema','level','assertions'].includes(key))
        && Array.isArray(evaluation.assertions) && evaluation.assertions.length > 0 && evaluation.assertions.length <= 32
        && evaluation.assertions.every(value => typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 4096), 'invalid-proposal');
      const targetType = proposal.targetType ?? 'guidance';
      const risk = proposal.risk ?? 'low';
      check(['guidance','skill','code','policy'].includes(targetType) && ['low','high'].includes(risk), 'invalid-proposal');
      const requestJson = JSON.stringify({ input, proposal }), request = sha256(requestJson);
      const existing = this.#db.prepare('SELECT proposal_id FROM evolution_proposals WHERE request_hash=?').get(request);
      if (existing) return this.readEvolutionProposal(activity, String(existing.proposal_id));
      const prior = proposal.supersedes ? this.readEvolutionProposal(activity, proposal.supersedes) : null;
      if (prior) check(prior.target === proposal.target && prior.owner === proposal.owner
        && JSON.stringify(prior.scope) === JSON.stringify(scope), 'invalid-proposal');
      const latest = this.#db.prepare(`SELECT proposal_id,version FROM evolution_proposals
        WHERE target=? AND owner=? AND scope_kind=? AND scope_id=? ORDER BY version DESC LIMIT 1`)
        .get(proposal.target, proposal.owner, scope.kind, scope.id);
      check((latest?.proposal_id ?? null) === (proposal.supersedes ?? null), 'proposal-stale');
      const version = Number(latest?.version ?? 0) + 1;
      const proposalId = randomUUID();
      const value: Omit<EvolutionProposal, 'hash'> = { schema: 'evolution-proposal@1', proposalId, version, target: proposal.target,
        expectedChange: proposal.expectedChange, owner: proposal.owner, scope, input: structuredClone(input),
        targetType, risk, evidenceRefs: structuredClone(proposal.evidenceRefs), evaluation: structuredClone(evaluation),
        ...(sourceUnits.length ? { sourceUnits: [...sourceUnits] } : {}),
        supersedes: proposal.supersedes ?? null, inert: true };
      const payload = JSON.stringify(value);
      const result = { ...value, hash: sha256(payload) };
      this.#db.prepare('INSERT INTO evolution_proposals VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(proposalId, version, proposal.target, proposal.expectedChange, proposal.owner, JSON.stringify(scope),
          JSON.stringify(proposal.evidenceRefs), JSON.stringify(evaluation), proposal.supersedes ?? null, payload, result.hash,
          new Date().toISOString(), scope.kind, scope.id, 1, request, targetType, risk, requestJson);
      for (const [ordinal, ref] of [input, ...proposal.evidenceRefs].entries()) {
        this.#db.prepare('INSERT INTO proposal_evidence VALUES (?,?,?,?,?,?,?)')
          .run(proposalId, ordinal, ref.binding.sessionId, ref.eventId, ref.locator, ref.hash, ref.contentHash);
      }
      for (const [ordinal, unitId] of sourceUnits.entries()) this.#db.prepare('INSERT INTO proposal_source_units VALUES (?,?,?)').run(proposalId, ordinal, unitId);
      if (scope.kind === 'project') this.#enqueueSourceProjection('proposal', proposalId, proposalId, scope.id, version, result.hash);
      return result;
    });
  }

  readEvolutionProposal(activity: Activity, proposalId: string): EvolutionProposal {
    return this.withActivity(activity, () => this.#proposalForProjects(proposalId, this.#registeredProjects()));
  }

  #registeredProjects(): string[] {
    return this.#db.prepare('SELECT project_id FROM projects WHERE owner_id=?').all(this.#binding.ownerId)
      .map(row => String(row.project_id));
  }

  #proposalPublicationPayload(value: EvolutionProposalInput | Omit<EvolutionProposal, 'hash'>): string {
    return JSON.stringify({ target: value.target, expectedChange: value.expectedChange,
      owner: value.owner, scope: value.scope, evidenceRefs: value.evidenceRefs, sourceUnits: value.sourceUnits ?? [],
      evaluation: value.evaluation, supersedes: value.supersedes ?? null, targetType: value.targetType ?? 'guidance', risk: value.risk ?? 'low' });
  }

  #assertProposalPublication(input: SourceAck, proposal: EvolutionProposalInput | Omit<EvolutionProposal, 'hash'>): void {
    for (const ref of [input, ...proposal.evidenceRefs]) check(!parseAnalysisArtifact(this.#archiveRef(ref).text), 'report-evidence-requires-approved-unit');
    const approval = this.#archiveRef(input);
    check(approval.role === 'user', 'proposal-publication-approval-required');
    let decision: { schema?: string; proposal?: EvolutionProposalInput };
    try { decision = JSON.parse(approval.text) as typeof decision; }
    catch { throw new Error('proposal-publication-approval-required'); }
    check(decision && Object.keys(decision).sort().join(',') === 'proposal,schema'
      && decision.schema === 'analysis-proposal-approval@1' && decision.proposal && typeof decision.proposal === 'object'
      && !Array.isArray(decision.proposal), 'proposal-publication-approval-required');
    check(this.#proposalPublicationPayload(decision.proposal) === this.#proposalPublicationPayload(proposal), 'proposal-publication-approval-mismatch');
  }

  #proposalForProjects(proposalId: string, projects: readonly string[], binding: Binding = this.#binding, discovery?: DiscoverySources): EvolutionProposal {
      uuid(proposalId);
      const row = this.#db.prepare('SELECT * FROM evolution_proposals WHERE proposal_id=? AND owner=?').get(proposalId, this.#binding.ownerId);
      check(row && (String(row.scope_kind) !== 'project' || projects.includes(String(row.scope_id))), 'source-scope-mismatch');
      check(sha256(String(row.payload)) === row.payload_hash, 'proposal-evidence-gap');
      let value: Omit<EvolutionProposal, 'hash'>;
      try { value = JSON.parse(String(row.payload)) as Omit<EvolutionProposal, 'hash'>; }
      catch { throw new Error('proposal-evidence-gap'); }
      check(value.schema === 'evolution-proposal@1' && value.proposalId === row.proposal_id && value.version === row.version
        && value.target === row.target && value.expectedChange === row.expected_change && value.owner === row.owner
        && value.supersedes === row.supersedes && value.inert === true && value.targetType === row.target_type && value.risk === row.risk
        && JSON.stringify(value.scope) === row.scope_json && value.scope.kind === row.scope_kind && value.scope.id === row.scope_id
        && JSON.stringify(value.evaluation) === row.evaluation_json && JSON.stringify(value.evidenceRefs) === row.evidence_json, 'proposal-evidence-gap');
      check(sha256(String(row.request_json)) === row.request_hash, 'proposal-evidence-gap');
      const request = JSON.parse(String(row.request_json)) as { input: SourceAck; proposal: EvolutionProposalInput };
      check(JSON.stringify(request.input) === JSON.stringify(value.input)
        && this.#proposalPublicationPayload(request.proposal) === this.#proposalPublicationPayload(value), 'proposal-evidence-gap');
      this.#validateScope(value.scope, projects, binding);
      const refs = [value.input, ...value.evidenceRefs];
      this.#checkEvidenceRows('proposal_evidence', 'proposal_id', proposalId, refs);
      for (const ref of refs) this.#validateRawSource(ref, undefined, value.scope, projects, binding, discovery);
      const units = this.#db.prepare('SELECT ordinal,unit_id FROM proposal_source_units WHERE proposal_id=? ORDER BY ordinal').all(proposalId);
      check(Array.isArray(value.sourceUnits ?? []) && units.length === (value.sourceUnits?.length ?? 0)
        && units.every((row, i) => row.ordinal === i && row.unit_id === value.sourceUnits![i]), 'proposal-evidence-gap');
      for (const id of value.sourceUnits ?? []) {
        check(value.scope.kind === 'project', 'source-scope-mismatch');
        this.#sourceUnit(id, discovery, value.scope.id);
      }
      this.#assertProposalPublication(value.input, value);
      return { ...value, hash: String(row.payload_hash) };
  }

  #checkEvidenceRows(table: 'verification_evidence' | 'proposal_evidence', key: 'run_id' | 'proposal_id', id: string, refs: SourceAck[]): void {
    const rows = this.#db.prepare(`SELECT * FROM ${table} WHERE ${key}=? ORDER BY ordinal`).all(id);
    check(rows.length === refs.length, 'evidence-reference-gap');
    for (const [ordinal, ref] of refs.entries()) {
      const row = rows[ordinal]!;
      check(row.ordinal === ordinal && row.source_owner === ref.binding.sessionId && row.source_event_id === ref.eventId
        && row.locator === ref.locator && row.hash === ref.hash && row.content_hash === ref.contentHash, 'evidence-reference-gap');
    }
  }

  #insertCandidate(record: MemoryRecord, job: Record<string, unknown>, request: string, context: SourceAck[] = [], captureJobId?: string): void {
    this.#db.prepare('INSERT INTO memory_records VALUES (?, ?, ?, ?, ?)')
      .run(record.recordId, this.#binding.ownerId, record.claimKey, record.source.binding.sessionId, new Date().toISOString());
    this.#insertRevision(record, context);
    const capturePayload = JSON.stringify({ schema: 'capture-job@1', source: record.source, recordId: record.recordId, scope: record.scope, ...job });
    if (!captureJobId) this.#insertCaptureJob(this.#issueOwner('job'), record.source, record.recordId, 'complete', capturePayload);
    this.#appendMemoryEvent(null, record, 'capture', record.source.eventId, { automatic: true, ...job }, request);
  }
  #rememberResult(status: RememberResult['status'], record: MemoryRecord, range: SourceAck[], reason: string | null): RememberResult {
    const stage: RememberResult['stage'] = record.lifecycle !== 'candidate' ? record.lifecycle
      : record.verification === 'verified' ? 'verified' : 'candidate';
    const batch = this.#db.prepare(`SELECT batch_id FROM memory_events WHERE record_id=? AND kind='activate'
      ORDER BY seq DESC LIMIT 1`).get(record.recordId);
    return { status, stage, reason, record: structuredClone(record), batchId: batch ? String(batch.batch_id) : null,
      range: structuredClone(range), verification: record.verificationRunId ? this.#verificationOf(record) : null };
  }
  #verificationOf(record: MemoryRecord): RememberVerification {
    const row = this.#db.prepare('SELECT * FROM verification_runs WHERE run_id=?').get(record.verificationRunId);
    check(row && row.record_id === record.recordId && sha256(String(row.evidence_json)) === row.evidence_hash, 'verification-evidence-gap');
    return { runId: String(row.run_id), verifier: row.verifier as RememberVerification['verifier'],
      result: row.result as RememberVerification['result'], reason: row.reason === null ? null : String(row.reason),
      evidence: JSON.parse(String(row.evidence_json)) as SourceAck[] };
  }
  #activeClaim(claimKey: string, statement: OwnerMemoryStatement, scope: MemoryScope, exclude: string | null): MemoryRecord | null {
    const rows = this.#db.prepare(`SELECT h.record_id,v.content FROM memory_heads h JOIN memory_records r ON r.record_id=h.record_id
      JOIN memory_revisions v ON v.revision_id=h.revision_id
      WHERE r.owner_id=? AND v.type=? AND h.lifecycle='active' AND h.scope_kind=? AND h.scope_id=? AND h.record_id IS NOT ?`)
      .all(this.#binding.ownerId, statement.type, scope.kind, scope.id, exclude);
    for (const row of rows) {
      if (String(row.content).trim().normalize('NFC') !== claimKey) continue;
      const record = this.#readMemoryUnsafe(String(row.record_id));
      if (record.type === statement.type && record.content.trim().normalize('NFC') === claimKey && record.appliesTo.length === 0) return record;
    }
    return null;
  }
  /** Which fast-lane step owns the current head, or null when a later event (any lane) does. */
  #fastLaneHead(record: MemoryRecord): 'capture' | 'resolve-scope' | 'verify' | 'activate' | null {
    const row = this.#db.prepare('SELECT * FROM memory_events WHERE event_id=? AND record_id=?')
      .get(record.headEventId, record.recordId);
    check(row && sha256(String(row.payload)) === row.payload_hash, 'memory-evidence-gap');
    checkMemoryEventFacts(row, JSON.parse(String(row.payload)));
    const kind = String(row.kind);
    return ['capture', 'resolve-scope', 'verify', 'activate'].includes(kind) && row.lane === 'owner-fast-lane'
      ? kind as 'capture' | 'resolve-scope' | 'verify' | 'activate' : null;
  }
  #capturedSnapshot(recordId: string): MemoryRecord {
    const row = this.#db.prepare("SELECT after_snapshot FROM memory_events WHERE record_id=? AND kind='capture' ORDER BY seq LIMIT 1").get(recordId);
    check(row, 'capture-evidence-gap');
    return this.#parseMemorySnapshot(String(row.after_snapshot));
  }
  /** A later owner input already attached to an existing claim resolves to that claim on replay. */
  #corroboratedRecord(input: SourceAck): MemoryRecord | null {
    const row = this.#db.prepare(`SELECT * FROM provenance_refs WHERE owner_id=? AND source_event_id=?
      AND role='corroboration' ORDER BY rowid LIMIT 1`).get(input.binding.sessionId, input.eventId);
    if (!row) return null;
    const source = this.#readProvenance(row, 'capture-evidence-gap');
    check(source.hash === input.hash && source.contentHash === input.contentHash, 'capture-evidence-gap');
    return this.#readMemoryUnsafe(String(row.record_id));
  }
  #corroborate(record: MemoryRecord, range: SourceAck[]): void {
    const attached = new Set(this.#db.prepare('SELECT source_event_id FROM provenance_refs WHERE record_id=? AND revision_id=?')
      .all(record.recordId, record.revisionId).map(row => String(row.source_event_id)));
    for (const [index, source] of range.entries()) {
      if (!attached.has(source.eventId)) this.#insertProvenance(record, source, index === range.length - 1 ? 'corroboration' : 'context');
    }
  }
  #insertProvenance(record: MemoryRecord, source: SourceAck, role: 'source' | 'context' | 'corroboration'): void {
    const provenance = { schema: 'provenance-ref@1', recordId: record.recordId, revisionId: record.revisionId,
      ownerKind: 'session', ownerId: source.binding.sessionId, source, ...(role === 'source' ? {} : { role }) };
    const payload = JSON.stringify(provenance);
    this.#db.prepare('INSERT INTO provenance_refs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), record.recordId, record.revisionId, 'session', source.binding.sessionId, JSON.stringify(source),
        source.eventId, source.locator, source.contentHash, payload, sha256(payload), role);
  }

  #saveVerification(record: MemoryRecord, result: 'pass' | 'block' | 'evidence-gap', evidence: SourceAck[],
    verifier: RememberVerification['verifier'], reason: string | null, sourceUnits: string[] = []): string {
    check(result !== 'pass' || evidence.length > 0, 'verification-evidence-required');
    check((result === 'pass') === (reason === null), 'verification-reason-required');
    const runId = randomUUID();
    const bytes = JSON.stringify(evidence);
    this.#db.prepare('INSERT INTO verification_runs VALUES (?,?,?,?,?,?,?,?,?)')
      .run(runId, record.recordId, record.revisionId, result, bytes, sha256(bytes), new Date().toISOString(), verifier, reason);
    for (const [ordinal, ref] of evidence.entries()) {
      this.#validateVerificationSource(ref, record.scope, sourceUnits);
      this.#db.prepare('INSERT INTO verification_evidence VALUES (?,?,?,?,?,?,?)')
        .run(runId, ordinal, ref.binding.sessionId, ref.eventId, ref.locator, ref.hash, ref.contentHash);
    }
    for (const [ordinal, unitId] of sourceUnits.entries()) {
      this.#db.prepare('INSERT INTO verification_source_units VALUES (?,?,?)').run(runId, ordinal, unitId);
    }
    return runId;
  }
  #readProvenance(row: Record<string, unknown>, reason = 'memory-evidence-gap'): SourceAck {
    check(sha256(String(row.payload)) === row.payload_hash, reason);
    const value = JSON.parse(String(row.payload)) as { schema: string; recordId: string; revisionId: string;
      ownerKind: string; ownerId: string; source: SourceAck; role?: string };
    check(value.schema === 'provenance-ref@1' && value.recordId === row.record_id && value.revisionId === row.revision_id
      && value.ownerKind === 'session' && value.ownerKind === row.owner_kind && value.ownerId === row.owner_id
      && value.ownerId === value.source.binding.sessionId && JSON.stringify(value.source) === row.source_json
      && value.source.eventId === row.source_event_id && value.source.locator === row.locator && value.source.contentHash === row.content_hash
      && (value.role ?? 'source') === row.role && (value.role === undefined || value.role === 'context' || value.role === 'corroboration'), reason);
    return value.source;
  }
  #memorySources(record: MemoryRecord): SourceAck[] {
    const sources: SourceAck[] = [record.source];
    for (const row of this.#db.prepare('SELECT * FROM provenance_refs WHERE record_id=? ORDER BY rowid').all(record.recordId)) {
      const source = this.#readProvenance(row);
      if (!sources.some(existing => sameSourceAck(existing, source))) sources.push(source);
    }
    return sources;
  }
  #suppressionPeers(sources: readonly SourceAck[], scope: MemoryScope, appliesTo: string[]): MemoryRecord[] {
    const rows = this.#db.prepare(`SELECT h.record_id,e.payload,e.payload_hash FROM memory_heads h
      JOIN memory_records r ON r.record_id=h.record_id JOIN memory_events e ON e.record_id=h.record_id
      WHERE r.owner_id=? AND h.scope_kind=? AND h.scope_id=? AND h.lifecycle='tombstoned'
        AND e.kind='forget' AND e.seq=(SELECT MAX(f.seq) FROM memory_events f WHERE f.record_id=h.record_id AND f.kind='forget')`)
      .all(this.#binding.ownerId, scope.kind, scope.id);
    const peers: MemoryRecord[] = [];
    for (const row of rows) {
      const record = this.#readMemoryHead(String(row.record_id));
      const recordAppliesTo = canonicalMemoryConditions(this.#readAppliesTo(record.revisionId));
      const recordSources = this.#memorySources(record);
      check(sha256(String(row.payload)) === row.payload_hash, 'memory-evidence-gap');
      const { before, suppression } = JSON.parse(String(row.payload)) as { before: MemoryRecord;
        suppression: { ownerId: string; recordId: string; revisionId: string; headEventId: string;
          scope: MemoryScope; appliesTo: string[]; claimKey: string; contentHash: string; sources: SourceAck[] } };
      check(suppression && suppression.ownerId === this.#binding.ownerId && suppression.recordId === row.record_id
        && suppression.revisionId === before.revisionId && suppression.revisionId === record.revisionId
        && suppression.headEventId === before.headEventId
        && suppression.claimKey === before.claimKey && suppression.claimKey === record.claimKey
        && suppression.contentHash === before.contentHash && suppression.contentHash === record.contentHash
        && JSON.stringify(suppression.scope) === JSON.stringify(before.scope)
        && JSON.stringify(suppression.scope) === JSON.stringify(record.scope)
        && JSON.stringify(suppression.appliesTo) === JSON.stringify(canonicalMemoryConditions(before.appliesTo))
        && JSON.stringify(suppression.appliesTo) === JSON.stringify(recordAppliesTo)
        && suppression.sources.some(source => sameSourceAck(source, before.source))
        && suppression.sources.length === recordSources.length
        && recordSources.every(source => suppression.sources.some(saved => sameSourceAck(saved, source))), 'memory-evidence-gap');
      // A CLI archive session is the logical source lineage; event IDs and byte ranges are versions within it.
      if (JSON.stringify(recordAppliesTo) === JSON.stringify(canonicalMemoryConditions(appliesTo))
        && recordSources.some(source => sources.some(input => input.binding.ownerId === source.binding.ownerId
          && input.binding.sessionId === source.binding.sessionId))) peers.push(record);
    }
    return peers;
  }
  #suppressed(claimKey: string, sources: readonly SourceAck[], scope: MemoryScope, appliesTo: string[]): MemoryRecord | null {
    return this.#suppressionPeers(sources, scope, appliesTo).find(record => record.claimKey === claimKey
      || record.content.trim().normalize('NFC') === claimKey) ?? null;
  }
  retrieveMemorySource(activity: Activity, request: { recordId: string; offset: number; limit: number; grantId?: string },
    coveredProjects?: readonly string[]): SourceExcerpt & { record: MemoryRecord } {
    return this.withActivity(activity, () => {
      check(request && Object.keys(request).every(key => ['recordId', 'offset', 'limit', 'grantId'].includes(key)), 'invalid-source-request');
      uuid(request.recordId);
      check(Number.isSafeInteger(request.offset) && request.offset >= 0
        && Number.isSafeInteger(request.limit) && request.limit > 0 && request.limit <= 4096, 'invalid-range');
      const grant = request.grantId ? this.#discoveryProjects(activity, request.grantId) : null;
      const projects = coveredProjects ?? grant?.projects ?? localProjects(this.#binding);
      const record = this.#readMemoryHead(request.recordId, projects);
      this.assertRetrievedMemory(activity, record, request.grantId, projects);
      const targetProjects = record.scope.kind === 'project' ? [record.scope.id]
        : record.scope.kind === 'workspace' ? this.#db.prepare(`SELECT project_id FROM workspace_projects
          WHERE workspace_id=? AND project_id IN (${projects.map(() => '?').join(',')}) ORDER BY project_id`)
          .all(record.scope.id, ...projects).map(row => String(row.project_id)) : projects;
      const targets = grant ? targetProjects.map(projectId => grant.targets.get(projectId) ?? {})
        : [{ agent: 'cli', platform: process.platform }];
      check(targets.some(target => memoryApplicability(record.appliesTo, target) !== 'inapplicable'), 'memory-inapplicable');
      const result = { ...this.#sourceExcerpt(activity, record.source, request.offset, request.limit, projects), record };
      if (grant) {
        const bytes = Buffer.byteLength(JSON.stringify(result));
        check(grant.remaining > 0 && grant.remainingQueries > 0 && grant.remainingBytes >= bytes, 'discovery-budget-exhausted');
        check(this.#db.prepare(`UPDATE memory_discovery_grants SET used_queries=used_queries+1,used_results=used_results+1,used_bytes=used_bytes+?
          WHERE grant_id=? AND state='active' AND used_queries<max_queries AND used_results+1<=max_results AND used_bytes+?<=max_bytes`)
          .run(bytes, request.grantId!, bytes).changes === 1, 'discovery-budget-stale');
      }
      return result;
    });
  }

  expandSource(activity: Activity, request: { ref: SourceAck; offset: number; limit: number }): SourceExcerpt;
  expandSource(activity: Activity, request: { recordId: string; offset: number; limit: number }): SourceExcerpt;
  expandSource(activity: Activity, request: { unitId: string; offset: number; limit: number; grantId?: string; queryId?: string }): SourceUnitExcerpt;
  expandSource(activity: Activity, request: SourceExpandRequest | { recordId: string; offset: number; limit: number }): SourceExcerpt | SourceUnitExcerpt {
    return this.withActivity(activity, () => {
      check(request && typeof request === 'object', 'invalid-source-request');
      const { offset, limit } = request;
      check(Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(limit) && limit > 0 && limit <= 4096, 'invalid-range');
      if ('unitId' in request) return this.#expandSourceUnit(activity, request);
      const record = 'recordId' in request ? this.#readMemoryUnsafe(request.recordId) : null;
      check(Object.keys(request).sort().join(',') === (record ? 'limit,offset,recordId' : 'limit,offset,ref'), 'invalid-source-request');
      const ref = record ? record.source : (request as { ref: SourceAck }).ref;
      const localSession = ref?.binding && this.#sessionReadScope(ref);
      check(localSession || record && this.#binding.projectId !== null && this.#sourceAllowedForScope(ref, record.scope), 'source-scope-mismatch');
      this.#validateSource(ref, undefined, record?.scope);
      return this.#sourceExcerpt(activity, ref, offset, limit);
    });
  }

  #sourceExcerpt(activity: Activity, ref: SourceAck, offset: number, limit: number, projects?: readonly string[]): SourceExcerpt {
    check(!this.#isCaptureOutput(ref), 'source-derived');
    this.#assertRawSourceAccess(activity, ref, projects);
    const raw = this.#archiveRef(ref).text;
    const artifact = parseAnalysisArtifact(raw);
    if (artifact) {
      this.#assertAnalysisTask(activity, artifact.header);
      this.#analysisReferences(raw);
    }
    const points = Array.from(raw);
    check(offset <= points.length, 'invalid-range');
    const text = points.slice(offset, offset + limit).join('');
    const end = Math.min(offset + limit, points.length);
    return { ref: structuredClone(ref), text, offset, end, total: points.length,
      truncated: offset > 0 || end < points.length, excerptHash: sha256(text) };
  }

  #expandSourceUnit(activity: Activity, request: { unitId: string; offset: number; limit: number; grantId?: string; queryId?: string }): SourceUnitExcerpt {
    check(Object.keys(request).every(key => ['unitId','offset','limit','grantId','queryId'].includes(key)), 'invalid-source-request');
    check((!request.grantId && request.queryId === undefined) || (request.grantId && typeof request.queryId === 'string'), 'source-query-id-required');
    if (request.grantId) uuid(request.queryId!);
    const requestHash = sha256(JSON.stringify({ operation: 'expand', sessionId: this.#binding.sessionId,
      grantId: request.grantId, unitId: request.unitId, offset: request.offset, limit: request.limit }));
    const receipt = request.grantId ? this.#sourceQueryReceipt(request.grantId, request.queryId!) : null;
    check(!receipt || receipt.request_hash === requestHash, 'source-query-identity-conflict');
    let grant: { projects: string[]; targets: Map<string, SearchTarget>; remaining: number; remainingBytes: number; remainingQueries: number } | null = null;
    try { grant = request.grantId ? this.#discoveryProjects(activity, request.grantId) : null; }
    catch (error) {
      const state = request.grantId ? this.#db.prepare('SELECT state FROM memory_discovery_grants WHERE grant_id=?')
        .get(request.grantId)?.state : null;
      if (receipt && state === 'active' && error instanceof Error
        && (error.message.startsWith('source-evidence-gap') || error.message.startsWith('archive-integrity'))) {
        throw new Error('source-query-result-stale', { cause: error });
      }
      throw error;
    }
    const projects = grant?.projects ?? localProjects(this.#binding);
    const published = this.#db.prepare('SELECT project_id FROM source_units WHERE unit_id=? AND owner_id=?')
      .get(request.unitId, this.#binding.ownerId);
    let kind: SourceUnitExcerpt['kind'], version: number, contentHash: string, full: string;
    let expectedSource: SourceAck, projectId: string;
    try {
      if (published) {
        check(projects.includes(String(published.project_id)), 'source-scope-mismatch');
        const { unit, text } = this.#sourceUnit(request.unitId);
        kind = unit.kind; version = unit.version; contentHash = unit.contentHash; full = text;
        expectedSource = unit.ref; projectId = unit.projectId;
      } else {
        const proposal = this.#proposalForProjects(request.unitId, projects);
        const row = this.#db.prepare('SELECT payload FROM evolution_proposals WHERE proposal_id=?').get(request.unitId)!;
        kind = 'proposal'; version = proposal.version; contentHash = proposal.hash; full = String(row.payload);
        expectedSource = proposal.input;
        projectId = proposal.scope.kind === 'project' ? proposal.scope.id : requireProject(this.#binding);
      }
    } catch (error) {
      if (receipt) throw new Error('source-query-result-stale', { cause: error });
      throw error;
    }
    const points = Array.from(full);
    check(request.offset <= points.length, 'invalid-range');
    const end = Math.min(points.length, request.offset + request.limit);
    const text = points.slice(request.offset, end).join('');
    const result: SourceUnitExcerpt = { unitId: request.unitId, locator: sourceUnitLocator(kind, request.unitId, version),
      kind, version, projectId, sourceProjectId: expectedSource.binding.projectId, sourceOwnerId: expectedSource.binding.ownerId,
      sourceSessionId: expectedSource.binding.sessionId, contentHash,
      text, offset: request.offset, end, total: points.length, truncated: request.offset > 0 || end < points.length,
      excerptHash: sha256(text) };
    if (grant) {
      const size = Buffer.byteLength(JSON.stringify(result));
      if (receipt) {
        check(receipt.page_hash === sha256(JSON.stringify(result)), 'source-query-result-stale');
      } else {
        check(grant.remaining > 0 && grant.remainingQueries > 0 && grant.remainingBytes >= size, 'discovery-budget-exhausted');
        check(this.#db.prepare(`UPDATE memory_discovery_grants SET used_queries=used_queries+1, used_results=used_results+1, used_bytes=used_bytes+?
          WHERE grant_id=? AND state='active' AND used_queries<max_queries AND used_results+1<=max_results AND used_bytes+?<=max_bytes`)
          .run(size, request.grantId!, size).changes === 1, 'discovery-budget-stale');
        this.#recordSourceQueryReceipt(request.grantId!, request.queryId!, requestHash, sha256(JSON.stringify(result)), 1, size, [result]);
      }
    }
    return result;
  }

  #archiveRef(ref: SourceAck, discovery?: DiscoverySources, publicationEvidence = false): { text: string; role?: 'user' | 'assistant' | 'tool' } {
    check(ref?.schema === 'cli-source-ack@1' && ref.status === 'durable'
      && ref.binding?.ownerId === this.#binding.ownerId && ref.binding.hostId === this.#binding.hostId, 'source-scope-mismatch');
    const source = this.sessionSource(ref.binding);
    try { sameFile(source.path, source.identity); }
    catch (error) {
      const missing = error as NodeJS.ErrnoException;
      if (discovery && error instanceof Error && missing.code === 'ENOENT' && missing.path === source.path) throw new MissingDiscoveryArchive(ref, error);
      throw error;
    }
    uuid(ref.eventId);
    check(!this.#db.prepare("SELECT 1 FROM source_appends WHERE source_owner=? AND source_event_id=? AND status='pending'")
      .get(ref.binding.sessionId, ref.eventId), 'archive-append-pending');
    check(/^[0-9a-f]{64}$/i.test(ref.hash) && /^[0-9a-f]{64}$/i.test(ref.contentHash)
      && typeof ref.locator === 'string' && ref.locator.length > 0
      && Number.isSafeInteger(ref.byteLength) && ref.byteLength > 0, 'invalid-source-ref');
    check(this.#readSource, 'source-reader-unavailable');
    let result: { text: string; role?: 'user' | 'assistant' | 'tool' };
    try { result = this.#readSource(ref); }
    catch (error) {
      if (error instanceof Error && error.message.startsWith('archive-integrity')) throw error;
      throw new Error('source-evidence-gap', { cause: error });
    }
    check(sha256(result.text) === ref.contentHash, 'source-evidence-gap');
    if (!this.#auditingSources) check(recoveryAllowsRead(this.#db, ref, publicationEvidence), 'discovery-not-authorized');
    return result;
  }

  #validateSource(input: SourceAck, content?: string,
    targetScope: MemoryScope = input?.binding.sessionId === this.#binding.sessionId
      ? { kind: 'session', id: this.#binding.sessionId, resolved: false } : localScope(this.#binding), projects: readonly string[] = localProjects(this.#binding),
    binding: Binding = this.#binding, discovery?: DiscoverySources): { text: string; role?: 'user' | 'assistant' | 'tool' } {
    check(input?.schema === 'cli-source-ack@1' && input.status === 'durable'
      && input.binding.ownerId === binding.ownerId && input.binding.hostId === binding.hostId, 'source-scope-mismatch');
    this.#validateScope(targetScope, projects, binding);
    check(this.#sourceAllowedForScope(input, targetScope), 'source-scope-mismatch');
    const source = this.#archiveRef(input, discovery);
    if (content !== undefined) {
      check(typeof content === 'string' && content.length > 0 && Buffer.byteLength(content) <= 65536, 'invalid-memory-content');
    }
    return source;
  }
  #validateRawSource(input: SourceAck, content?: string, targetScope?: MemoryScope, projects?: readonly string[], binding: Binding = this.#binding,
    discovery?: DiscoverySources): void {
    discovery?.assertRead(input);
    const source = this.#validateSource(input, content, targetScope, projects, binding, discovery);
    check(!this.#isCaptureOutput(input), 'source-derived');
    this.#analysisReferences(source.text, discovery);
  }

  #sourceAllowedForScope(ref: SourceAck, scope: MemoryScope): boolean {
    const binding = ref.binding;
    if (scope.kind === 'project') return binding.projectId === scope.id || this.#resolvedSource(ref, scope.id);
    if (scope.kind === 'session') return binding.sessionId === scope.id;
    if (scope.kind === 'personal') return binding.projectId !== null && binding.ownerId === scope.id;
    return Boolean(this.#db.prepare(`SELECT 1 FROM workspace_projects m JOIN workspaces w ON w.workspace_id=m.workspace_id
      WHERE m.workspace_id=? AND m.project_id=? AND w.owner_id=?`).get(scope.id, binding.projectId, this.#binding.ownerId));
  }

  #validateScope(scope: MemoryScope, projects: readonly string[] = localProjects(this.#binding), binding: Binding = this.#binding): MemoryScope {
    check(scope && ['project', 'workspace', 'personal', 'session'].includes(scope.kind) && typeof scope.id === 'string', 'invalid-memory-scope');
    uuid(scope.id);
    check(Object.keys(scope).every(key => ['kind','id','resolved'].includes(key)) && typeof scope.resolved === 'boolean', 'invalid-memory-scope');
    if (scope.kind === 'project') check(projects.includes(scope.id) && scope.resolved, 'invalid-memory-scope');
    if (scope.kind === 'personal') check(projects.length > 0 && scope.id === binding.ownerId && scope.resolved, 'invalid-memory-scope');
    if (scope.kind === 'session') check(scope.id === binding.sessionId && !scope.resolved, 'invalid-memory-scope');
    if (scope.kind === 'workspace') {
      check(scope.resolved && this.#db.prepare(`SELECT 1 FROM workspace_projects m JOIN workspaces w ON w.workspace_id=m.workspace_id
        WHERE m.workspace_id=? AND m.project_id IN (${projects.map(() => '?').join(',')}) AND w.owner_id=?`)
        .get(scope.id, ...projects, binding.ownerId), 'workspace-unavailable');
    }
    return structuredClone(scope);
  }
  #normalizeAppliesTo(value: string[]): string[] {
    check(Array.isArray(value) && value.every(item => typeof item === 'string' && item.length > 0
      && Buffer.byteLength(item) <= 256 && parseMemoryCondition(item) !== null), 'invalid-memory-scope');
    const normalized = [...value].sort();
    check(new Set(normalized).size === normalized.length, 'invalid-memory-scope');
    return normalized;
  }
  #businessSnapshot(record: MemoryRecord): string {
    const { hash: _hash, headEventId: _event, ...business } = record;
    return JSON.stringify(business);
  }
  #eligible(record: MemoryRecord): void {
    check(record.scope.resolved && record.verification === 'verified' && !record.conflictSetId, 'memory-not-eligible');
    check(!memoryTemporalStatus(record, Date.now()), 'memory-not-current');
    this.#validateMemorySources(record);
  }
  #discoverySourceChecks(activity: Activity, projects: readonly string[], allowed: readonly string[]): MemorySourceCheck {
    const discovery: DiscoverySources = { activity, projects, assertRead: (ref, publishedProject) => {
      const origin = ref.binding.projectId;
      if (publishedProject !== undefined) {
        // An approved publication can belong to a different project from its authoring session.
        check(projects.includes(publishedProject) && !(origin !== null && allowed.includes(origin) && !projects.includes(origin)), 'source-scope-mismatch');
      } else if (origin === null) {
        check(projects.some(project => this.#resolvedSource(ref, project)), 'source-scope-mismatch');
      } else check(projects.includes(origin), 'source-scope-mismatch');
      this.#assertRawSourceAccess(activity, ref, projects);
    } };
    return { records: new Map(), discovery };
  }
  #validateMemorySources(record: MemoryRecord, projects: readonly string[] = localProjects(this.#binding),
    sourceChecks: MemorySourceCheck = { records: new Map() }): void {
    const key = `${record.recordId}/${record.headEventId}`, { records, discovery } = sourceChecks;
    check(records.get(key) !== 'checking', 'comparison-evidence-gap');
    if (records.get(key) === 'checked') return;
    records.set(key, 'checking');
    try {
      this.#validateRawSource(record.source, undefined, record.scope, projects, this.#binding, discovery);
      this.#checkVerification(record, true, projects, sourceChecks);
      for (const row of this.#db.prepare('SELECT * FROM provenance_refs WHERE record_id=? AND revision_id=?')
        .all(record.recordId, record.revisionId)) {
        const ref = this.#readProvenance(row);
        this.#validateRawSource(ref, undefined, record.scope, projects, this.#binding, discovery);
      }
      records.set(key, 'checked');
    } finally {
      if (records.get(key) === 'checking') records.delete(key);
    }
  }
  #verificationEvidence(row: Record<string, unknown>, reason = 'verification-evidence-gap'): SourceAck[] {
    check(sha256(String(row.evidence_json)) === row.evidence_hash, reason);
    const evidence = JSON.parse(String(row.evidence_json)) as SourceAck[];
    check(Array.isArray(evidence) && (row.result !== 'pass' || evidence.length > 0), reason);
    this.#checkEvidenceRows('verification_evidence', 'run_id', String(row.run_id), evidence);
    return evidence;
  }
  #verificationSourceUnits(runId: string, reason = 'verification-evidence-gap'): string[] {
    const rows = this.#db.prepare('SELECT ordinal,unit_id FROM verification_source_units WHERE run_id=? ORDER BY ordinal').all(runId);
    return rows.map((row, index) => {
      check(Number(row.ordinal) === index, reason);
      return String(row.unit_id);
    });
  }
  #checkVerificationEvent(row: Record<string, unknown>, sourceUnits: string[], includeComparison: boolean): void {
    const event = this.#db.prepare(`SELECT kind,payload,payload_hash FROM memory_events
      WHERE record_id=? AND revision_id=? AND verification_run_id=?`)
      .get(String(row.record_id), String(row.revision_id), String(row.run_id));
    check(event && (includeComparison || event.kind !== 'comparison')
      && sha256(String(event.payload)) === event.payload_hash, 'verification-evidence-gap');
    const saved = JSON.parse(String(event.payload));
    check(saved.runId === row.run_id && saved.result === row.result && row.evidence_json === JSON.stringify(saved.evidence)
      && JSON.stringify(saved.sourceUnits ?? []) === JSON.stringify(sourceUnits), 'verification-evidence-gap');
  }
  #checkVerification(record: MemoryRecord, readSources = false, projects: readonly string[] = localProjects(this.#binding),
    sourceChecks?: MemorySourceCheck): void {
    if (!record.verificationRunId) { check(!['verified','conflicted'].includes(record.verification), 'verification-evidence-gap'); return; }
    const row = this.#db.prepare('SELECT * FROM verification_runs WHERE run_id=?').get(record.verificationRunId);
    check(row && row.record_id === record.recordId && row.revision_id === record.revisionId
      && (!['verified','conflicted'].includes(record.verification) || row.result === 'pass'), 'verification-evidence-gap');
    const evidence = this.#verificationEvidence(row);
    const sourceUnits = this.#verificationSourceUnits(record.verificationRunId);
    this.#checkVerificationEvent(row, sourceUnits, false);
    if (readSources) {
      for (const ref of evidence) this.#validateVerificationSource(ref, record.scope, sourceUnits, projects, sourceChecks?.discovery);
      this.#checkComparisonEvidence(record, projects, true, sourceChecks);
    }
  }
  #checkComparisonEvidence(record: MemoryRecord, projects: readonly string[], readSources = true,
    sourceChecks: MemorySourceCheck = { records: new Map() }): void {
    const links = this.#db.prepare(`SELECT e.event_id,e.kind,e.comparison_event_id FROM memory_events e WHERE e.record_id=? AND e.revision_id=?
      AND e.seq <= (SELECT seq FROM memory_events WHERE event_id=?)
      AND (e.comparison_event_id IS NOT NULL OR (e.event_id=? AND e.kind='comparison'))
      AND NOT EXISTS (SELECT 1 FROM memory_events r WHERE r.record_id=e.record_id AND r.kind='rollback'
        AND r.target_event_id=e.event_id AND r.seq <= (SELECT seq FROM memory_events WHERE event_id=?))`)
      .all(record.recordId, record.revisionId, record.headEventId, record.headEventId, record.headEventId);
    const checked = new Set<string>();
    for (const link of links) {
      const id = link.kind === 'comparison' ? String(link.event_id) : String(link.comparison_event_id);
      const final = this.#db.prepare("SELECT * FROM memory_events WHERE event_id=? AND kind='comparison'").get(id);
      check(final && final.record_id !== null && sha256(String(final.payload)) === final.payload_hash, 'comparison-evidence-gap');
      this.#replayComparisonChain(String(final.record_id), String(final.event_id));
      const start = this.#db.prepare('SELECT seq FROM memory_events WHERE record_id=? AND event_id=?')
        .get(final.record_id!, final.comparison_origin_id!);
      check(start && Number(start.seq) < Number(final.seq), 'comparison-evidence-gap');
      for (const event of this.#db.prepare("SELECT * FROM memory_events WHERE record_id=? AND seq>? AND seq<=? AND kind='comparison'")
        .all(final.record_id!, start.seq!, final.seq!)) {
        if (event.verification_run_id === null) continue;
        const runId = String(event.verification_run_id);
        if (checked.has(runId)) continue;
        checked.add(runId);
        const verdict = JSON.parse(String(event.payload));
        const proof = this.#db.prepare('SELECT * FROM verification_runs WHERE run_id=?').get(runId);
        check(proof && proof.record_id === final.record_id && proof.revision_id === final.revision_id
          && proof.result === verdict.result && proof.evidence_json === JSON.stringify(verdict.evidence), 'comparison-evidence-gap');
        const sourceUnits = this.#verificationSourceUnits(runId, 'comparison-evidence-gap');
        check(JSON.stringify(verdict.sourceUnits ?? []) === JSON.stringify(sourceUnits), 'comparison-evidence-gap');
        this.#verificationEvidence(proof, 'comparison-evidence-gap');
        if (proof.result !== 'pass') continue;
        if (readSources) {
          for (const ref of verdict.evidence as SourceAck[])
            this.#validateVerificationSource(ref, record.scope, sourceUnits, projects, sourceChecks.discovery);
          if (event.comparison_relation === 'same-claim') {
            const candidateEndpoint = this.#parseMemorySnapshot(String(event.before_snapshot));
            const peerRow = this.#db.prepare(`SELECT e.after_snapshot,e.payload,e.payload_hash FROM memory_events e
              JOIN memory_records r ON r.record_id=e.record_id
              WHERE e.event_id=? AND e.record_id=? AND e.revision_id=? AND r.owner_id=?`)
              .get(event.comparison_peer_head_id!, event.comparison_peer_id!, event.comparison_peer_revision_id!, this.#binding.ownerId);
            check(peerRow && sha256(String(peerRow.payload)) === peerRow.payload_hash, 'comparison-evidence-gap');
            const peerEndpoint = this.#parseMemorySnapshot(String(peerRow.after_snapshot));
            for (const endpoint of [candidateEndpoint, peerEndpoint]) {
              const frozen = this.#db.prepare(`SELECT e.after_snapshot,e.payload,e.payload_hash FROM memory_events e
                JOIN memory_records r ON r.record_id=e.record_id WHERE e.event_id=? AND e.record_id=? AND r.owner_id=?`)
                .get(endpoint.headEventId, endpoint.recordId, this.#binding.ownerId);
              check(frozen && sha256(String(frozen.payload)) === frozen.payload_hash
                && frozen.after_snapshot === this.#snapshotBytes(endpoint)
                && JSON.stringify(JSON.parse(String(frozen.payload)).after) === frozen.after_snapshot, 'comparison-evidence-gap');
              this.#verifyRevision(endpoint);
            }
            const donor = event.same_claim_candidate_id ? peerEndpoint : candidateEndpoint;
            if (donor.recordId !== record.recordId) this.#validateMemorySources(donor, projects, sourceChecks);
          }
        }
      }
    }
  }
  #validateVerificationSource(ref: SourceAck, scope: MemoryScope, sourceUnits: string[], projects: readonly string[] = localProjects(this.#binding),
    discovery?: DiscoverySources): void {
    if (scope.kind === 'project' && sourceUnits.length) {
      this.#validateScope(scope, projects);
      // Only units actually expanded for this verification can stand in for the full raw reference.
      const units = sourceUnits.map(id => this.#sourceUnit(id, discovery, scope.id).unit);
      if (units.some(unit => sameSourceAck(unit.ref, ref))) return;
    }
    this.#validateRawSource(ref, undefined, scope, projects, this.#binding, discovery);
  }
  #withMemoryHash(record: Omit<MemoryRecord, 'hash'> & { hash?: string }): MemoryRecord {
    const { hash: _hash, ...snapshot } = record;
    return { ...snapshot, hash: sha256(JSON.stringify(snapshot)) };
  }
  #snapshotBytes(record: MemoryRecord): string {
    const { hash: _hash, ...snapshot } = record;
    return JSON.stringify(snapshot);
  }
  #parseMemorySnapshot(value: string): MemoryRecord {
    const record = JSON.parse(value) as Omit<MemoryRecord, 'hash'>;
    check(record.schema === 'memory-record@1' && typeof record.recordId === 'string' && typeof record.headEventId === 'string', 'memory-evidence-gap');
    return this.#withMemoryHash(record);
  }
  #verifyRevision(record: MemoryRecord): void {
    const revision = this.#db.prepare('SELECT * FROM memory_revisions WHERE revision_id=?').get(record.revisionId);
    check(revision && revision.record_id === record.recordId && revision.revision === record.revision
      && revision.content === record.content && revision.content_hash === record.contentHash
      && revision.type === record.type && revision.valid_from === record.validFrom && revision.valid_until === record.validUntil
      && revision.source_project_id === record.source.binding.projectId && revision.scope_kind === record.scope.kind && revision.scope_id === record.scope.id
      && Number(revision.scope_resolved) === (record.scope.resolved ? 1 : 0)
      && JSON.stringify(this.#readAppliesTo(record.revisionId)) === JSON.stringify(record.appliesTo)
      && revision.source_json === JSON.stringify(record.source) && revision.source_event_id === record.source.eventId
      && revision.source_hash === record.source.hash && revision.source_content_hash === record.source.contentHash
      && revision.source_locator === record.source.locator && sha256(record.content) === record.contentHash, 'memory-evidence-gap');
  }
  #replayMemory(recordId: string): MemoryRecord {
    const owner = this.#db.prepare('SELECT owner_id,claim_key,source_lineage FROM memory_records WHERE record_id=?').get(recordId);
    check(owner?.owner_id === this.#binding.ownerId, 'memory-not-found');
    const events = this.#db.prepare('SELECT * FROM memory_events WHERE record_id=? ORDER BY seq').all(recordId);
    let previous: string | null = null;
    let current: MemoryRecord | null = null;
    for (const [index, event] of events.entries()) {
      check(Number(event.seq) === index + 1 && event.record_id === recordId && sha256(String(event.payload)) === event.payload_hash
        && event.before_snapshot === previous, 'memory-evidence-gap');
      const after = this.#parseMemorySnapshot(String(event.after_snapshot));
      const payload = JSON.parse(String(event.payload));
      checkMemoryEventFacts(event, payload);
      check(payload.schema === 'memory-event@1' && payload.eventId === event.event_id && payload.recordId === recordId
        && payload.seq === event.seq && payload.kind === event.kind && payload.request === event.request_hash
        && JSON.stringify(payload.after) === event.after_snapshot
        && (payload.before === null ? null : JSON.stringify(payload.before)) === event.before_snapshot
        && payload.originHostId === event.origin_host_id && payload.originSeq === event.origin_seq && payload.batchId === event.batch_id
        && payload.batchOrdinal === event.batch_ordinal && payload.operationId === event.operation_id
        && (payload.ownerReceipt === null ? event.receipt_id === null && event.receipt_payload === null && event.receipt_hash === null
          : payload.ownerReceipt.receiptId === event.receipt_id && JSON.stringify(payload.ownerReceipt) === event.receipt_payload
            && sha256(String(event.receipt_payload)) === event.receipt_hash)
        && (payload.targetEventId ?? null) === event.target_event_id
        && after.recordId === recordId && after.headEventId === event.event_id && after.revisionId === event.revision_id,
      'memory-evidence-gap');
      this.#verifyRevision(after);
      check(after.claimKey === owner.claim_key
        && (index > 0 || after.source.binding.sessionId === owner.source_lineage), 'memory-evidence-gap');
      this.#checkVerification(after);
      if (event.kind === 'resolve-scope') {
        const relation = this.#db.prepare('SELECT job_id FROM capture_scope_resolutions WHERE resolution_event_id=?').get(event.event_id!);
        check(relation, 'scope-resolution-evidence-gap'); this.#scopeResolution(String(relation.job_id));
      }
      previous = String(event.after_snapshot);
      current = after;
    }
    check(current, 'memory-evidence-gap');
    return current;
  }
  #readMemoryUnsafe(recordId: string, projects: readonly string[] = localProjects(this.#binding)): MemoryRecord {
    const record = this.#readMemoryHead(recordId, projects);
    if (record.verification !== 'stale') {
      this.#validateRawSource(record.source, undefined, record.scope, projects);
      this.#checkVerification(record, true, projects);
    }
    return record;
  }
  #readMemoryHead(recordId: string, projects: readonly string[] = localProjects(this.#binding)): MemoryRecord {
    const record = this.#replayMemoryHead(recordId);
    this.#validateScope(record.scope, projects);
    return record;
  }
  #replayMemoryHead(recordId: string): MemoryRecord {
    const row = this.#db.prepare('SELECT * FROM memory_heads WHERE record_id=?').get(recordId);
    check(row, 'memory-evidence-gap');
    const record = this.#replayMemory(recordId);
    check(this.#snapshotBytes(record) === row.snapshot && record.hash === row.snapshot_hash
      && record.revisionId === row.revision_id && record.lifecycle === row.lifecycle
      && record.verification === row.verification && record.scope.kind === row.scope_kind && record.scope.id === row.scope_id
      && record.scope.resolved === Boolean(row.scope_resolved) && record.conflictSetId === row.conflict_set_id
      && record.verificationRunId === row.verification_run_id
      && record.headEventId === row.head_event_id, 'memory-evidence-gap');
    return record;
  }
  #assertMemoryExpected(recordId: string, expected: MemoryRecord): MemoryRecord {
    uuid(recordId);
    const current = this.#readMemoryUnsafe(recordId);
    check(expected?.recordId === recordId && expected.hash === sha256(this.#snapshotBytes(expected))
      && this.#snapshotBytes(expected) === this.#snapshotBytes(current) && expected.headEventId === current.headEventId, 'memory-stale');
    return current;
  }
  #nextRevision(recordId: string): number {
    return Number(this.#db.prepare('SELECT MAX(revision) AS version FROM memory_revisions WHERE record_id=?').get(recordId)!.version) + 1;
  }
  #readAppliesTo(revisionId: string): string[] {
    return this.#db.prepare('SELECT value FROM memory_applicability WHERE revision_id=? ORDER BY ordinal').all(revisionId)
      .map(row => String(row.value));
  }
  #insertRevision(record: MemoryRecord, context: SourceAck[] = []): void {
    this.#db.prepare('INSERT INTO memory_revisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(record.revisionId, record.recordId, record.revision, record.content, record.contentHash, record.type,
        record.validFrom, record.validUntil, record.source.binding.projectId,
        record.scope.kind, record.scope.id, record.scope.resolved ? 1 : 0, JSON.stringify(record.source),
        record.source.eventId, record.source.hash, record.source.contentHash, record.source.locator);
    for (const [ordinal, value] of record.appliesTo.entries()) {
      this.#db.prepare('INSERT INTO memory_applicability VALUES (?,?,?)').run(record.revisionId, ordinal, value);
    }
    // The first ref is the record source; later refs are the rest of its durable source range.
    this.#insertProvenance(record, record.source, 'source');
    for (const source of context) this.#insertProvenance(record, source, 'context');
  }
  #requestDigest(kind: string, expected: MemoryRecord | null, args: unknown): string {
    return sha256(JSON.stringify({ schema: 'memory-request@1', kind, expected, args }));
  }
  #replayed(request: string): MemoryOperation | null {
    const row = this.#db.prepare('SELECT * FROM memory_events WHERE request_hash=?').get(request);
    if (!row) return null;
    const record = this.#readMemoryUnsafe(String(row.record_id));
    check(record.headEventId === row.event_id, 'memory-stale');
    return { status: 'no_op', record, eventId: null };
  }
  // Freeze the full correction identity before dispatch, so an unknown outcome can be queried exactly.
  memoryCorrectionRequestHash(recordId: string, expected: MemoryRecord, input: SourceAck, content: string): string {
    return this.#requestDigest('correct', expected, { recordId, input, content });
  }
  // Reconcile a lost acknowledgement before deciding whether a mutation may be retried.
  lookupMemoryOperation(activity: Activity, recordId: string, requestHash: string): MemoryOperation | null {
    return this.withActivity(activity, () => {
      uuid(recordId);
      check(typeof requestHash === 'string' && /^[0-9a-f]{64}$/.test(requestHash), 'invalid-memory-request-hash');
      this.#readMemoryUnsafe(recordId);
      const row = this.#db.prepare('SELECT * FROM memory_events WHERE record_id=? AND request_hash=?').get(recordId, requestHash);
      if (!row) return null;
      const record = this.#parseMemorySnapshot(String(row.after_snapshot));
      this.#validateScope(record.scope);
      return { status: 'committed', record, eventId: String(row.event_id) };
    });
  }
  #appendMemoryEvent(before: MemoryRecord | null, after: MemoryRecord, kind: string, sourceEventId: string,
    metadata: Record<string, unknown>, request = this.#requestDigest(kind, before, { sourceEventId, metadata }),
    batch?: { batchId: string; ordinal: number }): void {
    const seq = Number(this.#db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM memory_events WHERE record_id=?').get(after.recordId)!.seq) + 1;
    const beforeSnapshot = before ? this.#snapshotBytes(before) : null;
    const afterSnapshot = this.#snapshotBytes(after);
    const batchId = batch?.batchId ?? (['activate','auto-revise'].includes(kind)
      || kind === 'rollback' && metadata.automatic === true && after.lifecycle === 'active' && after.verification === 'verified' ? randomUUID() : null);
    const batchOrdinal = batchId ? batch?.ordinal ?? 0 : null;
    const originSeq = Number(this.#db.prepare('SELECT COALESCE(MAX(origin_seq),0)+1 AS seq FROM memory_events WHERE origin_host_id=?').get(this.#binding.hostId)!.seq);
    const ownerReceipt: OwnerReceipt | null = ['correct','forget','restore','rollback'].includes(kind)
      ? { schema: 'owner-receipt@1', receiptId: randomUUID(), operationId: this.#committingOperation ?? after.headEventId,
        kind, subjectRef: randomUUID(), beforeRevision: before?.revision ?? null, afterRevision: after.revision, outcome: 'committed' } : null;
    const receiptPayload = ownerReceipt ? JSON.stringify(ownerReceipt) : null;
    const payload = JSON.stringify({ schema: 'memory-event@1', eventId: after.headEventId, recordId: after.recordId, seq, kind,
      originHostId: this.#binding.hostId, originSeq, batchId, batchOrdinal, operationId: this.#committingOperation, ownerReceipt,
      request, before: before ? JSON.parse(beforeSnapshot!) : null, after: JSON.parse(afterSnapshot), ...metadata });
    const facts = memoryEventFacts(kind, metadata);
    this.#db.prepare(`INSERT INTO memory_events
      (event_id,record_id,seq,kind,revision_id,before_snapshot,after_snapshot,request_hash,origin_host_id,origin_seq,batch_id,
       target_event_id,payload,payload_hash,source_event_id,created_at,batch_ordinal,operation_id,receipt_id,receipt_payload,receipt_hash,
       verification_run_id,comparison_origin_id,comparison_relation,same_claim_candidate_id,same_claim_candidate_head_id,
       replacement_peer_id,replacement_peer_head_id,comparison_job_id,comparison_peer_id,comparison_peer_revision_id,
       comparison_peer_head_id,comparison_peer_index,comparison_next_relation,comparison_event_id,duplicate_of,superseded_by,
       feedback_id,lane,automatic)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(after.headEventId, after.recordId, seq, kind, after.revisionId, beforeSnapshot, afterSnapshot, request,
        this.#binding.hostId, originSeq, batchId, typeof metadata.targetEventId === 'string' ? metadata.targetEventId : null,
        payload, sha256(payload), sourceEventId, new Date().toISOString(), batchOrdinal, this.#committingOperation,
        ownerReceipt?.receiptId ?? null, receiptPayload, receiptPayload ? sha256(receiptPayload) : null,
        facts.verification_run_id, facts.comparison_origin_id, facts.comparison_relation, facts.same_claim_candidate_id,
        facts.same_claim_candidate_head_id, facts.replacement_peer_id, facts.replacement_peer_head_id, facts.comparison_job_id,
        facts.comparison_peer_id, facts.comparison_peer_revision_id, facts.comparison_peer_head_id, facts.comparison_peer_index,
        facts.comparison_next_relation, facts.comparison_event_id, facts.duplicate_of, facts.superseded_by,
        facts.feedback_id, facts.lane, facts.automatic);
    if (kind === 'comparison' && facts.verification_run_id === null) {
      const state = metadata.comparison as MemoryComparisonState;
      for (const [ordinal, peer] of state.peers.entries()) {
        this.#db.prepare('INSERT INTO comparison_peers VALUES (?,?,?,?,?)')
          .run(after.headEventId, ordinal, peer.recordId, peer.revisionId, peer.headEventId);
      }
    }
    this.#saveHead(after);
    this.#saveOutbox('search', after.headEventId, after.scope, batchId, [JSON.parse(payload)]);
    if (batchId && !batch) this.#saveActivationBatch(batchId, after.scope);
  }

  #saveOutbox(kind: 'search' | 'host-info', eventId: string, scope: MemoryScope, batchId: string | null, events: unknown[]): void {
    const manifest = JSON.stringify({ schema: 'memory-outbox@1', kind, batchId, events });
    this.#db.prepare('INSERT INTO projection_jobs VALUES (?,?,?,?,?,?,?,?,?)')
      .run(randomUUID(), kind, eventId, this.#binding.ownerId, scope.kind, scope.id, batchId, manifest, sha256(manifest));
  }
  #saveHead(after: MemoryRecord): void {
    const afterSnapshot = this.#snapshotBytes(after);
    this.#db.prepare(`INSERT INTO memory_heads(record_id,revision_id,lifecycle,verification,scope_kind,scope_id,scope_resolved,head_event_id,snapshot,snapshot_hash,conflict_set_id,verification_run_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(record_id) DO UPDATE SET revision_id=excluded.revision_id,lifecycle=excluded.lifecycle,verification=excluded.verification,
      scope_kind=excluded.scope_kind,scope_id=excluded.scope_id,scope_resolved=excluded.scope_resolved,head_event_id=excluded.head_event_id,
      snapshot=excluded.snapshot,snapshot_hash=excluded.snapshot_hash,conflict_set_id=excluded.conflict_set_id,verification_run_id=excluded.verification_run_id`)
      .run(after.recordId, after.revisionId, after.lifecycle, after.verification, after.scope.kind, after.scope.id, after.scope.resolved ? 1 : 0,
        after.headEventId, afterSnapshot, sha256(afterSnapshot), after.conflictSetId, after.verificationRunId);
  }

  snapshotSources(activity: Activity): { binding: Binding; source: BoundFile }[] {
    return this.withActivity(activity, () => this.#db.prepare('SELECT * FROM sessions WHERE store_id=? ORDER BY session_id').all(this.#storeId)
      .map(row => ({ binding: { ownerId: String(row.owner_id), hostId: String(row.host_id), projectId: row.project_id === null ? null : String(row.project_id),
        sessionId: String(row.session_id), branchId: String(row.branch_id) },
      source: { path: String(row.source_path), identity: { dev: String(row.source_dev), ino: String(row.source_ino) } } })));
  }

  #checkStoreIntegrity(): 'healthy' | 'projection-failed' {
    // Maintenance verifies archived bytes, including isolated carriers, without returning their content.
    this.#auditingSources = true;
    try { return this.#inspectStoreIntegrity(); }
    finally { this.#auditingSources = false; }
  }

  #inspectStoreIntegrity(): 'healthy' | 'projection-failed' {
    const sqliteHealth = checkSqliteSnapshot(this.#db, 'canonical');
    recoveryReceipts(this.#db);
    auditFileEvidence(this.#db, () => this.#controlledSourceOwners());
    for (const row of this.#db.prepare('SELECT * FROM owner_policies ORDER BY version').all()) this.#policyArtifact(row);
    this.#checkedSnapshotRows();
    for (const row of this.#db.prepare('SELECT * FROM source_query_receipts').all()) this.#readSourceQueryReceipt(row);
    const checked = new Set<string>();
    const sources = (value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      if ((value as { schema?: string }).schema === 'cli-source-ack@1') {
        const key = JSON.stringify(value);
        if (!checked.has(key)) { this.#archiveRef(value as SourceAck); checked.add(key); }
      } else for (const child of Object.values(value)) sources(child);
    };
    for (const [table, column] of [
      ['source_appends','payload'], ['intent_events','snapshot'], ['request_events','payload'], ['request_assemblies','sources'],
      ['memory_events','payload'], ['memory_revisions','source_json'], ['verification_runs','evidence_json'],
      ['capture_scope_resolutions','payload'], ['capture_jobs','payload'], ['capture_job_sources','ref_json'], ['capture_work_sources','ref_json'],
      ['compartments','source_json'], ['source_units','payload'], ['evolution_proposals','payload'],
      ['feedback_events','payload'], ['activation_batches','payload'], ['host_presentations','payload'],
    ]) for (const row of this.#db.prepare(`SELECT ${column} AS value FROM ${table}`).all()) sources(JSON.parse(String(row.value)));
    for (const row of this.#db.prepare('SELECT unit_id FROM source_units').all()) this.#sourceUnit(String(row.unit_id));
    const projects = this.#registeredProjects();
    for (const row of this.#db.prepare('SELECT project_id FROM projects').all()) this.#projectMembership(String(row.project_id));
    for (const row of this.#db.prepare('SELECT * FROM projection_jobs').all()) this.#validateMemoryOutbox(row, projects);
    check(!this.#db.prepare(`SELECT 1 FROM activation_batches b WHERE NOT EXISTS
      (SELECT 1 FROM projection_jobs j WHERE j.kind='host-info' AND j.batch_id=b.batch_id) LIMIT 1`).get(), 'outbox-evidence-gap');
    for (const row of this.#db.prepare('SELECT proposal_id,payload FROM evolution_proposals').all()) {
      const binding = (JSON.parse(String(row.payload)).input as SourceAck).binding;
      this.sessionSource(binding);
      this.#proposalForProjects(String(row.proposal_id), projects, binding);
    }
    const captureJobs = new Map<string, { source: SourceAck; scope: MemoryScope; range: SourceAck[] }>();
    for (const row of this.#db.prepare('SELECT job_id,payload FROM capture_jobs').all()) {
      const binding = (JSON.parse(String(row.payload)).source as SourceAck).binding;
      this.sessionSource(binding);
      const { payload } = this.#readCaptureJobMetadata(String(row.job_id), binding);
      captureJobs.set(String(row.job_id), payload);
      if (this.#db.prepare('SELECT 1 FROM compartments WHERE job_id=?').get(row.job_id!)) this.#readCompartment(String(row.job_id), binding);
    }
    for (const row of this.#db.prepare('SELECT session_id,task_id FROM intent_tasks').all())
      this.#checkCaptureTask(row.task_id as string, String(row.session_id));
    for (const row of this.#db.prepare('SELECT job_id FROM capture_scope_resolutions').all()) this.#scopeResolution(String(row.job_id));
    for (const row of this.#db.prepare("SELECT payload FROM source_appends WHERE status='durable'").all()) this.#sourceCaptureTask(JSON.parse(String(row.payload)));
    const comparisonJobs = new Set(this.#db.prepare("SELECT DISTINCT comparison_job_id FROM memory_events WHERE kind='comparison'")
      .all().map(row => String(row.comparison_job_id)));
    for (const row of this.#db.prepare('SELECT * FROM capture_work').all()) {
      if (row.budget !== null || row.run_id !== null) this.#captureWorkBudget(row);
      const jobId = String(row.job_id);
      const job = captureJobs.get(jobId);
      check(job, 'capture-evidence-gap');
      const scope = this.#scopeResolution(jobId)?.scope ?? job.scope;
      const hasComparison = comparisonJobs.delete(jobId);
      const replay = row.stage === 'comparing' || row.comparison_event_id !== null || hasComparison ? this.#memoryComparisonReplay(jobId) : null;
      const peer = replay && (row.stage === 'comparing' ? replay.state.peers[replay.state.peerIndex] : replay.lastEvaluatedPeer);
      const allowedRaw = this.#stepRawSources(job.range, peer ? { peer, feedback: this.#unresolvedMemoryFeedback(peer) } : null);
      this.#captureWorkSources(jobId, scope, allowedRaw, projects, job.source.binding);
    }
    for (const jobId of comparisonJobs) this.#memoryComparisonReplay(jobId);
    this.#verifyAgentIndex();
    this.#verifyAssemblyMemories();
    for (const row of this.#db.prepare('SELECT stream_id FROM execution_streams').all()) {
      this.#readStream(String(row.stream_id));
      const events = this.#db.prepare('SELECT seq FROM execution_events WHERE stream_id=? ORDER BY seq').all(row.stream_id!);
      check(events.every((event, index) => event.seq === index + 1), 'stream-evidence-gap');
    }
    for (const row of this.#db.prepare('SELECT run_id,stream_id FROM request_runs WHERE redacted=0').all()) {
      const ledger = this.#readRequestLedger(this.#requestRun({ streamId: String(row.stream_id) }, String(row.run_id)));
      if (ledger.events.some(event => event.kind === 'agent/event@v1')) this.#readAgentLedger(ledger);
    }
    for (const row of this.#db.prepare('SELECT record_id FROM memory_records').all()) this.#replayMemoryHead(String(row.record_id));
    for (const row of this.#db.prepare('SELECT * FROM provenance_refs').all()) sources(this.#readProvenance(row));
    for (const row of this.#db.prepare('SELECT * FROM verification_runs').all()) {
      this.#verificationEvidence(row);
      const sourceUnits = this.#verificationSourceUnits(String(row.run_id));
      this.#checkVerificationEvent(row, sourceUnits, true);
    }
    for (const row of this.#db.prepare("SELECT after_snapshot FROM memory_events WHERE kind='comparison' AND record_id IS NOT NULL").all())
      this.#checkComparisonEvidence(this.#parseMemorySnapshot(String(row.after_snapshot)), projects, false);
    for (const row of this.#db.prepare('SELECT DISTINCT event_id FROM comparison_peers').all()) {
      const event = this.#db.prepare("SELECT 1 FROM memory_events WHERE event_id=? AND kind='comparison' AND verification_run_id IS NULL").get(row.event_id!);
      check(event, 'comparison-evidence-gap');
      this.#readComparisonPeers(String(row.event_id));
    }
    for (const row of this.#db.prepare('SELECT * FROM feedback_events').all()) this.#readFeedbackReceipt(row);
    for (const row of this.#db.prepare("SELECT * FROM memory_events WHERE receipt_id IS NOT NULL AND kind NOT IN ('purge-logical-commit','purge-cleanup-incomplete')").all()) this.#readOwnerReceipt(row);
    for (const row of this.#db.prepare("SELECT DISTINCT operation_id FROM memory_events WHERE kind='purge-cleanup-incomplete'").all())
      this.#purgeFailures(String(row.operation_id));
    for (const session of this.#db.prepare('SELECT * FROM session_scopes').all()) {
      const binding: Binding = { ownerId: String(session.owner_id), hostId: String(session.host_id), projectId: session.project_id === null ? null : String(session.project_id),
        sessionId: String(session.session_id), branchId: String(session.branch_id) };
      const confirmed = this.#db.prepare('SELECT * FROM session_project_bindings WHERE session_id=?').get(binding.sessionId);
      if (confirmed) {
        this.#bindingAuthority(binding.sessionId);
        check(this.#confirmationHash(String(confirmed.confirmation), confirmed.root_json === null ? null : String(confirmed.root_json)) === confirmed.confirmation_hash, 'session-project-evidence-gap');
        this.#checkConfirmation(JSON.parse(String(confirmed.confirmation)), String(confirmed.project_id),
          confirmed.root_json === null ? null : JSON.parse(String(confirmed.root_json)), binding);
      }
      for (const row of this.#db.prepare('SELECT token FROM host_presentations WHERE session_id=?').all(binding.sessionId))
        this.#readMemoryPresentation(String(row.token), binding);
      for (const row of this.#db.prepare(`SELECT o.*,p.token FROM pending_operations o
        JOIN host_presentations p ON p.presentation_id=o.presentation_id WHERE o.session_id=?`).all(binding.sessionId)) {
        const presentation = this.#readMemoryPresentation(String(row.token), binding);
        const result = this.#readMemoryOperation(row, presentation);
        if (this.#db.prepare('SELECT 1 FROM host_operation_delivery WHERE operation_id=?').get(presentation.operationId!)) {
          const delivery = this.#readCorrectionDelivery(presentation, binding);
          if (delivery.model) this.#readCorrectionModelSummary(presentation, result, delivery);
        }
      }
      for (const grant of this.#db.prepare('SELECT * FROM memory_discovery_grants WHERE session_id=?').all(binding.sessionId)) {
        const intent = this.#db.prepare('SELECT * FROM intent_events WHERE session_id=? AND intent_id=? ORDER BY version LIMIT 1')
          .get(binding.sessionId, grant.intent_id!);
        check(intent, 'discovery-not-authorized');
        this.#readDiscoveryGrant(grant, this.#readIntentSnapshot(intent, binding));
      }
      const latest = this.#replayIntent(binding);
      const head = this.#db.prepare('SELECT event_id FROM intent_heads WHERE session_id=? AND branch_id=?').get(binding.sessionId, binding.branchId);
      check((head?.event_id ?? null) === (latest?.eventId ?? null), 'intent-evidence-gap');
    }
    const schemaHealth = checkStoreConstraints(this.#db, DDL, 'canonical');
    return schemaHealth === 'healthy' ? sqliteHealth : schemaHealth;
  }

  auditStore(owner: Activity | string): void {
    const inspect = () => {
      check(!this.#db.prepare("SELECT 1 FROM source_appends WHERE status='pending' LIMIT 1").get(), 'archive-append-pending');
      try { return { health: this.#checkStoreIntegrity(), failure: null }; }
      catch (failure) { return { health: null, failure }; }
    };
    const result = typeof owner === 'string' ? this.#transaction(() => {
      const fence = this.#assertCoordinator(owner);
      check(fence.state === 'exclusive' || fence.state === 'cleaning' && this.#purgeContinuation()?.phase === 'sqlite-maintenance',
        'maintenance-not-exclusive');
      check(fence.health === 'healthy', 'store-integrity-failed');
      return inspect();
    }) : this.withActivity(owner, inspect);
    if (result.health === null) {
      this.#transaction(() => this.#db.prepare("UPDATE owner_fences SET health='failed' WHERE store_id=?").run(this.#storeId));
      throw result.failure;
    }
    check(result.health === 'healthy', 'projection-integrity-failed');
  }

  #checkedSnapshotRows() {
    const rows = this.#db.prepare('SELECT * FROM store_snapshots').all();
    for (const row of rows) this.#snapshotManifest(row);
    return rows;
  }

  #snapshotManifest(row: Record<string, unknown>) {
    check(sha256(String(row.manifest)) === row.digest, 'snapshot-manifest-mismatch');
    const saved = JSON.parse(String(row.manifest)) as StoreSnapshot | { id: string; state: 'staging'; files: SnapshotFile[];
      directory: { path: string; identity: BoundFile['identity'] | null } };
    check(saved.id === row.snapshot_id && saved.directory.path === row.directory
      && saved.directory.path === join(this.#resources.root.path, `backup-${String(row.snapshot_id)}`), 'snapshot-store-mismatch');
    const identity = row.dev === null ? null : { dev: String(row.dev), ino: String(row.ino) };
    check(JSON.stringify(saved.directory.identity) === JSON.stringify(identity), 'snapshot-store-mismatch');
    if (saved.state === 'ready') {
      check(saved.schema === 'store-snapshot@1' && saved.storeId === this.#storeId && saved.kind === row.kind
        && saved.createdAt === row.created_at && saved.day === row.day && saved.dataHash === row.data_hash
        && JSON.stringify(saved.root) === JSON.stringify(this.#resources.root), 'snapshot-store-mismatch');
    } else check(saved.state === 'staging' && row.data_hash === null && (row.state === 'staging' || row.state === 'deleted'), 'snapshot-store-mismatch');
    return saved;
  }

  listSnapshots(activity: Activity): StoreSnapshot[] {
    return this.withActivity(activity, () => this.#db.prepare("SELECT * FROM store_snapshots WHERE state='ready' ORDER BY created_at,snapshot_id").all()
      .map(row => {
        const snapshot = this.#snapshotManifest(row);
        check(snapshot.state === 'ready', 'snapshot-manifest-mismatch');
        verifySnapshot(snapshot);
        return snapshot;
      }));
  }

  #dailySnapshotTaken(day: string): boolean {
    return !!this.#db.prepare(`SELECT 1 FROM store_snapshots WHERE kind='daily' AND day=?
      AND data_hash IS NOT NULL`).get(day);
  }

  async createSnapshot(activity: Activity, host: { files: { file: BoundFile; role: 'owner-info' | 'receiver' }[]; validate: (sources: BoundSource[]) => void },
    kind: StoreSnapshot['kind'] = 'daily'): Promise<{ status: 'created' | 'unchanged' | 'daily-limit'; snapshot: StoreSnapshot | null }> {
    this.auditStore(activity);
    const createdAt = new Date().toISOString(), day = createdAt.slice(0, 10);
    const prepared = this.withActivity(activity, () => {
      if (kind === 'daily' && this.#dailySnapshotTaken(day)) {
        return { skipped: 'daily-limit' as const };
      }
      check(['daily','migration'].includes(kind), 'invalid-snapshot-kind');
      check(!this.#db.prepare("SELECT 1 FROM source_appends WHERE status='pending' LIMIT 1").get(), 'archive-append-pending');
      check(this.#checkStoreIntegrity() === 'healthy', 'projection-integrity-failed');
      const sources = this.#controlledSourceOwners();
      host.validate(sources);
      check(host.files.length === 2 && new Set(host.files.map(item => item.role)).size === 2
        && host.files.every(item => item.file.path === join(this.#resources.root.path,
          item.role === 'receiver' ? 'counting-receiver.jsonl' : 'owner-info.jsonl')), 'snapshot-host-carriers-required');
      const inventory: { file: BoundFile; role: SnapshotFile['role'] }[] = [
        ...sources.map(item => ({ file: item.source, role: 'source' as const })), ...host.files,
      ];
      for (const file of this.#controlledFiles().filter(file => file.started && file.state !== 'no_effect')) {
        check(file.state === 'recorded' && file.identity, 'file-cleanup-evidence-gap');
        sameFile(file.root.path, file.root.identity); sameFile(file.parent.path, file.parent.identity);
        if (!inventory.some(item => item.file.path === file.path)) inventory.push({ file: { path: file.path, identity: file.identity }, role: 'project-output' });
      }
      const contents = inventory.map(item => snapshotBytes(item.file));
      const files = inventory.map((item, index): SnapshotFile => ({ source: item.file, role: item.role, name: `carrier-${index}`,
        hash: sha256(contents[index]!), bytes: contents[index]!.length }));
      const reader = new DatabaseSync(this.#resources.store.path, { readOnly: true });
      try {
        reader.exec('BEGIN');
        const dataHash = snapshotDataHash(reader, files);
        const last = this.#db.prepare("SELECT data_hash FROM store_snapshots WHERE kind='daily' AND state='ready' ORDER BY created_at DESC LIMIT 1").get();
        if (kind === 'daily' && last?.data_hash === dataHash) {
          reader.close(); return { skipped: 'unchanged' as const };
        }
        const id = randomUUID(), path = join(this.#resources.root.path, `backup-${id}`);
        const draft = JSON.stringify({ id, directory: { path, identity: null }, files, state: 'staging' });
        this.#db.prepare("INSERT INTO store_snapshots VALUES (?,?,?,?,?,NULL,NULL,'staging',?,?,?,NULL,NULL,NULL)")
          .run(id, kind, day, createdAt, path, draft, sha256(draft), activity.id);
        return { reader, id, files, contents, dataHash };
      } catch (error) { reader.close(); throw error; }
    });
    if (prepared.skipped) return { status: prepared.skipped, snapshot: null };
    let directory: BoundFile;
    try {
      directory = this.withActivity(activity, () => this.#bindSnapshotDirectory(
        this.#db.prepare('SELECT * FROM store_snapshots WHERE snapshot_id=?').get(prepared.id)!));
      this.withActivity(activity, () => {
        sameFile(directory.path, directory.identity);
        for (const [index, file] of prepared.files.entries()) writeSnapshotFile(join(directory.path, file.name), prepared.contents[index]!);
        syncSnapshotDirectory(directory.path);
      });
      await backup(prepared.reader, join(directory.path, 'store.sqlite'));
    } finally { prepared.reader.close(); }
    const result = this.withActivity(activity, () => {
      if (kind === 'daily' && this.#dailySnapshotTaken(day)) {
        const cleanup = this.#snapshotCleanupManifest(prepared.id);
        this.#recordSnapshotCleanup(cleanup);
        return { status: 'daily-limit' as const, snapshot: null, cleanup };
      }
      sameFile(directory.path, directory.identity);
      const path = join(directory.path, 'store.sqlite');
      const snapshotDb = new DatabaseSync(path);
      try {
        checkSqliteSnapshot(snapshotDb);
        this.#checkSnapshotSchema(snapshotDb);
        snapshotDb.exec('PRAGMA journal_mode=DELETE');
      } finally { snapshotDb.close(); }
      syncSnapshotFile(path);
      const bytes = readFileSync(path);
      const snapshot: StoreSnapshot = { schema: 'store-snapshot@1', id: prepared.id, kind, createdAt, day, storeId: this.#storeId,
        root: structuredClone(this.#resources.root), directory, files: prepared.files, dataHash: prepared.dataHash,
        database: { hash: sha256(bytes), bytes: bytes.length }, state: 'ready' };
      writeSnapshotFile(join(directory.path, 'manifest.json'), JSON.stringify(snapshot) + '\n');
      syncSnapshotDirectory(directory.path); syncSnapshotDirectory(this.#resources.root.path);
      verifySnapshot(snapshot);
      const manifest = JSON.stringify(snapshot);
      this.#db.prepare("UPDATE store_snapshots SET state='ready',manifest=?,digest=?,data_hash=? WHERE snapshot_id=? AND state='staging'")
        .run(manifest, sha256(manifest), snapshot.dataHash, snapshot.id);
      if (kind === 'daily') this.#db.prepare(`UPDATE store_snapshots SET state='retired' WHERE kind='daily' AND state='ready'
        AND snapshot_id NOT IN (SELECT snapshot_id FROM store_snapshots WHERE kind='daily' AND state='ready' ORDER BY created_at DESC,snapshot_id DESC LIMIT 2)`).run();
      return { status: 'created' as const, snapshot, cleanup: null };
    });
    this.withActivity(activity, () => {
      if (result.cleanup) this.#completeSnapshotCleanup(result.cleanup);
      for (const row of this.#db.prepare("SELECT * FROM store_snapshots WHERE state='retired'").all()) {
        const snapshot = this.#snapshotManifest(row);
        check(snapshot.state === 'ready', 'snapshot-manifest-mismatch');
        deleteSnapshot(snapshot);
        this.#db.prepare("UPDATE store_snapshots SET state='deleted' WHERE snapshot_id=? AND state='retired'").run(row.snapshot_id!);
      }
    });
    return { status: result.status, snapshot: result.snapshot };
  }

  #bindSnapshotDirectory(row: Record<string, unknown>): BoundFile {
    const path = String(row.directory);
    const saved = this.#snapshotManifest(row);
    if (row.dev !== null) {
      const directory = { path, identity: { dev: String(row.dev), ino: String(row.ino) } };
      check(JSON.stringify(saved.directory) === JSON.stringify(directory), 'snapshot-store-mismatch');
      sameFile(path, directory.identity); return directory;
    }
    check(row.state === 'staging' && row.ino === null && saved.directory.identity === null, 'snapshot-store-mismatch');
    if (!existsSync(path)) mkdirSync(path, { mode: 0o700 });
    check(lstatSync(path).isDirectory(), 'snapshot-inventory-mismatch');
    const directory = { path, identity: fileIdentity(path) };
    this.#snapshotFiles(row);
    syncSnapshotDirectory(this.#resources.root.path);
    const manifest = JSON.stringify({ ...saved, directory });
    this.#db.prepare('UPDATE store_snapshots SET dev=?,ino=?,manifest=?,digest=? WHERE snapshot_id=?')
      .run(directory.identity.dev, directory.identity.ino, manifest, sha256(manifest), String(row.snapshot_id));
    return directory;
  }

  #snapshotFiles(row: Record<string, unknown>): SnapshotCleanupManifest['files'] {
    const saved = this.#snapshotManifest(row);
    const path = String(row.directory);
    const unbound = row.state === 'staging' && row.dev === null && row.ino === null && saved.directory.identity === null;
    const directory = { path, identity: unbound ? fileIdentity(path) : { dev: String(row.dev), ino: String(row.ino) } };
    check(unbound || JSON.stringify(saved.directory) === JSON.stringify(directory), 'snapshot-store-mismatch');
    return inspectSnapshotFiles(directory, ['manifest.json','store.sqlite','store.sqlite-wal','store.sqlite-shm','store.sqlite-journal', ...saved.files.map(file => file.name)]);
  }

  #snapshotCleanupManifest(snapshotId: string): SnapshotCleanupManifest {
    const row = this.#db.prepare("SELECT * FROM store_snapshots WHERE snapshot_id=? AND state!='deleted'").get(snapshotId);
    check(row, 'snapshot-not-found');
    if (row.cleanup) {
      check(sha256(String(row.cleanup)) === row.cleanup_digest, 'snapshot-cleanup-evidence-gap');
      return JSON.parse(String(row.cleanup)) as SnapshotCleanupManifest;
    }
    const directory = this.#bindSnapshotDirectory(row);
    const bound = this.#db.prepare('SELECT * FROM store_snapshots WHERE snapshot_id=?').get(snapshotId)!;
    const value = { schema: 'snapshot-cleanup@1' as const, snapshotId, directory, files: this.#snapshotFiles(bound) };
    return { ...value, digest: sha256(JSON.stringify(value)) };
  }

  #recordSnapshotCleanup(manifest: SnapshotCleanupManifest): void {
    const payload = JSON.stringify(manifest);
    this.#db.prepare("UPDATE store_snapshots SET state=CASE WHEN state='staging' THEN state ELSE 'retired' END,cleanup=?,cleanup_digest=? WHERE snapshot_id=?")
      .run(payload, sha256(payload), manifest.snapshotId);
  }

  #completeSnapshotCleanup(manifest: SnapshotCleanupManifest): void {
    removeSnapshotFiles(manifest); syncSnapshotDirectory(this.#resources.root.path);
    this.#db.prepare("UPDATE store_snapshots SET state='deleted',cleanup=NULL,cleanup_digest=NULL WHERE snapshot_id=?").run(manifest.snapshotId);
  }

  snapshotCleanupManifest(coordinator: string, snapshotId: string): SnapshotCleanupManifest {
    return this.#transaction(() => {
      check(this.#assertCoordinator(coordinator).state === 'exclusive', 'maintenance-not-exclusive');
      return this.#snapshotCleanupManifest(snapshotId);
    });
  }

  discardSnapshot(coordinator: string, manifest: SnapshotCleanupManifest): void {
    check(!manifest.recoveryId, 'snapshot-cleanup-kind-mismatch');
    const settled = this.#transaction(() => {
      check(this.#assertCoordinator(coordinator).state === 'exclusive', 'maintenance-not-exclusive');
      check(!this.#db.prepare("SELECT 1 FROM store_restores WHERE state IN ('preparing','prepared')").get(), 'snapshot-recovery-in-progress');
      const row = this.#db.prepare('SELECT * FROM store_snapshots WHERE snapshot_id=?').get(manifest.snapshotId);
      check(row, 'snapshot-not-found');
      if (row.state === 'deleted') return true;
      const current = this.snapshotCleanupManifest(coordinator, manifest.snapshotId);
      check(JSON.stringify(manifest) === JSON.stringify(current), 'snapshot-cleanup-stale');
      if (!row.cleanup) sameFile(manifest.directory.path, manifest.directory.identity);
      this.#recordSnapshotCleanup(manifest);
      return false;
    });
    if (settled) return;
    this.#transaction(() => {
      check(this.#assertCoordinator(coordinator).state === 'exclusive', 'maintenance-not-exclusive');
      this.#completeSnapshotCleanup(manifest);
    });
  }

  recoveryCleanupManifest(coordinator: string, operationId: string): SnapshotCleanupManifest {
    return this.#transaction(() => {
      check(this.#assertCoordinator(coordinator).state === 'exclusive', 'maintenance-not-exclusive');
      const row = this.#db.prepare("SELECT * FROM store_restores WHERE operation_id=? AND state IN ('preparing','complete') AND original_deleted=0").get(operationId);
      check(row, 'recovery-original-unavailable');
      if (row.cleanup) {
        check(sha256(String(row.cleanup)) === row.cleanup_digest, 'snapshot-cleanup-evidence-gap');
        return JSON.parse(String(row.cleanup)) as SnapshotCleanupManifest;
      }
      const plan = row.state === 'preparing' ? this.#bindRecoveryPreparation(coordinator, row) : this.#readRecoveryPlan(row);
      check(plan.original.identity, 'snapshot-recovery-evidence-gap');
      const directory = { path: plan.original.path, identity: plan.original.identity };
      const files = inspectSnapshotFiles(directory, recoveryFileNames(plan));
      const value = { schema: 'snapshot-cleanup@1' as const, snapshotId: plan.snapshot.id, recoveryId: operationId, directory, files };
      return { ...value, digest: sha256(JSON.stringify(value)) };
    });
  }

  discardRecoveryOriginal(coordinator: string, manifest: SnapshotCleanupManifest): void {
    check(manifest.recoveryId, 'snapshot-cleanup-kind-mismatch');
    const settled = this.#transaction(() => {
      check(this.#assertCoordinator(coordinator).state === 'exclusive', 'maintenance-not-exclusive');
      check(!this.#db.prepare("SELECT 1 FROM store_restores WHERE state='prepared' OR (state='preparing' AND operation_id!=?)")
        .get(manifest.recoveryId!), 'snapshot-recovery-in-progress');
      const row = this.#db.prepare("SELECT * FROM store_restores WHERE operation_id=? AND state IN ('preparing','complete','cancelled')").get(manifest.recoveryId!);
      check(row, 'recovery-original-unavailable');
      if (row.original_deleted === 1) return true;
      check(JSON.stringify(this.recoveryCleanupManifest(coordinator, manifest.recoveryId!)) === JSON.stringify(manifest), 'snapshot-cleanup-stale');
      if (!row.cleanup) sameFile(manifest.directory.path, manifest.directory.identity);
      const payload = JSON.stringify(manifest);
      this.#db.prepare('UPDATE store_restores SET cleanup=?,cleanup_digest=? WHERE operation_id=?')
        .run(payload, sha256(payload), manifest.recoveryId!);
      return false;
    });
    if (!settled) this.#finishApprovedRecoveryCleanup(coordinator, manifest);
  }

  #finishApprovedRecoveryCleanup(coordinator: string, manifest: SnapshotCleanupManifest): void {
    this.#transaction(() => {
      check(this.#assertCoordinator(coordinator).state === 'exclusive', 'maintenance-not-exclusive');
      const row = this.#db.prepare("SELECT cleanup,cleanup_digest FROM store_restores WHERE operation_id=? AND snapshot_id=? AND state IN ('complete','preparing') AND original_deleted=0")
        .get(manifest.recoveryId!, manifest.snapshotId);
      const payload = JSON.stringify(manifest);
      check(row && row.cleanup === payload && row.cleanup_digest === sha256(payload)
        && manifest.directory.path === join(this.#resources.root.path, 'recovery-' + manifest.recoveryId), 'snapshot-cleanup-evidence-gap');
      removeSnapshotFiles(manifest); syncSnapshotDirectory(this.#resources.root.path);
      this.#db.prepare(`UPDATE store_restores SET original_deleted=1,cleanup=NULL,cleanup_digest=NULL,
        state=CASE WHEN state='preparing' THEN 'cancelled' ELSE state END WHERE operation_id=?`).run(manifest.recoveryId!);
    });
  }

  #readRecoveryPlan(row: Record<string, unknown>): SnapshotRecoveryPlan {
    const plan = readRecoveryPlanMetadata(row);
    if (row.original_deleted !== 1 && !row.cleanup) {
      sameFile(plan.original.path, plan.original.identity);
      sameFile(plan.stage.path, plan.stage.identity);
    }
    return plan;
  }

  #readRecoveryPreparation(row: Record<string, unknown>): SnapshotRecoveryPreparation {
    check(sha256(String(row.payload)) === row.digest, 'snapshot-recovery-evidence-gap');
    const preparation = JSON.parse(String(row.payload)) as SnapshotRecoveryPreparation;
    check(preparation.operationId === row.operation_id && preparation.snapshot.id === row.snapshot_id
      && preparation.original.path === join(this.#resources.root.path, `recovery-${preparation.operationId}`), 'snapshot-recovery-evidence-gap');
    if (preparation.original.identity && !row.cleanup) sameFile(preparation.original.path, preparation.original.identity);
    return preparation;
  }

  #bindRecoveryPreparation(coordinator: string, row: Record<string, unknown>): SnapshotRecoveryPreparation {
    return this.#transaction(() => {
      check(this.#assertCoordinator(coordinator).state === 'exclusive', 'maintenance-not-exclusive');
      const preparation = this.#readRecoveryPreparation(row);
      if (!preparation.original.identity) {
        if (!existsSync(preparation.original.path)) mkdirSync(preparation.original.path, { mode: 0o700 });
        const stat = lstatSync(preparation.original.path);
        check(stat.isDirectory() && !stat.isSymbolicLink(), 'snapshot-inventory-mismatch');
        preparation.original.identity = fileIdentity(preparation.original.path);
        inspectSnapshotFiles({ path: preparation.original.path, identity: preparation.original.identity }, recoveryFileNames(preparation));
        syncSnapshotDirectory(this.#resources.root.path);
        const payload = JSON.stringify(preparation);
        this.#db.prepare('UPDATE store_restores SET payload=?,digest=? WHERE operation_id=?')
          .run(payload, sha256(payload), preparation.operationId);
      }
      return preparation;
    });
  }

  #checkSnapshotSchema(db: DatabaseSync): void {
    checkStoreSchema(db, probeSchemaDigest, this.#storeId, this.#appId, userInfo().username);
    checkStoreConstraints(db, DDL);
  }

  #selectedRecoverySnapshot(snapshotId: string): StoreSnapshot {
    check(!this.#db.prepare('SELECT 1 FROM store_snapshots WHERE cleanup IS NOT NULL LIMIT 1').get(), 'snapshot-cleanup-in-progress');
    const saved = this.#db.prepare("SELECT * FROM store_snapshots WHERE snapshot_id=? AND state='ready'").get(snapshotId);
    check(saved && sha256(String(saved.manifest)) === saved.digest, 'snapshot-not-recoverable');
    const snapshot = this.#snapshotManifest(saved);
    check(snapshot.state === 'ready', 'snapshot-not-recoverable');
    verifySnapshot(snapshot);
    const source = new DatabaseSync(join(snapshot.directory.path, 'store.sqlite'), { readOnly: true });
    try { this.#checkSnapshotSchema(source); }
    finally { source.close(); }
    return snapshot;
  }

  beginSnapshotRecovery(coordinator: string, snapshotId: string): Fence {
    uuid(snapshotId);
    return this.#transaction(() => {
      const pending = this.#db.prepare("SELECT * FROM store_restores WHERE state IN ('preparing','prepared')").get();
      if (pending) {
        check(pending.snapshot_id === snapshotId, 'snapshot-recovery-in-progress');
        check(!pending.cleanup, 'snapshot-cleanup-in-progress');
      } else this.#selectedRecoverySnapshot(snapshotId);
      return this.beginMaintenance(coordinator);
    });
  }

  #replacedSessions(snapshot: StoreSnapshot, sources: BoundSource[]) {
    return new Set(sources.filter(owner => snapshot.files.some(file => file.role === 'source'
      && file.source.path === owner.source.path && file.source.identity.dev === owner.source.identity.dev
      && file.source.identity.ino === owner.source.identity.ino)).map(owner => owner.binding.sessionId));
  }

  #prepareRecovery(coordinator: string, snapshotId: string): SnapshotRecoveryPlan {
    const row = this.#transaction(() => {
      check(this.#assertCoordinator(coordinator).state === 'exclusive', 'maintenance-not-exclusive');
      const pending = this.#db.prepare("SELECT * FROM store_restores WHERE state IN ('preparing','prepared')").get();
      if (pending) {
        check(pending.snapshot_id === snapshotId, 'snapshot-recovery-in-progress');
        check(!pending.cleanup, 'snapshot-cleanup-in-progress');
        return pending;
      }
      check(!this.#db.prepare('SELECT 1 FROM store_restores WHERE cleanup IS NOT NULL LIMIT 1').get(), 'snapshot-cleanup-in-progress');
      const snapshot = this.#selectedRecoverySnapshot(snapshotId);
      const files: SnapshotRecoveryPreparation['files'] = [
        { source: this.#resources.store, name: 'store.sqlite', role: 'source' },
        ...snapshot.files.map(({ source, name, role }) => ({ source, name, role })),
      ];
      const sources = this.#controlledSourceOwners();
      for (const { source } of sources) {
        if (!files.some(file => file.source.path === source.path)) files.push({ source, name: `later-source-${files.length}`, role: 'source' });
      }
      const controlledFiles = this.#controlledFiles().filter(file => file.started && file.state !== 'no_effect');
      for (const file of controlledFiles) {
        check(file.state === 'recorded' && file.identity, 'file-cleanup-evidence-gap');
        sameFile(file.root.path, file.root.identity); sameFile(file.parent.path, file.parent.identity);
        if (!files.some(item => item.source.path === file.path)) files.push({ source: { path: file.path, identity: file.identity },
          name: `later-output-${files.length}`, role: 'project-output' });
      }
      for (const file of files) sameFile(file.source.path, file.source.identity);
      const operationId = randomUUID();
      const preparation: SnapshotRecoveryPreparation = { operationId, snapshot, files, sources, controlledFiles,
        original: { path: join(this.#resources.root.path, `recovery-${operationId}`), identity: null },
        receipt: { schema: 'store/recovered-from-snapshot@v1', operationId, outcome: 'recovered_with_gap', createdAt: new Date().toISOString() } };
      const payload = JSON.stringify(preparation);
      this.#db.prepare("INSERT INTO store_restores(operation_id,snapshot_id,state,payload,digest) VALUES (?,?,'preparing',?,?)")
        .run(operationId, snapshotId, payload, sha256(payload));
      return this.#db.prepare('SELECT * FROM store_restores WHERE operation_id=?').get(operationId)!;
    });
    if (row.state === 'prepared') return this.#readRecoveryPlan(row);
    const preparation = this.#bindRecoveryPreparation(coordinator, row);
    return this.#transaction(() => {
      check(this.#assertCoordinator(coordinator).state === 'exclusive', 'maintenance-not-exclusive');
      check(preparation.original.identity, 'snapshot-recovery-evidence-gap');
      const original = { path: preparation.original.path, identity: preparation.original.identity };
      verifySnapshot(preparation.snapshot);
      inspectSnapshotFiles(original, recoveryFileNames(preparation));
      const write = (name: string, bytes: Uint8Array | string) => {
        const path = join(original.path, name);
        if (existsSync(path)) restoreFile({ path, identity: fileIdentity(path) }, typeof bytes === 'string' ? Buffer.from(bytes) : bytes);
        else writeSnapshotFile(path, bytes);
      };
      const originals: SnapshotFile[] = [];
      const save = (file: SnapshotRecoveryPreparation['files'][number]) => {
        const bytes = snapshotBytes(file.source); write(file.name, bytes);
        originals.push({ ...file, hash: sha256(bytes), bytes: bytes.length });
      };
      for (const file of preparation.files) save(file);
      if (this.#db.prepare('SELECT 1 FROM file_version_reads LIMIT 1').get()) {
        // Delivery witnesses retained from the live generation must survive the final audit.
        // Check their preserved bytes before the owner loses the option to discard preparation.
        const replaced = this.#replacedSessions(preparation.snapshot, preparation.sources);
        auditFileEvidence(this.#db, () => preparation.sources.filter(owner => !replaced.has(owner.binding.sessionId)).map(owner => {
          const saved = originals.find(file => file.role === 'source' && file.source.path === owner.source.path
            && file.source.identity.dev === owner.source.identity.dev && file.source.identity.ino === owner.source.identity.ino);
          check(saved, 'snapshot-recovery-evidence-gap');
          const path = join(original.path, saved.name);
          return { binding: owner.binding, source: { path, identity: fileIdentity(path) } };
        }), replaced);
      }
      const wal = this.#resources.store.path + '-wal';
      // The live store uses WAL and this writer holds BEGIN IMMEDIATE. Preserve even an empty WAL.
      save({ source: { path: wal, identity: fileIdentity(wal) }, name: 'store.sqlite-wal', role: 'source' });
      write('restore.sqlite', '');
      const stagePath = join(original.path, 'restore.sqlite');
      const selected = new DatabaseSync(join(preparation.snapshot.directory.path, 'store.sqlite'), { readOnly: true });
      let owners: SnapshotRecoveryPlan['owners'];
      try { owners = frozenRecoveryOwners(this.#db, selected, preparation.sources); }
      finally { selected.close(); }
      const plan: SnapshotRecoveryPlan = { operationId: preparation.operationId, snapshot: preparation.snapshot, original, originals, owners, sources: preparation.sources,
        controlledFiles: preparation.controlledFiles, receipt: preparation.receipt, stage: { path: stagePath, identity: fileIdentity(stagePath) } };
      syncSnapshotDirectory(original.path);
      const payload = JSON.stringify(plan);
      this.#db.prepare("UPDATE store_restores SET state='prepared',payload=?,digest=? WHERE operation_id=? AND state='preparing'")
        .run(payload, sha256(payload), plan.operationId);
      return plan;
    });
  }

  #recoveryPublications(files: ControlledFile[], snapshot: DatabaseSync, current: DatabaseSync): ControlledFile[] {
    const boundary = snapshot.prepare('SELECT event_id FROM request_events ORDER BY rowid DESC LIMIT 1').get();
    return files.map(file => {
      const proof = file.publicationReceipt;
      if (!boundary || !proof) return file;
      const ordered = current.prepare(`SELECT 1 FROM request_events b, request_events p WHERE b.event_id=? AND
        ((p.event_id=? AND b.rowid<p.rowid) OR (p.event_id=? AND b.rowid<=p.rowid))`).get(
        boundary.event_id!, proof.preparedEventId, proof.afterEventId ?? null);
      return ordered ? { ...file, publicationReceipt: { ...proof, afterEventId: String(boundary.event_id) } } : file;
    });
  }

  // Reconstruct from the two frozen generations, including after the live database
  // has already been replaced. Open SQLite only on the private copy of the original.
  #frozenRecoveryReads(plan: SnapshotRecoveryPlan, inventory: SnapshotCleanupManifest['files'], selectedImage: Buffer) {
    const originalBytes = (file: SnapshotFile) => {
      const entry = inventory.find(item => item.name === file.name);
      check(entry && entry.bytes === file.bytes && entry.hash === file.hash, 'snapshot-content-mismatch');
      const bytes = snapshotBytes(entry.file);
      check(sha256(bytes) === file.hash, 'snapshot-content-mismatch');
      return bytes;
    };
    const store = plan.originals.find(file => file.name === 'store.sqlite');
    check(store && plan.original.path === join(this.#resources.root.path, 'recovery-' + plan.operationId)
      && plan.stage.path === join(plan.original.path, 'restore.sqlite')
      && new Set(plan.originals.map(file => file.name)).size === plan.originals.length, 'snapshot-recovery-evidence-gap');
    const resetSidecars = () => {
      for (const ext of ['-wal', '-shm', '-journal']) {
        const path = plan.stage.path + ext;
        if (existsSync(path)) { fileIdentity(path); unlinkSync(path); }
      }
    };
    resetSidecars();
    restoreFile(plan.stage, originalBytes(store));
    const wal = plan.originals.find(file => file.name === 'store.sqlite-wal');
    check(wal && wal.role === 'source' && wal.source.path === this.#resources.store.path + '-wal', 'snapshot-recovery-evidence-gap');
    writeSnapshotFile(plan.stage.path + '-wal', originalBytes(wal));
    const current = new DatabaseSync(plan.stage.path, { readOnly: true });
    try {
      checkStoreSchema(current, probeSchemaDigest, this.#storeId, this.#appId, userInfo().username);
      recoveryReceipts(current);
      const row = current.prepare("SELECT * FROM store_restores WHERE operation_id=? AND state='preparing'").get(plan.operationId);
      check(row, 'snapshot-recovery-evidence-gap');
      const prepared = this.#readRecoveryPreparation(row);
      check(JSON.stringify(prepared.original) === JSON.stringify(plan.original) && JSON.stringify(prepared.snapshot) === JSON.stringify(plan.snapshot)
        && JSON.stringify(prepared.receipt) === JSON.stringify(plan.receipt), 'snapshot-recovery-evidence-gap');
      const originals = new Map(plan.originals.map(file => [file.name, file]));
      check(originals.size === prepared.files.length + 1 && prepared.files.every(file => {
        const saved = originals.get(file.name);
        return saved && saved.role === file.role && saved.source.path === file.source.path
          && saved.source.identity.dev === file.source.identity.dev && saved.source.identity.ino === file.source.identity.ino;
      }), 'snapshot-recovery-evidence-gap');
      const snapshot = new DatabaseSync(':memory:');
      try {
        // Node 24.18's SQLite API can read the exact rollback-journal image produced by backup.
        check('deserialize' in snapshot && typeof snapshot.deserialize === 'function', 'snapshot-deserialization-unavailable');
        snapshot.deserialize(selectedImage);
        this.#checkSnapshotSchema(snapshot);
        recoveryReceipts(snapshot);
        const reads: RecoverySourceReads = {};
        plan.sources = this.#controlledSourceOwners(current);
        for (const owner of recoverySourceOwners(snapshot, plan.sources)) {
          const matches = (file: SnapshotFile) => file.role === 'source' && file.source.path === owner.source.path
            && file.source.identity.dev === owner.source.identity.dev && file.source.identity.ino === owner.source.identity.ino;
          const selected = plan.snapshot.files.find(matches), original = plan.originals.find(matches);
          check(selected || original, 'snapshot-recovery-evidence-gap');
          const bytes = selected ? verifiedSnapshotBytes(join(plan.snapshot.directory.path, selected.name), selected) : originalBytes(original!);
          reads[owner.binding.sessionId] = freezeSourceReads(plan.operationId, selected ? snapshot : current, current, owner, bytes);
        }
        plan.owners = frozenRecoveryOwners(current, snapshot, plan.sources);
        const files = this.#controlledFiles(current).filter(file => file.started && file.state !== 'no_effect');
        for (const file of files) check(file.state === 'recorded' && file.identity && plan.originals.some(original =>
          original.role === 'project-output' && original.source.path === file.path
          && original.source.identity.dev === file.identity!.dev && original.source.identity.ino === file.identity!.ino), 'file-cleanup-evidence-gap');
        plan.controlledFiles = this.#recoveryPublications(files, snapshot, current);
        if (plan.readSetDigest !== undefined) {
          limitRecoveryReadCoverage(reads, storedReads(this.#db, plan.operationId));
          check(plan.readSetDigest === recoveryReadDigest(reads), 'snapshot-recovery-evidence-gap');
        }
        return reads;
      } finally { snapshot.close(); }
    } finally { current.close(); resetSidecars(); }
  }

  async restoreSnapshot(coordinator: string, snapshotId: string): Promise<{ receipt: SnapshotRecoveryReceipt; original: BoundFile }> {
    uuid(snapshotId);
    const plan = this.#prepareRecovery(coordinator, snapshotId);
    this.#transaction(() => {
      check(this.#assertCoordinator(coordinator).state === 'exclusive', 'maintenance-not-exclusive');
      const manifest = this.#db.prepare("SELECT manifest,digest FROM store_snapshots WHERE snapshot_id=? AND state='ready'").get(snapshotId);
      check(manifest && JSON.stringify(plan.snapshot) === manifest.manifest && sha256(manifest.manifest) === manifest.digest, 'snapshot-manifest-mismatch');
      verifySnapshot(plan.snapshot);
      const inventory = inspectSnapshotFiles(plan.original, recoveryFileNames(plan));
      const byName = new Map(inventory.map(entry => [entry.name, entry]));
      for (const original of plan.originals) {
        const entry = byName.get(original.name);
        check(entry && entry.bytes === original.bytes && entry.hash === original.hash, 'snapshot-content-mismatch');
      }
      const selectedImage = verifiedSnapshotBytes(join(plan.snapshot.directory.path, 'store.sqlite'), plan.snapshot.database);
      const reads = this.#frozenRecoveryReads(plan, inventory, selectedImage);
      restoreFile(plan.stage, selectedImage);
      const stage = new DatabaseSync(plan.stage.path);
      try {
        stage.function('euler_store_writer', () => 1);
        stage.function('euler_purge_writer', () => 0);
        stage.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON;');
        this.#checkSnapshotSchema(stage);
        const copy = (table: string, row: Record<string, unknown>) => {
          const columns = Object.keys(row);
          stage.prepare(`INSERT OR IGNORE INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
            .run(...Object.values(row) as (string | number | null)[]);
        };
        // Restoring task data must not roll back the owner's dispatch policy.
        for (const row of this.#db.prepare('SELECT * FROM owner_policies ORDER BY version').all()) {
          const policy = this.#policyArtifact(row);
          const previous = stage.prepare('SELECT * FROM owner_policies WHERE version=?').get(policy.version);
          if (previous) check(this.#policyArtifact(previous).contentHash === policy.contentHash, 'policy-restore-conflict');
          else copy('owner_policies', row);
        }
        // Keep surviving archive identities, not post-snapshot tasks, project roots, confirmations or grants.
        for (const item of plan.sources) if (!stage.prepare('SELECT 1 FROM sessions WHERE session_id=?').get(item.binding.sessionId)) {
          this.#registerSourceOwner(stage, item.binding, item.source);
        }
        // Files written after the snapshot remain managed even when their request runs do not survive restore.
        for (const row of this.#db.prepare('SELECT * FROM file_versions').all()) {
          const prior = stage.prepare('SELECT registration,digest FROM file_versions WHERE run_id=? AND call_id=?').get(row.run_id!, row.call_id!);
          check(!prior || prior.registration === row.registration && prior.digest === row.digest, 'file-cleanup-evidence-gap');
          if (!prior) copy('file_versions', row);
        }
        for (const row of this.#db.prepare('SELECT run_id,call_id FROM controlled_file_writes').all()) copy('controlled_file_writes', row);
        // The stage already has the selected archives' own read witnesses. For archives kept
        // in place, bring their witnesses from the live database, including after takeover.
        const replaced = this.#replacedSessions(plan.snapshot, plan.sources);
        for (const row of this.#db.prepare('SELECT * FROM file_version_reads').all()) if (!replaced.has(String(row.session_id))) {
          const prior = stage.prepare('SELECT * FROM file_version_reads WHERE session_id=? AND event_id=?').get(row.session_id!,row.event_id!);
          check(!prior || JSON.stringify(prior) === JSON.stringify(row), 'file-cleanup-evidence-gap');
          if (!prior) copy('file_version_reads', row);
        }
        // A post-snapshot file that is not overwritten by restore still has its actual publications.
        // Install those facts in the table used by both read-time observation and purge attribution.
        for (const file of plan.controlledFiles) {
          if (file.runId !== null || !file.ruleHash || plan.snapshot.files.some(item => file.identity && item.source.identity.dev === file.identity.dev && item.source.identity.ino === file.identity.ino)
            || stage.prepare('SELECT 1 FROM project_rule_publications WHERE publication_id=?').get(file.callId)) continue;
          this.#recordRulePublication(file, stage);
        }
        copyRecoveryHistory(this.#db, stage);
        stage.exec('DELETE FROM store_restores');
        for (const row of this.#db.prepare('SELECT * FROM store_restores').all()) {
          if (row.state === 'prepared' || row.state === 'complete') {
            const metadata = row.operation_id === plan.operationId ? plan : readRecoveryPlanMetadata(row);
            if (row.operation_id === plan.operationId) metadata.readSetDigest = recoveryReadDigest(reads);
            else delete metadata.readSetDigest;
            row.payload = JSON.stringify(metadata); row.digest = sha256(row.payload);
          }
          copy('store_restores', row);
        }
        const currentFence = this.#db.prepare('SELECT * FROM owner_fences WHERE store_id=?').get(this.#storeId)!;
        const snapshotRows = this.#checkedSnapshotRows();
        const activityIds = new Set([...snapshotRows.map(row => String(row.activity_id)), String(currentFence.coordinator_activity)]);
        for (const id of activityIds) {
          const activity = this.#db.prepare('SELECT * FROM owner_activities WHERE id=?').get(id);
          check(activity && activity.parent_id === null, 'snapshot-control-evidence-gap');
          const stream = this.#db.prepare('SELECT * FROM execution_streams WHERE stream_id=?').get(activity.stream_id!);
          check(stream, 'snapshot-control-evidence-gap');
          if (stream.project_id !== null) copy('projects', this.#db.prepare('SELECT * FROM projects WHERE project_id=?').get(stream.project_id!)!);
          copy('execution_streams', stream); copy('owner_activities', activity);
        }
        stage.exec('DELETE FROM store_snapshots');
        for (const row of snapshotRows) copy('store_snapshots', row);
        const receipt = JSON.stringify(plan.receipt);
        stage.prepare('INSERT OR IGNORE INTO store_recovery_events (operation_id,receipt,digest) VALUES (?,?,?)').run(plan.operationId, receipt, sha256(receipt));
        writeRecoveryReads(stage, plan.operationId, reads);
        for (const owner of plan.owners) sealRecoveryOwner(stage, owner.kind, owner.ownerId, plan.operationId);
        stage.prepare("UPDATE owner_activities SET stop_state='absent',stop_observed_at=?,stop_method='snapshot-exclusive-recovery' WHERE id!=?")
          .run(plan.receipt.createdAt, currentFence.coordinator_activity!);
        const columns = Object.keys(currentFence).filter(key => key !== 'store_id');
        stage.prepare(`UPDATE owner_fences SET ${columns.map(column => `${column}=?`).join(',')} WHERE store_id=?`)
          .run(...columns.map(column => currentFence[column]!) as (string | number | null)[], this.#storeId);
        stage.exec("UPDATE memory_discovery_grants SET state='revoked' WHERE state='active'");
        checkSqliteSnapshot(stage);
        stage.exec('COMMIT');
      } finally { stage.close(); }
      syncSnapshotFile(plan.stage.path);
      for (const file of plan.snapshot.files) {
        restoreFile(file.source, verifiedSnapshotBytes(join(plan.snapshot.directory.path, file.name), file));
      }
    });
    const source = new DatabaseSync(plan.stage.path, { readOnly: true });
    this.#db.close();
    try { await backup(source, this.#resources.store.path); }
    finally {
      source.close();
      this.#db = new DatabaseSync(this.#resources.store.path);
      this.#verifiedAgentVersion = undefined;
      this.#verifiedAssemblyMemoriesVersion = undefined;
      this.#registerSqlFunctions();
      this.#db.exec('PRAGMA busy_timeout=2000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA journal_mode=WAL;');
    }
    this.#transaction(() => {
      this.#assertCoordinator(coordinator);
      check(this.#db.prepare('SELECT 1 FROM store_recovery_events WHERE operation_id=?').get(plan.operationId), 'snapshot-restore-not-committed');
      check(this.#checkStoreIntegrity() === 'healthy', 'projection-integrity-failed');
      for (const file of plan.snapshot.files) check(sha256(snapshotBytes(file.source)) === file.hash, 'snapshot-content-mismatch');
      this.#db.prepare("UPDATE store_restores SET state='complete' WHERE operation_id=? AND state='prepared'").run(plan.operationId);
      this.#db.prepare("UPDATE owner_fences SET health='healthy' WHERE store_id=?").run(this.#storeId);
      this.releaseMaintenance(coordinator);
    });
    return { receipt: plan.receipt, original: plan.original };
  }

  #controlledSourceOwners(database = this.#db): BoundSource[] {
    const sources = new Map<string, BoundSource>();
    const add = (item: BoundSource) => {
      check(item.binding.ownerId === this.#binding.ownerId && item.binding.hostId === this.#binding.hostId
        && dirname(item.source.path) === this.#resources.root.path, 'source-owner-evidence-gap');
      const prior = sources.get(item.source.path);
      check(!prior || sameBinding(prior.binding, item.binding)
        && prior.source.identity.dev === item.source.identity.dev && prior.source.identity.ino === item.source.identity.ino,
      'source-owner-evidence-gap');
      sources.set(item.source.path, item);
    };
    for (const row of database.prepare('SELECT * FROM sessions WHERE store_id=? ORDER BY session_id').all(this.#storeId)) {
      add({ binding: { ownerId: String(row.owner_id), hostId: String(row.host_id), projectId: row.project_id === null ? null : String(row.project_id),
        sessionId: String(row.session_id), branchId: String(row.branch_id) },
      source: { path: String(row.source_path), identity: { dev: String(row.source_dev), ino: String(row.source_ino) } } });
    }
    for (const row of database.prepare("SELECT * FROM store_restores WHERE state IN ('prepared','complete') ORDER BY operation_id").all()) {
      const plan = readRecoveryPlanMetadata(row);
      for (const item of plan.sources) {
        check(plan.originals.some(file => file.role === 'source' && file.source.path === item.source.path
          && file.source.identity.dev === item.source.identity.dev && file.source.identity.ino === item.source.identity.ino),
        'source-owner-evidence-gap');
        add(item);
      }
    }
    if (database === this.#db) {
      for (const item of this.#purgeContinuation()?.sources ?? []) add(item);
    } else check(!database.prepare("SELECT 1 FROM pending_operations WHERE kind='purge' AND state='cleaning'").get(), 'purge-cleanup-incomplete');
    return [...sources.values()].sort((left, right) => left.source.path.localeCompare(right.source.path));
  }

  purgeResources(coordinator: string) {
    return this.#transaction(() => {
      check(this.#assertCoordinator(coordinator).state === 'exclusive', 'maintenance-not-exclusive');
      const outputs = new Map<string, { file: BoundFile; root: BoundFile; parent: BoundFile; registrations: ControlledFile[] }>();
      for (const registration of this.#controlledFiles()) {
        if (!registration.started || registration.state === 'no_effect') continue;
        check(registration.state === 'recorded' && registration.identity, 'purge-project-output-evidence-gap');
        sameFile(registration.path, registration.identity);
        const path = realpathSync.native(registration.path);
        sameFile(path, registration.identity);
        sameFile(registration.parent.path, registration.parent.identity);
        const parent = { path: realpathSync.native(registration.parent.path), identity: registration.parent.identity };
        check(parent.path === dirname(path), 'purge-project-owner-mismatch');
        const group = outputs.get(path);
        if (group) {
          check(group.file.identity.dev === registration.identity.dev && group.file.identity.ino === registration.identity.ino
            && JSON.stringify(group.root) === JSON.stringify(registration.root)
            && JSON.stringify(group.parent) === JSON.stringify(parent), 'purge-project-owner-mismatch');
          group.registrations.push(registration);
        } else outputs.set(path, { file: { path, identity: registration.identity }, root: registration.root, parent, registrations: [registration] });
      }
      return { sources: this.#controlledSourceOwners(), outputs: [...outputs.values()] };
    });
  }

  #planPurge(coordinator: string, recordId: string, carriers: PurgeCarrier[]) {
    return this.#transaction(() => {
      uuid(recordId);
      check(this.#assertCoordinator(coordinator).state === 'exclusive', 'maintenance-not-exclusive');
      check(this.acquireMaintenance(coordinator).acquired, 'maintenance-residuals-or-participants');
      const resources = this.purgeResources(coordinator);
      const paths = [...resources.sources.map(item => item.source.path),
        join(this.#resources.root.path, 'owner-info.jsonl'), join(this.#resources.root.path, 'counting-receiver.jsonl'),
        ...resources.outputs.map(group => group.file.path)];
      check(new Set(carriers.map(carrier => carrier.file.path)).size === carriers.length
        && JSON.stringify([...new Set(paths)].sort()) === JSON.stringify(carriers.map(carrier => carrier.file.path).sort()), 'purge-carrier-inventory-mismatch');
      const ruleLines = new Map<string, string>(), positions = new Map<string, { offset: number; bytes: number }[]>();
      for (const carrier of carriers) {
        const bytes = snapshotBytes(carrier.file);
        check(bytes.length === carrier.bytes && sha256(bytes) === carrier.hash, 'purge-carrier-stale');
        const outputs = resources.outputs.find(group => group.file.path === carrier.file.path)?.registrations ?? [];
        check(Boolean(outputs.length) === (carrier.role === 'project-output'), 'purge-project-owner-mismatch');
        if (carrier.role === 'project-output') {
          const remaining = new Set(carrier.entries);
          for (const output of outputs) {
            const content = bytes.toString('utf8');
            const expected = output.ruleHash ? { publicationId: output.callId, ruleHash: output.ruleHash, memoryRefs: output.memoryRefs ?? [] }
              : { ...output, content };
            const entry = [...remaining].find(e => e.id === output.callId && e.hash === (output.ruleHash ?? carrier.hash)
              && e.content === (output.ruleHash ? undefined : content) && JSON.stringify(e.value) === JSON.stringify(expected));
            check(entry, 'purge-project-output-evidence-gap');
            remaining.delete(entry);
          }
          check(!remaining.size, 'purge-project-output-evidence-gap');
          for (const output of outputs.filter(o => o.ruleHash)) {
            const hits = [];
            for (let start = 0; start < bytes.length;) {
              const lf = bytes.indexOf(10, start), next = lf < 0 ? bytes.length : lf;
              const end = next > start && bytes[next - 1] === 13 ? next - 1 : next;
              const line = sha256(bytes.subarray(start, end));
              if (sha256(output.callId + ':' + line) === output.ruleHash) {
                ruleLines.set(output.callId, line); hits.push({ offset: start, bytes: end - start });
              }
              start = next + 1;
            }
            positions.set(output.callId, hits);
          }
          const binding = resources.outputs.find(group => group.file.path === carrier.file.path)!;
          check(JSON.stringify(carrier.output) === JSON.stringify({ root: binding.root, parent: binding.parent }), 'purge-project-owner-mismatch');
        } else check(!carrier.output, 'purge-project-owner-mismatch');
      }
      const backups = this.#db.prepare("SELECT snapshot_id FROM store_snapshots WHERE state!='deleted' ORDER BY snapshot_id").all()
        .map(row => this.snapshotCleanupManifest(coordinator, String(row.snapshot_id)));
      for (const row of this.#db.prepare("SELECT operation_id FROM store_restores WHERE state IN ('preparing','complete') AND original_deleted=0 ORDER BY operation_id").all())
        backups.push(this.recoveryCleanupManifest(coordinator, String(row.operation_id)));
      check(!this.#db.prepare("SELECT 1 FROM store_restores WHERE state='prepared'").get(), 'snapshot-recovery-in-progress');
      const plan = planPurge(this.#db, recordId, carriers, backups, DDL, resources.sources, ruleLines);
      check(plan.manifest.records.length === plan.selected.get('memory_records')?.length, 'memory-evidence-gap');
      for (const record of plan.manifest.records) this.#replayMemoryHead(record.recordId);
      for (const selected of plan.manifest.carriers) {
        if (!selected.output || relative(selected.output.root.path, selected.file.path).toLowerCase() !== 'agents.md') continue;
        const reason = 'project-rule-owner-review-required:' + selected.file.path;
        const bytes = snapshotBytes(selected.file);
        check(bytes.length === selected.bytes && sha256(bytes) === selected.hash, 'purge-carrier-stale');
        const ranges: { offset: number; bytes: number }[] = [];
        for (const entry of selected.entries) {
          const hits = positions.get(entry.id);
          check(hits?.length === 1 && !ranges.some(r => r.offset === hits[0]!.offset), reason);
          ranges.push(hits[0]!);
        }
        const after = Buffer.from(bytes);
        for (const range of ranges) after.fill(32, range.offset, range.offset + range.bytes);
        selected.ruleCleanup = { ranges, afterHash: sha256(after) };
      }
      plan.digest = sha256(JSON.stringify(plan.manifest));
      return plan;
    });
  }

  previewPurge(coordinator: string, recordId: string, carriers: PurgeCarrier[]): PurgePresentation {
    this.auditStore(coordinator);
    const plan = this.#planPurge(coordinator, recordId, carriers);
    const operationId = randomUUID(), token = randomUUID(), nonce = randomUUID();
    const presentation: PurgePresentation = { operationId, token, nonce, phrase: `PURGE ${token} ${nonce}`,
      manifest: plan.manifest, digest: plan.digest };
    this.#purgePreviews.clear();
    this.#purgePreviews.set(token, { presentation, epoch: this.fence().epoch, coordinator, presented: false });
    return structuredClone(presentation);
  }

  acknowledgePurgePresentation(coordinator: string, token: string, digest: string): void {
    const fence = this.#assertCoordinator(coordinator), preview = this.#purgePreviews.get(token);
    check(preview && preview.coordinator === coordinator && preview.epoch === fence.epoch
      && preview.presentation.digest === digest && fence.state === 'exclusive', 'purge-presentation-stale');
    preview.presented = true;
  }

  /** Bound at the Host's actual input callback, before queuing or asynchronous output. */
  receivePurgeInput(coordinator: string, text: string): PurgeInput {
    const fence = this.#assertCoordinator(coordinator), input = Object.freeze({ id: randomUUID() });
    this.#purgeInputs.set(input, { text, coordinator, epoch: fence.epoch,
      tokens: new Set([...this.#purgePreviews].filter(([, item]) => item.presented).map(([token]) => token)) });
    return input;
  }

  #purgeContinuation(): PurgeContinuation | null {
    const rows = this.#db.prepare("SELECT * FROM pending_operations WHERE kind='purge' AND state='cleaning'").all();
    check(rows.length <= 1, 'purge-operation-evidence-gap');
    check(!this.#db.prepare(`SELECT 1 FROM purge_receipts r WHERE NOT EXISTS
      (SELECT 1 FROM pending_operations o WHERE o.operation_id=r.operation_id AND o.kind='purge' AND o.state='committed')`).get(),
    'purge-completion-evidence-gap');
    check(!this.#db.prepare(`SELECT 1 FROM memory_events e WHERE e.kind='purge-logical-commit' AND NOT EXISTS
      (SELECT 1 FROM pending_operations o WHERE o.operation_id=e.operation_id AND o.kind='purge' AND o.state IN ('cleaning','committed'))`).get(),
    'purge-continuation-evidence-gap');
    for (const operation of this.#db.prepare("SELECT operation_id FROM pending_operations WHERE kind='purge' AND state='committed'").all())
      check(this.purgeCompletion(String(operation.operation_id)), 'purge-completion-evidence-gap');
    if (!rows.length) return null;
    const row = rows[0]!;
    check(sha256(String(row.continuation)) === row.continuation_hash, 'purge-continuation-evidence-gap');
    const continuation = JSON.parse(String(row.continuation)) as PurgeContinuation;
    check(continuation.schema === 'purge-continuation@1' && continuation.operationId === row.operation_id
      && continuation.phase === row.cleanup_phase && (row.cleanup_phase === 'external-cleanup' || row.cleanup_phase === 'sqlite-maintenance') && Array.isArray(continuation.sources), 'purge-continuation-evidence-gap');
    if (row.cleanup_phase === 'sqlite-maintenance') check(row.presentation_hash === null && JSON.stringify(continuation) === JSON.stringify({
      schema: 'purge-continuation@1', operationId: continuation.operationId, phase: 'sqlite-maintenance',
      carriers: [], backups: [], inventory: [], sources: [],
    }), 'purge-continuation-evidence-gap');
    if (row.cleanup_phase === 'external-cleanup') {
      const { schema, operationId, phase, carriers, backups, inventory, sources } = continuation;
      check(sha256(JSON.stringify({ schema, operationId, phase, carriers, backups, inventory, sources })) === row.cleanup_set_hash,
        'purge-continuation-evidence-gap');
    }
    const sourceCarriers = continuation.inventory.filter(carrier => carrier.role === 'source');
    check(continuation.sources.length === sourceCarriers.length && new Set(continuation.sources.map(item => item.source.path)).size === sourceCarriers.length
      && continuation.sources.every(item => sourceCarriers.some(carrier => carrier.file.path === item.source.path
        && carrier.file.identity.dev === item.source.identity.dev && carrier.file.identity.ino === item.source.identity.ino)), 'purge-continuation-evidence-gap');
    const seen = new Set<number>();
    for (const [group, roles] of [['sourceCleanup', ['source']], ['hostCleanup', ['owner-info', 'receiver']]] as const) {
      for (const work of continuation[group] ?? []) {
        const selected = continuation.carriers[work.index];
        check(Number.isSafeInteger(work.index) && selected && (roles as readonly string[]).includes(selected.role) && !seen.has(work.index)
          && Array.isArray(work.plan.ranges) && work.plan.ranges.length === selected.entries.length
          && (!work.ack || work.ack.hash === work.plan.afterHash && work.ack.bytes === selected.bytes), 'purge-continuation-evidence-gap');
        seen.add(work.index);
      }
    }
    check(new Set(continuation.backupCleanup).size === (continuation.backupCleanup?.length ?? 0)
      && (continuation.backupCleanup ?? []).every(index => Number.isSafeInteger(index) && continuation.backups[index]), 'purge-continuation-evidence-gap');
    check(new Set(continuation.outputCleanup).size === (continuation.outputCleanup?.length ?? 0)
      && (continuation.outputCleanup ?? []).every(index => Number.isSafeInteger(index)
        && continuation.carriers[index]?.role === 'project-output'), 'purge-continuation-evidence-gap');
    check(new Set(continuation.outputStarted).size === (continuation.outputStarted?.length ?? 0)
      && (continuation.outputStarted ?? []).every(index => Number.isSafeInteger(index)
        && continuation.carriers[index]?.role === 'project-output' && continuation.carriers[index]?.ruleCleanup), 'purge-continuation-evidence-gap');
    check(cleanupPlanHash(continuation) === row.cleanup_plan_hash, 'purge-continuation-evidence-gap');
    return { ...continuation, phase: row.cleanup_phase };
  }

  #purgeOutputClean(selection: PurgeCarrierSelection): boolean {
    check(selection.role === 'project-output' && selection.output, 'purge-project-owner-mismatch');
    sameFile(selection.output.root.path, selection.output.root.identity);
    sameFile(selection.output.parent.path, selection.output.parent.identity);
    if (relative(selection.output.root.path, selection.file.path).toLowerCase() === 'agents.md') {
      check(selection.ruleCleanup, 'project-rule-owner-review-required');
      return sha256(snapshotBytes(selection.file)) === selection.ruleCleanup.afterHash;
    }
    return lstatSync(selection.file.path, { throwIfNoEntry: false }) === undefined;
  }

  purgeStatus(coordinator: string, operationId?: string) {
    return this.#transaction(() => {
      this.#assertCoordinator(coordinator);
      const continuation = this.#purgeContinuation();
      if (!continuation) { check(!operationId, 'purge-operation-evidence-gap'); return null; }
      check(!operationId || operationId === continuation.operationId, 'purge-operation-evidence-gap');
      const row = this.#db.prepare("SELECT * FROM memory_events WHERE operation_id=? AND kind='purge-logical-commit'").get(continuation.operationId);
      check(row && row.record_id === null && sha256(String(row.receipt_payload)) === row.receipt_hash, 'purge-receipt-evidence-gap');
      const receipt = JSON.parse(String(row.receipt_payload)) as PurgeReceipt;
      check(JSON.stringify(receipt) === JSON.stringify({ schema: 'purge/logical-commit@1', operationId: continuation.operationId,
        status: 'logical-commit' }), 'purge-receipt-evidence-gap');
      const progress = (roles: PurgeCarrier['role'][], work: PurgeContinuation['sourceCleanup']) => {
        const total = continuation.carriers.filter(carrier => roles.includes(carrier.role)).length;
        let completed = 0, reason: string | null = null;
        for (const item of work ?? []) if (item.ack) {
          try {
            const bytes = snapshotBytes(continuation.carriers[item.index]!.file);
            check(bytes.length === item.ack.bytes && sha256(bytes) === item.ack.hash, 'purge-source-postcondition-failed');
            completed++;
          } catch (error) { reason = (error as Error).message; }
        }
        return { status: reason ? 'blocked' as const : completed === total ? 'complete' as const : 'pending' as const,
          completed, total, reason };
      };
      let completed = 0, reason: string | null = null;
      for (const index of continuation.backupCleanup ?? []) {
        try {
          check(!snapshotDirectoryExists(continuation.backups[index]!.directory), 'purge-backup-postcondition-failed'); completed++;
        } catch (error) { reason = (error as Error).message; }
      }
      const total = continuation.backups.length;
      let outputCompleted = 0, outputReason: string | null = null;
      for (const index of continuation.outputCleanup ?? []) {
        try {
          check(this.#purgeOutputClean(continuation.carriers[index]!), 'purge-output-postcondition-failed'); outputCompleted++;
        } catch (error) { outputReason = (error as Error).message; }
      }
      const outputTotal = continuation.carriers.filter(carrier => carrier.role === 'project-output').length;
      return { status: 'logical-commit' as const, operationId: continuation.operationId, receipt,
        cleanup: 'incomplete' as const, phase: continuation.phase, failures: this.#purgeFailures(continuation.operationId),
        source: progress(['source'], continuation.sourceCleanup), host: progress(['owner-info', 'receiver'], continuation.hostCleanup),
        backup: { status: reason ? 'blocked' as const : completed === total ? 'complete' as const : 'pending' as const, completed, total, reason },
        output: { status: outputReason ? 'blocked' as const : outputCompleted === outputTotal ? 'complete' as const : 'pending' as const,
          completed: outputCompleted, total: outputTotal, reason: outputReason } };
    });
  }

  commitPurge(coordinator: string, input: PurgeInput, token: string, carriers: PurgeCarrier[]) {
    const prior = this.purgeStatus(coordinator);
    if (prior) return { ...prior, status: 'settled' as const };
    const live = this.#purgeInputs.get(input); this.#purgeInputs.delete(input);
    const preview = this.#purgePreviews.get(token), fence = this.#assertCoordinator(coordinator);
    check(live && preview && live.coordinator === coordinator && preview.coordinator === coordinator
      && live.epoch === fence.epoch && preview.epoch === fence.epoch && live.tokens.has(token)
      && preview.presented && live.text === preview.presentation.phrase, 'exact-live-purge-phrase-required');
    const { operationId, manifest, digest } = preview.presentation;
    this.#purgePreviews.delete(token);
    this.auditStore(coordinator);
    const committed = this.#transaction(() => {
      const plan = this.#planPurge(coordinator, manifest.recordId, carriers);
      check(plan.digest === digest && JSON.stringify(plan.manifest) === JSON.stringify(manifest), 'purge-manifest-stale');
      const continuation: PurgeContinuation = { schema: 'purge-continuation@1', operationId, phase: 'external-cleanup',
        carriers: manifest.carriers, backups: manifest.backups, inventory: manifest.inventory.carriers, sources: manifest.inventory.sources };
      const receipt: PurgeReceipt = { schema: 'purge/logical-commit@1', operationId, status: 'logical-commit' };
      const survivingPublications = this.#controlledFiles().filter(f => f.runId === null && f.ruleHash
        && !plan.manifest.carriers.some(c => c.role === 'project-output' && c.file.identity.dev === f.identity?.dev
          && c.file.identity.ino === f.identity?.ino && c.entries.some(e => e.id === f.callId)));
      this.#purging = true;
      try {
        applyLogicalPurge(this.#db, plan);
        for (const publication of survivingPublications) this.#recordRulePublication(publication);
        const result = JSON.stringify({ receiptId: operationId }), continuationBytes = JSON.stringify(continuation);
        this.#db.prepare(`INSERT INTO pending_operations
          (operation_id,state,result,result_hash,presentation_hash,kind,cleanup_phase,cleanup_set_hash,continuation,continuation_hash)
          VALUES (?,'cleaning',?,?,?,'purge','external-cleanup',?,?,?)`).run(operationId, result, sha256(result), digest, sha256(continuationBytes), continuationBytes, sha256(continuationBytes));
        const payload = JSON.stringify(receipt);
        this.#db.prepare(`INSERT INTO memory_events (event_id,kind,operation_id,receipt_id,receipt_payload,receipt_hash,created_at)
          VALUES (?,'purge-logical-commit',?,?,?,?,?)`).run(operationId, operationId, operationId, payload, sha256(payload), new Date().toISOString());
        this.#db.prepare("UPDATE owner_fences SET state='cleaning' WHERE store_id=?").run(this.#storeId);
        check(this.#db.prepare('PRAGMA foreign_key_check').all().length === 0, 'purge-database-postcondition-failed');
      } finally { this.#purging = false; }
      return this.purgeStatus(coordinator, operationId)!;
    });
    this.#purgePreviews.clear();
    return committed;
  }

  #purgeFailures(operationId: string): PurgeIncomplete[] {
    return this.#db.prepare("SELECT * FROM memory_events WHERE kind='purge-cleanup-incomplete' AND operation_id=? ORDER BY rowid").all(operationId).map(row => {
      check(this.#db.prepare("SELECT 1 FROM pending_operations WHERE operation_id=? AND kind='purge'").get(operationId)
        && row.record_id === null && row.event_id === row.receipt_id && sha256(String(row.receipt_payload)) === row.receipt_hash, 'purge-incomplete-receipt-evidence-gap');
      const receipt = JSON.parse(String(row.receipt_payload)) as PurgeIncomplete;
      uuid(String(row.receipt_id));
      check(['source','host','output','backup','prepare-sqlite','sqlite-maintenance'].includes(receipt.stage)
        && JSON.stringify(receipt) === JSON.stringify({ schema: 'purge/cleanup-incomplete@1', operationId,
          receiptId: row.receipt_id, status: 'incomplete', stage: receipt.stage }), 'purge-incomplete-receipt-evidence-gap');
      return receipt;
    });
  }

  #purgeStep<T>(coordinator: string, stage: PurgeIncomplete['stage'], action: () => T): T {
    const status = this.purgeStatus(coordinator);
    check(status, 'purge-logical-commit-required');
    try { return action(); }
    catch (error) {
      if (this.purgeCompletion(status.operationId)) throw error;
      this.#transaction(() => {
        this.#assertCoordinator(coordinator);
        const id = randomUUID(), receipt: PurgeIncomplete = { schema: 'purge/cleanup-incomplete@1', operationId: status.operationId,
          receiptId: id, status: 'incomplete', stage };
        const payload = JSON.stringify(receipt);
        this.#db.prepare(`INSERT INTO memory_events (event_id,kind,operation_id,receipt_id,receipt_payload,receipt_hash,created_at)
          VALUES (?,'purge-cleanup-incomplete',?,?,?,?,?)`).run(id, status.operationId, id, payload, sha256(payload), new Date().toISOString());
      });
      throw error;
    }
  }

  cleanupPurgeSources(coordinator: string, owner: (binding: Binding, file: BoundFile) => PurgeLineOwner) {
    return this.#purgeStep(coordinator, 'source', () => {
      check(this.acquireMaintenance(coordinator).acquired && this.#assertCoordinator(coordinator).state === 'cleaning',
        'maintenance-residuals-or-participants');
      let continuation = this.#purgeContinuation()!;
      for (const [index, selection] of continuation.carriers.entries()) {
        if (selection.role !== 'source') continue;
        const bound = continuation.sources.find(item => item.source.path === selection.file.path
          && item.source.identity.dev === selection.file.identity.dev && item.source.identity.ino === selection.file.identity.ino);
        check(bound, 'purge-source-owner-unavailable');
        const archive = owner(structuredClone(bound.binding), structuredClone(selection.file));
        check(archive, 'purge-source-owner-unavailable');
        this.#cleanupPurgeLines(coordinator, continuation, index, 'sourceCleanup', archive);
        continuation = this.#purgeContinuation()!;
      }
      return this.purgeStatus(coordinator)!;
    });
  }

  cleanupPurgeHost(coordinator: string, owners: { info: PurgeLineOwner; receiver: PurgeLineOwner }) {
    return this.#purgeStep(coordinator, 'host', () => {
      check(this.acquireMaintenance(coordinator).acquired && this.#assertCoordinator(coordinator).state === 'cleaning',
        'maintenance-residuals-or-participants');
      const continuation = this.#purgeContinuation()!;
      for (const [index, selection] of continuation.carriers.entries()) {
        if (selection.role !== 'owner-info' && selection.role !== 'receiver') continue;
        const owner = selection.role === 'owner-info' ? owners.info : owners.receiver;
        check(owner, 'purge-host-owner-unavailable');
        this.#cleanupPurgeLines(coordinator, continuation, index, 'hostCleanup', owner);
      }
      return this.purgeStatus(coordinator)!;
    });
  }

  #cleanupPurgeLines(coordinator: string, continuation: PurgeContinuation, index: number,
    group: 'sourceCleanup' | 'hostCleanup', owner: PurgeLineOwner): void {
    const selection = continuation.carriers[index]!;
    let work = continuation[group]?.find(item => item.index === index);
    if (!work) {
      work = { index, plan: structuredClone(owner.preparePurge(structuredClone(selection))), ack: null };
      this.#transaction(() => {
        check(this.#assertCoordinator(coordinator).state === 'cleaning', 'maintenance-not-exclusive');
        const bytes = snapshotBytes(selection.file);
        check(sha256(bytes) === selection.hash && bytes.length === selection.bytes, 'purge-source-carrier-changed');
        inspectPurgeLines(selection, work!.plan, bytes);
        // Blank lines are valid only when resuming a previously verified range.
        for (const [ordinal, range] of work!.plan.ranges.entries())
          check(sha256(bytes.subarray(range.offset, range.offset + range.bytes)) === selection.entries[ordinal]!.hash,
            'purge-source-entry-changed');
        const previous = cleanupPlanHash(continuation);
        continuation[group] ??= []; continuation[group].push(work!);
        this.#savePurgeContinuation(continuation, previous);
      });
    }
    check(this.#assertCoordinator(coordinator).state === 'cleaning', 'maintenance-not-exclusive');
    const before = snapshotBytes(selection.file);
    inspectPurgeLines(selection, work.plan, before);
    if (work.ack) {
      check(sha256(before) === work.ack.hash, 'purge-source-postcondition-failed');
      return;
    }
    const ack = owner.purge(structuredClone(selection), structuredClone(work.plan));
    this.#transaction(() => {
      check(this.#assertCoordinator(coordinator).state === 'cleaning', 'maintenance-not-exclusive');
      const actual = snapshotBytes(selection.file);
      check(ack.hash === work!.plan.afterHash && ack.bytes === selection.bytes
        && actual.length === ack.bytes && sha256(actual) === ack.hash, 'purge-source-postcondition-failed');
      work!.ack = { hash: ack.hash, bytes: ack.bytes };
      this.#savePurgeContinuation(continuation);
    });
  }

  cleanupPurgeBackups(coordinator: string) {
    return this.#purgeStep(coordinator, 'backup', () => {
      check(this.acquireMaintenance(coordinator).acquired && this.#assertCoordinator(coordinator).state === 'cleaning',
        'maintenance-residuals-or-participants');
      const continuation = this.#purgeContinuation()!;
      for (const [index, manifest] of continuation.backups.entries()) {
        check(this.#assertCoordinator(coordinator).state === 'cleaning', 'maintenance-not-exclusive');
        if (!continuation.backupCleanup?.includes(index)) {
          removeSnapshotFiles(manifest);
          syncSnapshotDirectory(this.#resources.root.path);
        }
        this.#transaction(() => {
          check(this.#assertCoordinator(coordinator).state === 'cleaning', 'maintenance-not-exclusive');
          check(!snapshotDirectoryExists(manifest.directory), 'purge-backup-postcondition-failed');
          continuation.backupCleanup ??= [];
          if (!continuation.backupCleanup.includes(index)) continuation.backupCleanup.push(index);
          this.#savePurgeContinuation(continuation);
        });
      }
      return this.purgeStatus(coordinator)!;
    });
  }

  cleanupPurgeOutputs(coordinator: string, owner: (selection: PurgeCarrierSelection, started: boolean) => { removed: true }) {
    return this.#purgeStep(coordinator, 'output', () => {
      check(this.acquireMaintenance(coordinator).acquired && this.#assertCoordinator(coordinator).state === 'cleaning',
        'maintenance-residuals-or-participants');
      const continuation = this.#purgeContinuation()!;
      for (const [index, selection] of continuation.carriers.entries()) {
        if (selection.role !== 'project-output') continue;
        check(this.#assertCoordinator(coordinator).state === 'cleaning', 'maintenance-not-exclusive');
        if (!this.#purgeOutputClean(selection)) {
          check(!continuation.outputCleanup?.includes(index), 'purge-output-postcondition-failed');
          check(selection.ruleCleanup && relative(selection.output!.root.path, selection.file.path).toLowerCase() === 'agents.md',
            'purge-file-write-ownership-unresolved');
          const started = continuation.outputStarted?.includes(index) ?? false;
          const bytes = snapshotBytes(selection.file);
          inspectProjectRuleRanges(selection, bytes, started);
          if (!started) this.#transaction(() => {
            check(this.#assertCoordinator(coordinator).state === 'cleaning', 'maintenance-not-exclusive');
            const current = snapshotBytes(selection.file);
            check(current.length === selection.bytes && sha256(current) === selection.hash, 'purge-project-output-changed');
            continuation.outputStarted ??= []; continuation.outputStarted.push(index);
            this.#savePurgeContinuation(continuation);
          });
          check(owner(structuredClone(selection), started).removed, 'purge-output-postcondition-failed');
        }
        this.#transaction(() => {
          check(this.#assertCoordinator(coordinator).state === 'cleaning', 'maintenance-not-exclusive');
          check(this.#purgeOutputClean(selection), 'purge-output-postcondition-failed');
          continuation.outputCleanup ??= [];
          if (!continuation.outputCleanup.includes(index)) continuation.outputCleanup.push(index);
          this.#savePurgeContinuation(continuation);
        });
      }
      return this.purgeStatus(coordinator)!;
    });
  }

  /** Forget external locators only after their owners' acknowledgements match actual state. */
  preparePurgeMaintenance(coordinator: string) {
    return this.#purgeStep(coordinator, 'prepare-sqlite', () => {
      check(this.acquireMaintenance(coordinator).acquired && this.#assertCoordinator(coordinator).state === 'cleaning',
        'maintenance-residuals-or-participants');
      return this.#transaction(() => {
        const status = this.purgeStatus(coordinator);
        check(status && [status.source, status.host, status.backup, status.output].every(item => item.status === 'complete'), 'purge-cleanup-incomplete');
        const continuation = this.#purgeContinuation()!;
        if (continuation.phase === 'sqlite-maintenance') return status;
        // Recovery originals may own a surviving archive whose session row predates the restored database.
        for (const item of continuation.sources) {
          if (!this.#db.prepare('SELECT 1 FROM sessions WHERE session_id=?').get(item.binding.sessionId)) this.#registerSourceOwner(this.#db, item.binding, item.source);
        }
        const progress: PurgeContinuation = { schema: 'purge-continuation@1', operationId: continuation.operationId,
          phase: 'sqlite-maintenance', carriers: [], backups: [], inventory: [], sources: [] };
        const bytes = JSON.stringify(progress);
        this.#purging = true;
        try {
          this.#db.prepare('DELETE FROM maintenance_residuals WHERE store_id=?').run(this.#storeId);
          check(this.#db.prepare("UPDATE pending_operations SET presentation_hash=NULL,cleanup_set_hash=NULL,cleanup_plan_hash=NULL,cleanup_phase='sqlite-maintenance',continuation=?,continuation_hash=? WHERE operation_id=? AND state='cleaning' AND cleanup_phase='external-cleanup'")
            .run(bytes, sha256(bytes), continuation.operationId).changes === 1, 'purge-continuation-evidence-gap');
        } finally { this.#purging = false; }
        this.#purgePreviews.clear();
        return this.purgeStatus(coordinator)!;
      });
    });
  }

  purgeCompletion(operationId?: string): PurgeCompletion | null {
    return this.#transaction(() => {
      if (operationId) uuid(operationId);
      const row = this.#db.prepare(`SELECT * FROM purge_receipts
        ${operationId ? 'WHERE operation_id=?' : ''} ORDER BY rowid DESC LIMIT 1`).get(...operationId ? [operationId] : []);
      if (!row) return null;
      const id = String(row.operation_id), operation = this.#db.prepare("SELECT * FROM pending_operations WHERE operation_id=? AND kind='purge'").get(id);
      check(operation?.state === 'committed' && operation.continuation === null && operation.continuation_hash === null
        && operation.presentation_hash === null && operation.cleanup_phase === null && row.store_id === this.#storeId,
      'purge-completion-evidence-gap');
      const receipt: PurgeCompletion['receipt'] = {
        schema: 'purge/controlled-complete@1', operationId: id, status: 'controlled-complete', storeId: this.#storeId, epoch: Number(row.epoch),
      };
      check(Number.isSafeInteger(receipt.epoch) && receipt.epoch > 0 && sha256(JSON.stringify(receipt)) === row.receipt_hash,
        'purge-completion-evidence-gap');
      const logical = this.#db.prepare("SELECT receipt_payload,receipt_hash FROM memory_events WHERE operation_id=? AND kind='purge-logical-commit'").get(id);
      check(logical && sha256(String(logical.receipt_payload)) === logical.receipt_hash
        && logical.receipt_payload === JSON.stringify({ schema: 'purge/logical-commit@1', operationId: id, status: 'logical-commit' }), 'purge-receipt-evidence-gap');
      return { status: 'controlled-complete', operationId: id, cleanup: 'complete', receipt, failures: this.#purgeFailures(id) };
    });
  }

  completePurge(coordinator: string, operationId: string): PurgeCompletion {
    const prior = this.purgeCompletion(operationId);
    if (prior) return prior;
    return this.#purgeStep(coordinator, 'sqlite-maintenance', () => {
      check(this.acquireMaintenance(coordinator).acquired && this.#assertCoordinator(coordinator).state === 'cleaning',
        'maintenance-residuals-or-participants');
      const progress = this.#purgeContinuation();
      check(progress?.operationId === operationId && progress.phase === 'sqlite-maintenance', 'purge-cleanup-incomplete');
      this.auditStore(coordinator);
      this.#db.exec('PRAGMA secure_delete=ON');
      const checkpoint = () => {
        const result = this.#db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()!;
        check(result.busy === 0 && result.log === 0 && result.checkpointed === 0, 'purge-checkpoint-incomplete');
      };
      checkpoint();
      this.#db.exec('VACUUM');
      checkpoint();
      check(checkSqliteSnapshot(this.#db) === 'healthy'
        && this.#db.prepare('PRAGMA freelist_count').get()!.freelist_count === 0, 'purge-sqlite-postcondition-failed');
      const wal = lstatSync(`${this.#resources.store.path}-wal`, { throwIfNoEntry: false });
      check(!wal || wal.isFile() && !wal.isSymbolicLink() && wal.size === 0, 'purge-checkpoint-incomplete');
      return this.#transaction(() => {
        const fence = this.#assertCoordinator(coordinator);
        check(fence.state === 'cleaning' && this.#purgeContinuation()?.phase === 'sqlite-maintenance', 'purge-cleanup-incomplete');
        const receipt: PurgeCompletion['receipt'] = { schema: 'purge/controlled-complete@1', operationId,
          status: 'controlled-complete', storeId: this.#storeId, epoch: fence.epoch + 1 };
        this.#purging = true;
        try {
          check(this.#db.prepare("UPDATE pending_operations SET state='committed',cleanup_phase=NULL,continuation=NULL,continuation_hash=NULL WHERE operation_id=? AND cleanup_phase='sqlite-maintenance'")
            .run(operationId).changes === 1, 'purge-cleanup-incomplete');
          this.#db.prepare('INSERT INTO purge_receipts VALUES (?,?,?,?)')
            .run(operationId, this.#storeId, receipt.epoch, sha256(JSON.stringify(receipt)));
          this.#reopenMaintenance(true);
        } finally { this.#purging = false; }
        return this.purgeCompletion(operationId)!;
      });
    });
  }

  #savePurgeContinuation(continuation: PurgeContinuation, previousPlanHash = cleanupPlanHash(continuation)): void {
    const bytes = JSON.stringify(continuation);
    this.#purging = true;
    try {
      check(this.#db.prepare(`UPDATE pending_operations SET continuation=?,continuation_hash=?,cleanup_plan_hash=?
        WHERE operation_id=? AND kind='purge' AND cleanup_phase='external-cleanup' AND cleanup_plan_hash IS ?`)
        .run(bytes, sha256(bytes), cleanupPlanHash(continuation), continuation.operationId, previousPlanHash).changes === 1,
      'purge-continuation-evidence-gap');
    } finally { this.#purging = false; }
  }

  invalidatePurgePresentation(coordinator: string): void {
    this.#assertCoordinator(coordinator);
    this.#purgePreviews.clear();
  }

  cancelPurge(coordinator: string) {
    const prior = this.purgeStatus(coordinator);
    if (prior) return { ...prior, status: 'settled' as const };
    this.#purgePreviews.clear();
    return { status: 'cancelled' as const, fence: this.cancelMaintenance(coordinator) };
  }

  beginMaintenance(coordinator: string): Fence {
    uuid(coordinator);
    return this.#transaction(() => {
      const fence = this.fence();
      if (fence.state !== 'open') {
        if (fence.coordinator === coordinator && fence.coordinator_pid === process.pid
          && fence.coordinator_incarnation === processIdentity.incarnation) return fence;
        check(fence.coordinator_pid !== null && processAbsent(fence.coordinator_pid), 'maintenance-owned');
        this.#db.prepare(`UPDATE owner_activities SET stop_state='absent',stop_observed_at=?,stop_method='node-process-kill-0/ESRCH' WHERE id=?`)
          .run(new Date().toISOString(), fence.coordinator_activity);
      }
      let streamId = fence.coordinator_stream!;
      if (fence.state === 'open') {
        // The caller's coordinator token owns the fence, not a post-restore execution identity.
        const issued = this.#db.prepare('SELECT 1 FROM store_recovery_events LIMIT 1').get();
        const ownerId = issued ? this.#issueOwner('maintenance', 'coordinator') : coordinator;
        streamId = this.#ensureStream('maintenance', ownerId, coordinator).streamId;
      }
      this.#readStream(streamId);
      const activityId = randomUUID();
      this.#db.prepare(`INSERT INTO owner_activities
        (id,store_id,pid,incarnation,started_at,epoch,root_path,root_dev,root_ino,stream_id,stop_state,stop_observed_at,stop_method)
        VALUES (?,?,?,?,?,?,?,?,?,?,'alive',?,'coordinator-registration')`)
        .run(activityId, this.#storeId, process.pid, processIdentity.incarnation, processIdentity.startedAt, fence.epoch + 1,
          this.#resources.root.path, this.#resources.root.identity.dev, this.#resources.root.identity.ino, streamId, new Date().toISOString());
      this.#db.prepare(`UPDATE owner_fences SET state='closing',epoch=epoch+1,coordinator=?,coordinator_pid=?,
        coordinator_incarnation=?,coordinator_started_at=?,coordinator_stream=?,coordinator_activity=? WHERE store_id=?`)
        .run(coordinator, process.pid, processIdentity.incarnation, processIdentity.startedAt, streamId, activityId, this.#storeId);
      return this.fence();
    });
  }

  #assertCoordinator(coordinator: string): Fence {
    const fence = this.fence();
    check(fence.state !== 'open' && fence.coordinator === coordinator && fence.coordinator_pid === process.pid
      && fence.coordinator_incarnation === processIdentity.incarnation && fence.coordinator_started_at === processIdentity.startedAt, 'maintenance-owned');
    return fence;
  }

  acquireMaintenance(coordinator: string) {
    return this.#transaction(() => {
      const fence = this.#assertCoordinator(coordinator);
      const rows = this.#db.prepare('SELECT * FROM owner_activities WHERE store_id=? AND id!=?').all(this.#storeId, fence.coordinator_activity);
      const observations = rows.map(row => {
        let state: 'alive' | 'absent' | 'unknown' = 'absent';
        let method = 'node-process-kill-0/ESRCH';
        let observedAt = String(row.stop_observed_at ?? new Date().toISOString());
        const pid = row.pid ?? row.launch_pid;
        if (row.stop_state !== 'absent') {
          observedAt = new Date().toISOString();
          try {
            if (pid === null) { state = 'unknown'; method = 'unacknowledged-controlled-launch'; }
            else state = processAbsent(Number(pid)) ? 'absent' : 'alive';
          }
          catch { state = 'unknown'; method = 'process-exit-evidence-gap'; }
          this.#db.prepare('UPDATE owner_activities SET stop_state=?,stop_observed_at=?,stop_method=? WHERE id=?')
            .run(state, observedAt, method, String(row.id));
        }
        return { id: String(row.id), pid: pid === null ? null : Number(pid), incarnation: row.incarnation === null ? null : String(row.incarnation),
          absent: state === 'absent', state, observedAt, method };
      });
      const residuals = this.#scanResiduals();
      const acquired = observations.every(item => item.absent) && residuals.every(item => item.state === 'expected');
      this.#db.prepare('UPDATE owner_fences SET state=? WHERE store_id=?').run(acquired ? this.#purgeContinuation() ? 'cleaning' : 'exclusive' : 'closing', this.#storeId);
      return { acquired, observations, residuals };
    });
  }

  // The approval's full file can depend on an older rule. Its individual publication must
  // remain discoverable even when purge redacts that writer's entire request ledger.
  #recordRulePublication(file: ControlledFile, db = this.#db): void {
    const { ownerId, projectId, root, parent, path, identity, publicationReceipt } = file;
    const binding = JSON.stringify({ ownerId, projectId, root, parent, path, identity, publicationReceipt });
    const memoryRefs = JSON.stringify(file.memoryRefs ?? []);
    const prior = db.prepare('SELECT * FROM project_rule_publications WHERE publication_id=?').get(file.callId);
    if (prior) check(prior.rule_hash === file.ruleHash && prior.binding_json === binding && prior.memory_refs === memoryRefs
      && prior.project_id === projectId && prior.dev === (identity?.dev ?? null) && prior.ino === (identity?.ino ?? null),
      'file-cleanup-evidence-gap');
    else db.prepare('INSERT INTO project_rule_publications VALUES (?,?,?,?,?,?,?)')
      .run(file.callId, file.ruleHash!, binding, memoryRefs, projectId, identity?.dev ?? null, identity?.ino ?? null);
  }

  #controlledFiles(database = this.#db): ControlledFile[] {
    const rows = database.prepare(`SELECT e.run_id,e.payload,e.hash,s.principal_id,s.project_id FROM request_events e
      JOIN request_runs r ON r.run_id=e.run_id JOIN execution_streams s ON s.stream_id=r.stream_id
      WHERE s.store_id=? AND r.redacted=0 AND e.kind='agent/event@v1' ORDER BY e.run_id,e.seq`).all(this.#storeId);
    const runs = new Map<string, { events: AgentEvent[]; ownerId: string; projectId: string }>();
    for (const row of rows) {
      check(sha256(String(row.payload)) === row.hash, 'file-cleanup-evidence-gap');
      const runId = String(row.run_id);
      const run = runs.get(runId) ?? { events: [], ownerId: String(row.principal_id), projectId: String(row.project_id) };
      run.events.push(JSON.parse(String(row.payload)).event as AgentEvent); runs.set(runId, run);
    }
    const files: ControlledFile[] = [...runs].flatMap(([runId, run]) => {
      if (!run.events.some(event => event.kind === 'file-prepared')) return [];
      const attempts = database.prepare('SELECT attempt_id,outcome FROM request_attempts WHERE run_id=? ORDER BY rowid').all(runId);
      const state = replayAgent(run.events, attempts.map(row => ({ attemptId: String(row.attempt_id), outcome: String(row.outcome) })));
      return state.files.filter(file => file.admission.operation === 'file.write' && !(file.admission.ruleHash
        && (file.reconciled || state.tools.find(t => t.callId === file.admission.callId)?.result?.file))).map(file => {
        const tool = state.tools.find(tool => tool.callId === file.admission.callId)!;
        const receipt = file.reconciled ?? tool.result?.file;
        return { runId, callId: tool.callId, ownerId: run.ownerId, projectId: run.projectId,
          root: file.admission.root, parent: file.admission.target.parent, path: file.admission.target.path,
          identity: receipt?.identity ?? file.admission.target.identity, source: file.admission.source,
          responsibility: file.admission.cleanup, ...(file.admission.ruleHash ? { ruleHash: file.admission.ruleHash } : {}), started: tool.started,
          state: receipt ? 'recorded' : ['file-create-conflict', 'file-create-denied'].includes(file.failureReason ?? tool.result?.errorClass ?? '') ? 'no_effect'
            : tool.started ? 'unknown' : 'not_started' };
      });
    });
    for (const row of physicalVersions(database)) {
      const registration = fileVersion(row);
      const { writeProof, ...replayed } = registration;
      const index = files.findIndex(f => f.runId === registration.runId && f.callId === registration.callId);
      if (index < 0) files.push(registration);
      else {
        const live = files[index]!;
        if (JSON.stringify(live) !== JSON.stringify(replayed)) {
          // A recovered request describes the snapshot-time prefix, not a new success.
          // Only its maintenance projection may use the independent later completion.
          const recovered = database.prepare(`SELECT 1 FROM request_runs r JOIN store_recovered_owners o
            ON o.kind=r.owner_kind AND o.owner_id=r.owner_id WHERE r.run_id=?`).get(row.run_id!);
          const opened = runs.get(registration.runId!)?.events[0];
          const response = runs.get(registration.runId!)?.events.find(e => e.kind === 'response' && e.calls.some(c => c.callId === live.callId));
          check(recovered && (live.state === 'not_started' || live.state === 'unknown') && opened?.kind === 'opened'
            && opened.files?.source.locator === writeProof.grantLocator && response?.kind === 'response'
            && response.source.locator === writeProof.responseLocator
            && (!live.identity || JSON.stringify(live.identity) === JSON.stringify(registration.identity))
            && JSON.stringify({ ...live, identity: registration.identity, started: true, state: 'recorded' }) === JSON.stringify(replayed),
          'file-cleanup-evidence-gap');
        }
        files[index] = registration;
      }
    }
    // A retained co-writer's historical success is not a live registration after an
    // approved physical cleanup. Unsettled writes still come from the live ledger.
    const registered = files.filter(f => f.state !== 'recorded' || f.writeProof);
    for (const row of database.prepare('SELECT * FROM project_rule_publications ORDER BY publication_id').all()) {
      registered.push({ ...JSON.parse(String(row.binding_json)), runId: null, callId: String(row.publication_id), ruleHash: String(row.rule_hash),
        memoryRefs: JSON.parse(String(row.memory_refs)), responsibility: 'host-project-resource', started: true, state: 'recorded' });
    }
    const restoredFiles = new Set<string>();
    for (const row of database.prepare("SELECT * FROM store_restores WHERE state IN ('prepared','complete') ORDER BY rowid DESC").all()) {
      const plan = database === this.#db ? this.#readRecoveryPlan(row) : readRecoveryPlanMetadata(row);
      for (const { source } of plan.snapshot.files) restoredFiles.add(source.identity.dev + ':' + source.identity.ino);
      for (const file of plan.controlledFiles) {
        // A displaced rule belongs to the recovery original, never to the current file.
        if (file.ruleHash && file.identity && restoredFiles.has(file.identity.dev + ':' + file.identity.ino)) continue;
        if (!registered.some(current => current.runId === file.runId && current.callId === file.callId)) registered.push(file);
      }
    }
    return registered;
  }
  #scanResiduals() {
    const observedAt = new Date().toISOString();
    const entries: { path: string; state: 'expected' | 'unexpected' | 'unknown'; observedAt: string; dev: string | null; ino: string | null; reason: string }[] = [];
    // These are the existing disposable adapter's carriers, not a cleanup allowlist.
    const sources = this.#controlledSourceOwners().map(({ source }) => ({ source_path: source.path,
      source_dev: source.identity.dev, source_ino: source.identity.ino }));
    const sourceNames = sources.map(row => basename(String(row.source_path)));
    const known = new Set(['sandbox.json', 'counting-receiver.jsonl', 'owner-info.jsonl', ...sourceNames, basename(this.#resources.store.path),
      `${basename(this.#resources.store.path)}-wal`, `${basename(this.#resources.store.path)}-shm`]);
    const snapshots = this.#db.prepare("SELECT * FROM store_snapshots WHERE state!='deleted'").all();
    const purge = this.#purgeContinuation();
    for (const cleanup of purge?.backups ?? []) snapshots.push({ directory: cleanup.directory.path,
      dev: cleanup.directory.identity.dev, ino: cleanup.directory.identity.ino });
    const recoveries = this.#db.prepare("SELECT * FROM store_restores WHERE state IN ('prepared','complete')").all().map(row => this.#readRecoveryPlan(row));
    const preparations = this.#db.prepare("SELECT * FROM store_restores WHERE state='preparing'").all().map(row => this.#readRecoveryPreparation(row));
    for (const preparation of preparations) if (preparation.original.identity) snapshots.push({
      directory: preparation.original.path, dev: preparation.original.identity.dev, ino: preparation.original.identity.ino });
    for (const recovery of recoveries) {
      if (this.#db.prepare('SELECT original_deleted FROM store_restores WHERE operation_id=?').get(recovery.operationId)!.original_deleted === 0) {
        snapshots.push({ directory: recovery.original.path, dev: recovery.original.identity.dev, ino: recovery.original.identity.ino });
      }
    }
    try {
      const names = readdirSync(this.#resources.root.path).sort();
      check(names.length <= 1024, 'residual-enumeration-limit');
      for (const path of names) {
        try {
          const stat = lstatSync(join(this.#resources.root.path, path), { bigint: true });
          const source = sources.find(row => basename(String(row.source_path)) === path);
          const identityMatches = !source || (source.source_dev === stat.dev.toString() && source.source_ino === stat.ino.toString());
          const snapshot = snapshots.find(row => basename(String(row.directory)) === path);
          if (snapshot?.snapshot_id) this.#snapshotFiles(snapshot);
          const purgeBackup = purge?.backups.find(item => basename(item.directory.path) === path);
          if (purgeBackup) check(inspectSnapshotFiles(purgeBackup.directory, purgeBackup.files.map(file => file.name))
            .every(file => JSON.stringify(file) === JSON.stringify(purgeBackup.files.find(expected => expected.name === file.name))), 'purge-backup-stale');
          const recovery = recoveries.find(plan => basename(plan.original.path) === path);
          if (snapshot && recovery) inspectSnapshotFiles(recovery.original, recoveryFileNames(recovery));
          const preparation = preparations.find(item => basename(item.original.path) === path);
          if (preparation) inspectSnapshotFiles({ path: preparation.original.path, identity: preparation.original.identity
            ?? { dev: stat.dev.toString(), ino: stat.ino.toString() } }, recoveryFileNames(preparation));
          const expected = preparation && !preparation.original.identity ? stat.isDirectory() && !stat.isSymbolicLink() : snapshot ? stat.isDirectory() && !stat.isSymbolicLink()
            && (snapshot.state === 'staging' && snapshot.dev === null && snapshot.ino === null
              || snapshot.dev === stat.dev.toString() && snapshot.ino === stat.ino.toString())
            : known.has(path) && identityMatches && stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n;
          entries.push({ path, state: expected ? 'expected' : 'unexpected', observedAt,
            dev: stat.dev.toString(), ino: stat.ino.toString(), reason: expected ? 'known-disposable-carrier' : 'unexplained-residual' });
        } catch {
          entries.push({ path, state: 'unknown', observedAt, dev: null, ino: null, reason: 'residual-inspection-evidence-gap' });
        }
      }
      for (const source of sourceNames) if (!names.includes(source)) entries.push({ path: source, state: 'unknown', observedAt,
        dev: null, ino: null, reason: 'registered-source-missing' });
    } catch {
      entries.push({ path: '.', state: 'unknown', observedAt, dev: null, ino: null, reason: 'residual-enumeration-evidence-gap' });
    }
    for (const file of this.#controlledFiles().filter(file => file.started && file.state !== 'no_effect')) {
      try {
        sameFile(file.root.path, file.root.identity);
        sameFile(file.parent.path, file.parent.identity);
        check(file.state === 'recorded' && file.identity, 'file-cleanup-evidence-gap');
        sameFile(file.path, file.identity);
        entries.push({ path: file.path, state: 'expected', observedAt, dev: file.identity.dev, ino: file.identity.ino,
          reason: 'registered-project-copy:host-project-resource' });
      } catch {
        entries.push({ path: file.path, state: 'unknown', observedAt, dev: file.identity?.dev ?? null, ino: file.identity?.ino ?? null,
          reason: 'project-copy-reconciliation-required' });
      }
    }
    for (const carrier of purge?.inventory ?? []) {
      try {
        const selection = purge!.carriers.find(item => item.file.path === carrier.file.path);
        if (selection?.role === 'project-output' && this.#purgeOutputClean(selection)) {
          entries.push({ path: carrier.file.path, state: 'expected', observedAt, dev: null, ino: null, reason: selection.ruleCleanup ? 'purge-project-rule-erased' : 'purge-output-absent' });
          continue;
        }
        const bytes = snapshotBytes(carrier.file);
        const index = purge!.carriers.findIndex(item => item.file.path === carrier.file.path);
        const work = [...purge!.sourceCleanup ?? [], ...purge!.hostCleanup ?? []].find(item => item.index === index);
        if (work) {
          inspectPurgeLines(purge!.carriers[index]!, work.plan, bytes);
          if (work.ack) check(sha256(bytes) === work.ack.hash, 'purge-source-postcondition-failed');
        } else if (selection?.ruleCleanup) inspectProjectRuleRanges(selection, bytes, purge!.outputStarted?.includes(index));
        else check(bytes.length === carrier.bytes && sha256(bytes) === carrier.hash, 'purge-carrier-stale');
        entries.push({ path: carrier.role === 'project-output' ? carrier.file.path : basename(carrier.file.path), state: 'expected', observedAt,
          dev: carrier.file.identity.dev, ino: carrier.file.identity.ino, reason: 'purge-continuation-carrier' });
      } catch {
        entries.push({ path: carrier.role === 'project-output' ? carrier.file.path : basename(carrier.file.path), state: 'unknown', observedAt,
          dev: carrier.file.identity.dev, ino: carrier.file.identity.ino, reason: 'purge-carrier-reconciliation-required' });
      }
    }
    const unique = new Map<string, (typeof entries)[number]>();
    for (const entry of entries) if (!unique.has(entry.path) || entry.state !== 'expected') unique.set(entry.path, entry);
    this.#db.prepare('DELETE FROM maintenance_residuals WHERE store_id=?').run(this.#storeId);
    const insert = this.#db.prepare('INSERT INTO maintenance_residuals VALUES (?,?,?,?,?,?,?)');
    for (const entry of unique.values()) insert.run(this.#storeId, entry.path, entry.state, observedAt, entry.dev, entry.ino, entry.reason);
    return [...unique.values()];
  }

  #assertNoPendingRestore(): void {
    check(!this.#db.prepare("SELECT 1 FROM store_restores WHERE state IN ('preparing','prepared')").get(), 'snapshot-recovery-in-progress');
  }

  #assertNoSnapshotCleanup(): void {
    check(!this.#db.prepare("SELECT 1 FROM store_snapshots WHERE cleanup IS NOT NULL UNION ALL SELECT 1 FROM store_restores WHERE cleanup IS NOT NULL LIMIT 1").get(), 'snapshot-cleanup-in-progress');
  }

  releaseMaintenance(coordinator: string): Fence {
    const released = this.#transaction(() => {
      const fence = this.#assertCoordinator(coordinator);
      check(fence.state === 'exclusive', 'maintenance-not-exclusive');
      this.#assertNoPendingRestore();
      if (!this.acquireMaintenance(coordinator).acquired) return null;
      return this.#reopenMaintenance();
    });
    // Commit the new blocked evidence even when release is rejected.
    check(released, 'maintenance-residuals-or-participants');
    return released;
  }

  cancelMaintenance(coordinator: string): Fence {
    return this.#transaction(() => {
      this.#assertCoordinator(coordinator);
      this.#assertNoPendingRestore();
      return this.#reopenMaintenance();
    });
  }

  #reopenMaintenance(purge = false): Fence {
    check(!this.#purgeContinuation(), 'purge-cleanup-incomplete');
    this.#assertNoSnapshotCleanup();
    this.#db.prepare(`UPDATE owner_fences SET state='open',epoch=epoch+1,coordinator=NULL,coordinator_pid=NULL,
      coordinator_incarnation=NULL,coordinator_started_at=NULL,coordinator_activity=NULL,
      coordinator_stream=CASE WHEN ? THEN NULL ELSE coordinator_stream END WHERE store_id=?`).run(purge ? 1 : 0, this.#storeId);
    return this.fence();
  }

  maintenanceStatus() {
    return this.#transaction(() => ({
      fence: this.fence(),
      controlledFiles: this.#controlledFiles(),
      coordinatorStream: this.fence().coordinator_stream ? this.#readStream(this.fence().coordinator_stream!) : null,
      streams: this.#db.prepare('SELECT stream_id FROM execution_streams WHERE store_id=? ORDER BY rowid').all(this.#storeId)
        .map(row => this.#readStream(String(row.stream_id))),
      residuals: this.#db.prepare('SELECT * FROM maintenance_residuals WHERE store_id=? ORDER BY path').all(this.#storeId)
        .map(row => ({ path: String(row.path), state: String(row.state), observedAt: String(row.observed_at),
          dev: row.dev === null ? null : String(row.dev), ino: row.ino === null ? null : String(row.ino), reason: String(row.reason) })),
      activities: this.#db.prepare('SELECT * FROM owner_activities WHERE store_id=? ORDER BY rowid').all(this.#storeId)
        .map(row => ({ id: String(row.id), pid: row.pid === null ? null : Number(row.pid), incarnation: row.incarnation === null ? null : String(row.incarnation),
          parentId: row.parent_id === null ? null : String(row.parent_id),
          launchPid: row.launch_pid === null ? null : Number(row.launch_pid), startedAt: row.started_at === null ? null : String(row.started_at),
          epoch: Number(row.epoch), streamId: String(row.stream_id), owner: this.#readStream(String(row.stream_id)),
          stop: row.stop_state === null ? null : { state: String(row.stop_state), observedAt: String(row.stop_observed_at), method: String(row.stop_method) },
          root: { path: String(row.root_path), identity: { dev: String(row.root_dev), ino: String(row.root_ino) } } })),
    }));
  }

  diagnostics(): { sqlite: string; journalMode: unknown; synchronous: unknown; foreignKeys: unknown; busyTimeout: unknown } {
    return {
      sqlite: String(this.#db.prepare('SELECT sqlite_version() AS version').get()!.version),
      journalMode: this.#db.prepare('PRAGMA journal_mode').get()!.journal_mode,
      synchronous: this.#db.prepare('PRAGMA synchronous').get()!.synchronous,
      foreignKeys: this.#db.prepare('PRAGMA foreign_keys').get()!.foreign_keys,
      busyTimeout: this.#db.prepare('PRAGMA busy_timeout').get()!.timeout,
    };
  }
  close(): void { this.#db.close(); }
}

export function assertProposedMemory(value: unknown): asserts value is ProposedMemory {
  const proposal = value as ProposedMemory;
  check(proposal && Object.keys(proposal).every(key => ['type','content','appliesTo','validFrom','validUntil'].includes(key))
    && ['fact','preference','decision','insight','episode'].includes(proposal.type)
    && typeof proposal.content === 'string' && proposal.content.trim().length > 0 && Buffer.byteLength(proposal.content) <= 65536
    && (proposal.appliesTo === undefined || Array.isArray(proposal.appliesTo) && proposal.appliesTo.length <= 16
      && proposal.appliesTo.every(value => typeof value === 'string' && Buffer.byteLength(value) <= 256 && parseMemoryCondition(value))
      && new Set(proposal.appliesTo).size === proposal.appliesTo.length)
    && [proposal.validFrom, proposal.validUntil].every(value => value === undefined || typeof value === 'string'), 'invalid-capture-proposal');
  memoryValidity(proposal);
}

function memoryValidity(options: Pick<MemoryCaptureOptions, 'validFrom' | 'validUntil'>) {
  const validFrom = options.validFrom ?? null, validUntil = options.validUntil ?? null;
  for (const value of [validFrom, validUntil]) if (value !== null) {
    check(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
      && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value, 'invalid-memory-validity');
  }
  check(!validFrom || !validUntil || validFrom < validUntil, 'invalid-memory-validity');
  return { validFrom, validUntil };
}

function memoryTemporalStatus(record: Pick<MemoryRecord, 'validFrom' | 'validUntil'>, now: number): 'not-yet-valid' | 'expired' | null {
  return record.validFrom && now < Date.parse(record.validFrom) ? 'not-yet-valid'
    : record.validUntil && now >= Date.parse(record.validUntil) ? 'expired' : null;
}

function memoryProjectionExposure(record: MemoryRecord): 'normal' | 'status_only' | null {
  if (record.lifecycle !== 'active' || !record.scope.resolved
    || !['verified','stale','conflicted'].includes(record.verification)) return null;
  return record.verification === 'verified' && !record.conflictSetId ? 'normal' : 'status_only';
}

function validSearchTarget(value: unknown, required = false): value is SearchTarget {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && (!required || Object.keys(value).length > 0)
    && Object.keys(value).every(key => ['agent','platform','component'].includes(key))
    && Object.values(value).every(item => typeof item === 'string' && item.length > 0 && Buffer.byteLength(item) <= 128));
}

function validDiscoveryTargets(targets: Record<string, SearchTarget>, projectIds: readonly string[]): boolean {
  return Boolean(targets && typeof targets === 'object' && !Array.isArray(targets)
    && Object.entries(targets).every(([projectId, target]) => projectIds.includes(projectId) && validSearchTarget(target, true)));
}

function parseMemoryCondition(condition: string): { kind: keyof SearchTarget; value: string } | null {
  const parts = condition.split(':');
  if (parts.length === 1 && /^[^:\s]+$/u.test(condition)) {
    return { kind: ['win32','linux','darwin'].includes(condition) ? 'platform' : 'agent', value: condition };
  }
  if (parts.length === 2 && ['agent','platform','component'].includes(parts[0]!)
    && /^[^:\s]+$/u.test(parts[1]!)) return { kind: parts[0] as keyof SearchTarget, value: parts[1]! };
  return null;
}

function canonicalMemoryConditions(conditions: readonly string[]): string[] {
  return [...new Set(conditions.map(value => {
    const condition = parseMemoryCondition(value)!;
    return `${condition.kind}:${condition.value}`;
  }))].sort();
}

function laterFactPeriod(candidate: Pick<MemoryRecord, 'type' | 'validFrom'>, previous: MemoryRecord): boolean {
  return candidate.type === 'fact' && previous.type === 'fact' && candidate.validFrom !== null
    && previous.validUntil !== null && previous.validUntil <= candidate.validFrom;
}

function memoryPeriodsOverlap(left: Pick<MemoryRecord, 'validFrom' | 'validUntil'>, right: Pick<MemoryRecord, 'validFrom' | 'validUntil'>): boolean {
  return !(left.validUntil && right.validFrom && left.validUntil <= right.validFrom)
    && !(right.validUntil && left.validFrom && right.validUntil <= left.validFrom);
}

function memoryApplicabilityOverlaps(left: readonly string[], right: readonly string[]): boolean {
  const values = new Map<string, string>();
  for (const value of [...left, ...right]) {
    const condition = parseMemoryCondition(value)!;
    if (values.has(condition.kind) && values.get(condition.kind) !== condition.value) return false;
    values.set(condition.kind, condition.value);
  }
  return true;
}

function memoryApplicability(conditions: readonly string[], target: SearchTarget):
  'applicable' | 'needs-verification' | 'inapplicable' {
  let unknown = false;
  for (const condition of conditions) {
    const parsed = parseMemoryCondition(condition);
    if (!parsed) return 'inapplicable';
    const actual = target[parsed.kind];
    if (actual === undefined) unknown = true;
    else if (actual !== parsed.value) return 'inapplicable';
  }
  return unknown ? 'needs-verification' : 'applicable';
}

function searchRuns(value: string): { text: string; kind: 'han' | 'latin' }[] {
  const runs: { text: string; kind: 'han' | 'latin' }[] = [];
  let previousKind: 'han' | 'latin' | null = null;
  for (const char of value.normalize('NFKC').toLowerCase()) {
    const kind = /\p{Script=Han}/u.test(char) ? 'han' : /[\p{L}\p{N}]/u.test(char) ? 'latin' : null;
    if (!kind) { previousKind = null; continue; }
    const previous = runs[runs.length - 1];
    if (previous && previousKind === kind) previous.text += char;
    else runs.push({ text: char, kind });
    previousKind = kind;
  }
  return runs;
}

const SEARCH_CANDIDATE_LIMIT = 256;

function singleHanLiteral(query: string, mode: SearchRequest['mode']): string | undefined {
  if (mode === undefined) return undefined;
  check(mode === 'single-han', 'invalid-search-mode');
  const literal = query.trim().normalize('NFKC');
  check(/^\p{Script=Han}$/u.test(literal), 'invalid-single-han-query');
  return literal;
}

function searchGroups(value: string): { text: string; kind: 'han' | 'latin' }[] {
  return searchRuns(value).filter(run => Array.from(run.text).length >= 2 || /^\p{N}$/u.test(run.text));
}

function searchTerms(value: string): string[] {
  return [...new Set(searchGroups(value).flatMap(group => group.kind === 'han'
    ? Array.from(group.text).slice(0, -1).map((char, index) => char + Array.from(group.text)[index + 1]) : [group.text]))];
}

function numericContextMatches(groups: { text: string; kind: 'han' | 'latin' }[], words: string[]): boolean {
  return groups.every((group, index) => {
    if (!/\p{N}/u.test(group.text)) return true;
    if (!words.includes(group.text)) return false;
    const previous = groups[index - 1];
    const next = groups[index + 1];
    const left = previous?.kind === 'latin' && !/\p{N}/u.test(previous.text) ? previous.text : null;
    const right = next?.kind === 'latin' && !/\p{N}/u.test(next.text) ? next.text : null;
    if (left || right) {
      return words.some((word, position) => word === group.text
        && (!left || words[position - 1] === left) && (!right || words[position + 1] === right));
    }
    return true;
  });
}

function sourceUnitLocator(kind: SourceSearchHit['kind'], unitId: string, version: number): string {
  return kind === 'proposal' ? `proposal@1/${unitId}/${version}` : `source-unit@1/${unitId}`;
}

function indexedMemoryText(content: string): string {
  return `${normalizeSearchText(content)} ${cjkBigrams(content)}`.trim();
}
function normalizeSearchText(value: string): string {
  return searchRuns(value).map(run => run.text).join(' ');
}
function cjkBigrams(value: string): string {
  return searchRuns(value).filter(run => run.kind === 'han').flatMap(run => {
    const chars = Array.from(run.text);
    return chars.slice(0, -1).map((char, index) => `${char}${chars[index + 1]}`);
  }).join(' ');
}

function processAbsent(pid: number): boolean {
  check(Number.isSafeInteger(pid) && pid > 0, 'invalid-process-identity');
  try { process.kill(pid, 0); return false; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
    throw new Error('process-exit-evidence-gap', { cause: error });
  }
}
