import { relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { check, sameBinding, sha256, sourceEventId } from '../contracts.ts';
import type { SourceAck } from '../contracts.ts';
import { captureToolEventId } from './request-ledger.ts';
import { recoveryOwnerKey, recoveryReadKey, recoverySessionDigest } from './snapshot-recovery.ts';
import type { BoundFile, BoundSource, MemoryRecord, SourceSearchHit, SourceUnitExcerpt } from './probe-store.ts';
import type { ControlledFile, FilePresentation, FileReceipt } from '../context/file-contract.ts';
import { checkFileReadDelivery, fileVersion, writeInterval } from './file-provenance.ts';
import type { InstructionSnapshot } from '../context/guidance-session.ts';
import type { SnapshotCleanupManifest } from './snapshots.ts';
import { parseAnalysisArtifact } from '../context/analysis-artifacts.ts';
import { parseCorrectionCommand } from '../context/memory-correction.ts';
import { inspectPurgeJson, type PurgeJsonNode } from './purge-json.ts';

// Implemented database carriers participating in logical purge.
export const PURGE_DATABASE_INVENTORY = {
  control: ['purge_receipts', 'intent_tasks', 'schema_meta', 'owner_fences', 'maintenance_residuals', 'owner_activities', 'sessions', 'projects',
    'project_resources', 'workspaces', 'workspace_projects', 'memory_scopes', 'source_projection_health',
    'store_recovery_events', 'store_recovery_sessions', 'store_recovery_reads', 'store_recovered_owners', 'store_recovery_owner_seals', 'store_owner_issues', 'execution_streams', 'execution_events', 'controlled_file_writes', 'file_versions', 'file_version_reads'],
  content: ['owner_policies', 'project_rule_publications', 'session_project_bindings', 'intent_events', 'intent_heads', 'memory_discovery_grants', 'memory_discovery_projects',
    'memory_discovery_targets', 'request_source_grants', 'request_assembly_memories', 'request_assembly_contexts', 'request_assembly_sources', 'source_query_receipts', 'memory_records', 'memory_revisions', 'memory_applicability',
    'capture_scope_sources', 'capture_scope_resolutions', 'capture_jobs', 'capture_job_sources', 'compartments', 'capture_work_sources', 'capture_work', 'provenance_refs', 'memory_heads', 'comparison_peers', 'memory_events',
    'host_presentations', 'presentation_targets', 'pending_operations', 'host_operation_delivery', 'activation_batches',
    'projection_jobs', 'host_info_batches', 'source_appends', 'source_units', 'source_projection_jobs', 'search_documents',
    'search_projection_jobs', 'feedback_events', 'verification_runs', 'conflict_sets', 'conflict_members',
    'evolution_proposals', 'verification_evidence', 'verification_source_units', 'proposal_evidence', 'proposal_source_units'],
  ledger: ['request_runs', 'request_events', 'request_assemblies', 'request_attempts'],
  backup: ['store_snapshots', 'store_restores'],
} as const;

const identities: Record<string, readonly string[]> = {
  project_rule_publications: ['publication_id'], intent_events: ['event_id'], intent_heads: [],
  memory_discovery_grants: ['grant_id'], memory_discovery_projects: [], memory_discovery_targets: [],
  request_source_grants: ['event_id'], request_assembly_memories: ['assembly_id'], request_assembly_contexts: [], request_assembly_sources: [], source_query_receipts: ['query_id'], memory_records: ['record_id'],
  memory_revisions: ['record_id', 'revision_id'], memory_applicability: [], capture_jobs: ['job_id'], capture_job_sources: ['job_id'],
  capture_scope_sources: ['job_id'], capture_scope_resolutions: ['job_id'], compartments: ['job_id'], capture_work_sources: ['job_id'], capture_work: ['job_id'], provenance_refs: ['ref_id'], memory_heads: ['record_id'],
  memory_events: ['event_id', 'record_id'], comparison_peers: [], host_presentations: ['presentation_id', 'operation_id', 'token'],
  presentation_targets: ['presentation_id', 'update_event_id'], pending_operations: ['operation_id'],
  host_operation_delivery: ['operation_id', 'summary_event_id'], activation_batches: ['batch_id'],
  projection_jobs: ['job_id'], host_info_batches: ['batch_id', 'entry_id'], source_units: ['unit_id'],
  source_projection_jobs: ['job_id'], search_documents: ['unit_id'], search_projection_jobs: [],
  feedback_events: ['feedback_id'], verification_runs: ['run_id', 'record_id'], conflict_sets: ['conflict_set_id'],
  conflict_members: ['conflict_set_id'], evolution_proposals: ['proposal_id'], verification_evidence: ['run_id'], verification_source_units: ['run_id'],
  proposal_evidence: ['proposal_id'], proposal_source_units: ['proposal_id'],
  request_runs: ['run_id'], request_events: ['event_id', 'run_id'], request_assemblies: ['assembly_id', 'run_id'],
  request_attempts: ['attempt_id', 'run_id'],
};

type Row = Record<string, SQLInputValue>;
type InterruptedTool = { producer: 'agent' | 'capture'; declaration: string; name: string; success: boolean; modelResult: string; source: SourceAck };
export interface PurgeCarrierEntry { id: string; value: unknown; hash: string; source?: SourceAck; content?: string }
export interface PurgeCarrier {
  role: 'source' | 'owner-info' | 'receiver' | 'project-output'; file: BoundFile; hash: string; bytes: number;
  entries: PurgeCarrierEntry[]; output?: Pick<ControlledFile, 'root' | 'parent'>;
}
export interface PurgeCarrierSelection {
  role: PurgeCarrier['role']; file: BoundFile; hash: string; bytes: number; entries: { id: string; hash: string }[];
  output?: Pick<ControlledFile, 'root' | 'parent'>;
  ruleCleanup?: PurgeLinePlan;
}
export interface PurgeManifest {
  schema: 'purge-manifest@1'; recordId: string; records: MemoryRecord[];
  database: { table: string; count: number; rows: { rowid: number; hash: string; action: 'delete' | 'redact-ledger' | 'rotate-attempt' | 'redact-and-rotate-attempt' | 'detach-batch' | 'narrow-recovery-reads' | 'seal-recovery-owners' | 'purge-task-content' | 'redact-stream' | 'rotate-owner' | 'retain-owner-receipt' }[] }[];
  inventory: { tables: string[]; sources: BoundSource[]; carriers: { role: PurgeCarrier['role']; file: BoundFile; hash: string; bytes: number }[] };
  carriers: PurgeCarrierSelection[]; backups: SnapshotCleanupManifest[];
  ownerPolicyVersions?: { ownerId: string; storeId: string; version: number; contentHash: string }[];
  residuals: string[]; consequences: string[];
}
export interface PurgeInput { readonly id: string }
export interface PurgeReceipt { schema: 'purge/logical-commit@1'; operationId: string; status: 'logical-commit' }
export interface PurgeIncomplete {
  schema: 'purge/cleanup-incomplete@1'; operationId: string; receiptId: string; status: 'incomplete';
  stage: 'source' | 'host' | 'output' | 'backup' | 'prepare-sqlite' | 'sqlite-maintenance';
}
export interface PurgeCompletion {
  status: 'controlled-complete'; operationId: string; cleanup: 'complete'; failures: PurgeIncomplete[];
  receipt: { schema: 'purge/controlled-complete@1'; operationId: string; status: 'controlled-complete'; storeId: string; epoch: number };
}
export interface PurgeContinuation {
  schema: 'purge-continuation@1'; operationId: string; phase: 'external-cleanup' | 'sqlite-maintenance';
  carriers: PurgeCarrierSelection[]; backups: SnapshotCleanupManifest[];
  inventory: PurgeManifest['inventory']['carriers']; sources: BoundSource[];
  sourceCleanup?: PurgeLineWork[]; hostCleanup?: PurgeLineWork[]; backupCleanup?: number[]; outputCleanup?: number[]; outputStarted?: number[];
}
interface PurgeLineWork { index: number; plan: PurgeLinePlan; ack: PurgeLineAck | null }
export interface PurgeLinePlan { ranges: { offset: number; bytes: number }[]; afterHash: string }
export interface PurgeLineAck { hash: string; bytes: number }
export interface PurgeLineOwner {
  preparePurge(selection: PurgeCarrierSelection): PurgeLinePlan;
  purge(selection: PurgeCarrierSelection, plan: PurgeLinePlan): PurgeLineAck;
}

/** Verify the frozen ranges and the untouched bytes, accepting already-erased entries after a crash. */
export function inspectPurgeLines(selection: PurgeCarrierSelection, plan: PurgeLinePlan, bytes: Uint8Array): Buffer {
  check(['source', 'owner-info', 'receiver'].includes(selection.role) && bytes.length === selection.bytes && plan.ranges.length === selection.entries.length,
    'purge-source-evidence-gap');
  const result = Buffer.from(bytes);
  let end = 0;
  for (const [index, range] of plan.ranges.entries()) {
    check(Number.isSafeInteger(range.offset) && Number.isSafeInteger(range.bytes) && range.bytes > 0
      && range.offset > end && range.offset + range.bytes < result.length
      && result[range.offset - 1] === 10 && result[range.offset + range.bytes] === 10, 'purge-source-range-mismatch');
    end = range.offset + range.bytes;
    const line = result.subarray(range.offset, end);
    check(sha256(line) === selection.entries[index]!.hash || line.every(byte => byte === 32), 'purge-source-entry-changed');
    result.fill(32, range.offset, end);
  }
  check(sha256(result) === plan.afterHash, 'purge-source-carrier-changed');
  return result;
}
/** After the durable start checkpoint, resume only the frozen ranges; all other bytes still match. */
export function inspectProjectRuleRanges(selection: PurgeCarrierSelection, bytes: Uint8Array, started = false): Buffer {
  const plan = selection.ruleCleanup;
  check(selection.role === 'project-output' && plan && bytes.length === selection.bytes
    && plan.ranges.length > 0 && plan.ranges.length === selection.entries.length, 'purge-project-rule-range-mismatch');
  const after = Buffer.from(bytes);
  for (const [i, { offset, bytes: length }] of plan.ranges.entries()) {
    check(Number.isSafeInteger(offset) && Number.isSafeInteger(length) && offset >= 0 && length > 0
      && offset + length <= after.length && (!offset || after[offset - 1] === 10)
      && (offset + length === after.length || [10, 13].includes(after[offset + length]!)), 'purge-project-rule-range-mismatch');
    const entry = selection.entries[i]!, line = after.subarray(offset, offset + length);
    check(started || line.every(b => b === 32) || sha256(entry.id + ':' + sha256(line)) === entry.hash, 'purge-project-output-changed');
    line.fill(32);
  }
  check(sha256(after) === plan.afterHash, 'purge-project-output-changed');
  return after;
}
export interface PurgePresentation {
  operationId: string; token: string; nonce: string; phrase: string; manifest: PurgeManifest; digest: string;
}
export interface PurgePlan {
  recoveryUpdates: { table: 'store_recovery_sessions' | 'store_recovery_events'; row: Row; value: string }[];
  manifest: PurgeManifest; selected: Map<string, Row[]>; detachBatches: Row[]; rotateAttempts: string[]; tokens: Set<string>; qualifiedSources: Map<string, SourceAck[]>; digest: string;
  policyCopyMarkers: string[]; policyRecordIds: string[]; evidence: ArchiveEvidence; affectedRequests: RequestReferences;
}

function resolveQualifiedSource(value: unknown, sources: SourceAck[]): SourceAck | undefined {
  const pending: unknown[] = [value], seen = new Set<unknown>(), found = new Set<SourceAck>();
  while (pending.length) {
    const next = pending.pop();
    if (seen.has(next)) continue;
    seen.add(next);
    if (typeof next === 'string') {
      try { pending.push(JSON.parse(next)); } catch { /* A field may contain ordinary text. */ }
    } else if (next && typeof next === 'object') {
      const object = next as Partial<SourceAck>;
      if (object.schema === 'cli-source-ack@1') {
        const source = sources.find(source => ['schema', 'status', 'eventId', 'locator', 'hash', 'contentHash', 'byteLength']
          .every(key => object[key as keyof SourceAck] === source[key as keyof SourceAck])
          && object.binding && sameBinding(object.binding, source.binding));
        if (source) found.add(source);
      } else pending.push(...Object.values(next));
    }
  }
  return found.size === 1 ? [...found][0] : undefined;
}

/** Structured equality, including object keys and nested serialized payloads. */
export function purgeValues(value: unknown, qualifiedSources = new Map<string, SourceAck[]>()): string[] {
  return dependencyValues(value, qualifiedSources);
}

interface ArchiveEvidence { sources: Map<string, SourceAck[]>; bodies: Map<string, string> }

// A verified projection points to one source. Its projected bytes and digest
// do not identify other owners, even if they match a different revision exactly.
function projectionFields(obj: Record<string, unknown>, evidence: ArchiveEvidence) {
  const fields = new Set<string>(), locators = new Set<string>();
  const source = exactSource(obj.source, evidence.sources);
  if (source && typeof obj.content === 'string' && sha256(obj.content) === source.contentHash) {
    locators.add(source.locator); fields.add('source'); fields.add('content');
  }
  const ref = exactSource(obj.ref, evidence.sources);
  const raw = ref && evidence.bodies.get(ref.locator);
  if (ref && typeof raw === 'string' && typeof obj.offset === 'number' && typeof obj.end === 'number' && typeof obj.text === 'string') {
    const points = Array.from(raw);
    if (Number.isSafeInteger(obj.offset) && Number.isSafeInteger(obj.end) && obj.offset >= 0 && obj.end >= obj.offset
      && obj.end <= points.length && obj.total === points.length && obj.truncated === (obj.offset > 0 || obj.end < points.length)
      && obj.text === points.slice(obj.offset, obj.end).join('') && obj.excerptHash === sha256(obj.text)) {
      locators.add(ref.locator); fields.add('ref'); fields.add('text'); fields.add('excerptHash');
    }
  }
  return { fields, locators };
}

function dependencyValues(value: unknown, qualifiedSources: Map<string, SourceAck[]>, evidence?: ArchiveEvidence): string[] {
  const values = new Set<string>(), seen = new Set<object>(), pending: unknown[] = [value];
  while (pending.length) {
    const next = pending.pop();
    if (typeof next === 'string') {
      if (values.has(next)) continue;
      values.add(next);
      if (/^\s*[\[{"]/u.test(next)) {
        try {
          const parsed = JSON.parse(next); pending.push(parsed);
          if (parsed && typeof parsed === 'object' && compactPolicyJson(next) !== JSON.stringify(parsed)) {
            const nodes = [inspectPurgeJson(next)];
            while (nodes.length) {
              const node = nodes.pop()!;
              if (!node.uniqueKeys) for (const [key, child] of node.members!) {
                pending.push(key, child.value); nodes.push(child);
              }
            }
          }
        } catch { /* Free text may start with a bracket; canonical JSON columns are checked by the planner. */ }
      } else {
        const rule = /^设为项目规则[：:]([^\r\n]+)$/u.exec(next)?.[1]?.trim();
        if (rule) values.add('published-rule:' + sha256(rule));
        const command = parseCorrectionCommand(next);
        if (command) pending.push(command);
        const purge = /^purge ([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/u.exec(next);
        if (purge) pending.push({ recordId: purge[1] });
        const artifact = parseAnalysisArtifact(next);
        if (artifact) pending.push(artifact.header);
      }
    } else if (next && typeof next === 'object' && !seen.has(next)) {
      seen.add(next);
      const objectValue = next as Record<string, unknown>;
      const projection = evidence && projectionFields(objectValue, evidence);
      for (const locator of projection?.locators ?? []) values.add(locator);
      const rulesText = objectValue.kind === 'agents' && objectValue.scope && typeof objectValue.text === 'string' ? objectValue.text
        : objectValue.kind === 'file-presentation' && typeof objectValue.path === 'string' && /(?:^|[\\/])agents\.md$/iu.test(objectValue.path) ? objectValue.content
        : (objectValue.name === 'file.write' || objectValue.name === 'file_write') && typeof objectValue.arguments === 'object'
          && /(?:^|[\\/])agents\.md$/iu.test(String((objectValue.arguments as Record<string, unknown>)?.path))
          ? (objectValue.arguments as Record<string, unknown>).content : null;
      if (typeof rulesText === 'string') for (const line of rulesText.split(/\r?\n/u)) if (line.trim()) values.add('published-rule:' + sha256(line));
      for (const [key, child] of Object.entries(next)) {
        if (projection?.fields.has(key)) continue;
        const object = next as Record<string, unknown>, sources = typeof child === 'string' ? qualifiedSources.get(child) : undefined;
        const intentKey = key === 'input_event_id' || key === 'goal_input_event_id';
        const source = !sources ? undefined : intentKey && typeof object.snapshot === 'string'
          ? resolveQualifiedSource(JSON.parse(object.snapshot)[key === 'input_event_id' ? 'input' : 'goalInput'], sources)
          : key === 'eventId' && object.schema === 'cli-source-ack@1'
          ? resolveQualifiedSource(object, sources) : key === 'source_event_id' || key === 'task_input_event_id'
            ? sources.find(source => source.binding.sessionId === object.source_owner)
              ?? resolveQualifiedSource(object.source_json ?? object.payload, sources) : undefined;
        if (sources && (intentKey || key === 'source_event_id' || key === 'task_input_event_id' || key === 'eventId' && object.schema === 'cli-source-ack@1'))
          check(source, 'purge-unqualified-source-reference');
        if (source) { pending.push(key, source.locator); continue; }
        pending.push(key, child);
      }
    }
  }
  return [...values];
}

function sourceValues(value: unknown, qualifiedSources: Map<string, SourceAck[]>): string[] {
  const result = new Set<string>(), seen = new Set<object>(), pending: unknown[] = [value];
  while (pending.length) {
    let next = pending.pop();
    if (typeof next === 'string' && /^\s*[\[{]/u.test(next)) {
      try { next = JSON.parse(next); } catch { continue; }
    }
    if (!next || typeof next !== 'object' || seen.has(next)) continue;
    seen.add(next);
    const object = next as Record<string, unknown>;
    if (object.schema === 'cli-source-ack@1') {
      for (const key of ['eventId', 'locator', 'hash', 'contentHash']) {
        check(typeof object[key] === 'string', 'purge-source-evidence-gap');
        if (key !== 'eventId' || !qualifiedSources.has(object[key] as string)) result.add(object[key] as string);
      }
    }
    for (const child of Object.values(object)) pending.push(child);
  }
  return [...result];
}

// Keep typed source identities intact when checking text embedded in policies.
// In particular a locator can contain an unrelated record UUID as its event ID.
function compactPolicyJson(body: string): string {
  return body.replace(/"(?:\\.|[^"\\])*"|\s+/gu, token => token.startsWith('"') ? token : '');
}

function policyIdentity(owner: unknown, store: unknown, version: unknown, hash: unknown): string | undefined {
  if (typeof owner === 'string' && typeof store === 'string' && Number.isSafeInteger(version) && typeof hash === 'string')
    return JSON.stringify([owner, store, version, hash]);
  return undefined;
}

function exactSource(value: unknown, knownSources: Map<string, SourceAck[]>) {
  if (!value || typeof value !== 'object') return undefined;
  const ack = value as Partial<SourceAck>;
  if (ack.schema !== 'cli-source-ack@1' || typeof ack.eventId !== 'string' || Object.keys(ack).length !== 8
    || !ack.binding || Object.keys(ack.binding).length !== 5) return undefined;
  return resolveQualifiedSource(ack, knownSources.get(ack.eventId) ?? []);
}

function copyReferences(body: unknown, knownSources: Map<string, SourceAck[]>, evidence?: ArchiveEvidence, collectSubtrees = false) {
  type Part = { value: unknown; node?: PurgeJsonNode };
  const texts: string[] = [], literals = new Set<string>(), seenStrings = new Set<string>(), pending: Part[] = [{ value: body }];
  const policyRefs = new Set<string>(), payloadRefs = new Set<string>(), assemblyRefs = new Set<string>(), subtrees = new Set<string>();
  while (pending.length) {
    const { value, node } = pending.pop()!;
    if (typeof value === 'string') {
      if (seenStrings.has(value)) continue;
      seenStrings.add(value); literals.add(value);
      if (/^\s*[\[{"]/u.test(value)) {
        try {
          const parsed: unknown = JSON.parse(value);
          if (parsed && typeof parsed === 'object' && (collectSubtrees || compactPolicyJson(value) !== JSON.stringify(parsed))) {
            const root = inspectPurgeJson(value); pending.push({ value: root.value, node: root });
          } else pending.push({ value: parsed });
          continue;
        } catch { /* Ordinary policy text. */ }
      }
      texts.push(value);
    } else if (value && typeof value === 'object') {
      const unambiguous = node?.uniqueKeys !== false;
      if (unambiguous && exactSource(value, knownSources)) continue;
      const obj = value as Record<string, unknown>;
      const identity = policyIdentity(obj.ownerId, obj.storeId, obj.version, obj.contentHash);
      if (identity) policyRefs.add(identity);
      if (node && collectSubtrees) subtrees.add(node.shape);
      const projection = unambiguous && evidence ? projectionFields(obj, evidence) : undefined;
      const visit = (key: string, child: Part) => {
        if (typeof child.value === 'string') {
          if (key === 'payloadHash' || key === 'payload_hash') payloadRefs.add(child.value);
          if (key === 'assemblyId' || key === 'assembly_id') assemblyRefs.add(child.value);
        }
        texts.push(key); literals.add(key);
        if (!projection?.fields.has(key)) pending.push(child);
      };
      if (node?.members) for (const [key, child] of node.members) visit(key, { value: child.value, node: child });
      else for (const [key, child] of Object.entries(value)) visit(key, { value: child });
    }
  }
  return { texts, literals: [...literals], policyRefs, payloadRefs, assemblyRefs, subtrees };
}

function structuredBody(body: string): string | undefined {
  if (!/^\s*[\[{]/u.test(body)) return undefined;
  try { JSON.parse(body); } catch { return undefined; }
  return inspectPurgeJson(body).shape;
}

function policyContainsCopy(values: ReturnType<typeof copyReferences>, ids: string[], markers: string[]) {
  return values.texts.some(value => ids.some(id => value.includes(id)) || markers.some(marker => value.includes(marker)))
    || values.literals.some(value => markers.includes(value))
    || markers.some(marker => {
      const shape = structuredBody(marker);
      return shape !== undefined && values.subtrees.has(shape);
    });
}

// A policy is independently published. Only a whole, identifiable memory copy can
// enter the approved deletion manifest; a shared phrase is not ownership evidence.
function isTargetPolicyCopy(body: string, revisions: Row[], snapshots: Set<string>): boolean {
  let value: unknown;
  try { value = JSON.parse(body); } catch { return false; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const copy = value as Record<string, unknown>;
  // Reject ambiguous encodings (notably duplicate keys discarded by JSON.parse).
  if (compactPolicyJson(body) !== JSON.stringify(copy)) return false;
  if (copy.schema === 'memory-record@1') {
    const { hash, ...record } = copy;
    const bytes = JSON.stringify(record);
    return snapshots.has(bytes) && (hash === undefined || hash === sha256(bytes));
  }
  return Object.keys(copy).every(key => ['recordId', 'content', 'revisionId', 'contentHash'].includes(key))
    && revisions.some(r => r.record_id === copy.recordId && r.content === copy.content && (copy.revisionId === undefined || copy.revisionId === r.revision_id)
      && (copy.contentHash === undefined || copy.contentHash === r.content_hash));
}

interface RequestReferences { payloadRefs: Set<string>; assemblyRefs: Set<string> }

function intersects(left: Set<string>, right: Set<string>): boolean {
  for (const value of left) if (right.has(value)) return true;
  return false;
}

function citesRequest(refs: RequestReferences, requests: RequestReferences): boolean {
  return intersects(refs.payloadRefs, requests.payloadRefs) || intersects(refs.assemblyRefs, requests.assemblyRefs);
}

interface Publication { ref: SourceAck; project: string | null; offset: number; version: number; kind: SourceSearchHit['kind']; locator: string; hash: string; text: string; preview: string }

function affectedPublications(rows: Map<string, Row[]>, evidence: ArchiveEvidence, locators: Set<string>) {
  const published = new Map<string, Publication>();
  for (const row of rows.get('source_units')!) {
    const unit = JSON.parse(String(row.payload));
    const ref = exactSource(unit.ref, evidence.sources), approval = exactSource(unit.approval, evidence.sources);
    if (!ref || !approval || !locators.has(ref.locator) && !locators.has(approval.locator) && !published.has(unit.supersedes)) continue;
    const raw = evidence.bodies.get(ref.locator);
    check(raw !== undefined, 'purge-source-evidence-gap');
    const text = Array.from(raw).slice(unit.offset, unit.offset + unit.length).join('');
    check(sha256(text) === row.content_hash, 'purge-source-evidence-gap');
    published.set(unit.unitId, { ref, project: unit.projectId, offset: unit.offset, version: unit.version, kind: unit.kind, locator: `source-unit@1/${unit.unitId}`,
      hash: unit.contentHash, text, preview: Array.from(text).slice(0,128).join('') });
  }
  for (const row of rows.get('evolution_proposals')!) {
    const text = String(row.payload), proposal = JSON.parse(text);
    const usesSource = [proposal.input, ...proposal.evidenceRefs].some(value => {
      const ref = exactSource(value, evidence.sources); return ref && locators.has(ref.locator);
    });
    if (!usesSource && !proposal.sourceUnits?.some((id: string) => published.has(id)) && !published.has(proposal.supersedes)) continue;
    const ref = exactSource(proposal.input, evidence.sources);
    check(ref && proposal.proposalId === row.proposal_id && proposal.version === row.version && sha256(text) === row.payload_hash, 'purge-source-evidence-gap');
    published.set(proposal.proposalId, { ref, project: proposal.scope.kind === 'project' ? proposal.scope.id : null, offset: 0, version: proposal.version,
      kind: 'proposal', locator: `proposal@1/${proposal.proposalId}/${proposal.version}`, hash: String(row.payload_hash), text,
      preview: Array.from(String(proposal.expectedChange)).slice(0,128).join('') });
  }
  return published;
}

// Only a declared source tool can establish this production edge.
function returnedTargetSource(name: string, modelResult: string, evidence: ArchiveEvidence, locators: Set<string>, published: Map<string, Publication>,
  reader: SourceAck, producer: 'capture' | 'agent') {
  let page;
  try { page = JSON.parse(modelResult); } catch { return false; }
  if (!page || typeof page !== 'object') return false;
  const publication = (hit: SourceUnitExcerpt | SourceSearchHit) => {
    const p = published.get(hit.unitId);
    if (p) check(hit.kind === p.kind && hit.projectId === (p.project ?? reader.binding.projectId) && hit.locator === p.locator && hit.version === p.version
      && hit.sourceProjectId === p.ref.binding.projectId && hit.contentHash === p.hash, 'purge-source-evidence-gap');
    return p;
  };
  if (name === 'source.expand') {
    const p = publication(page);
    if (!p) return intersects(projectionFields(page, evidence).locators, locators);
    const chars = Array.from(p.text);
    check(page.sourceOwnerId === p.ref.binding.ownerId && page.sourceSessionId === p.ref.binding.sessionId && page.total === chars.length
      && Number.isSafeInteger(page.offset) && Number.isSafeInteger(page.end) && page.offset >= 0 && page.offset <= page.end && page.end <= chars.length
      && page.truncated === (page.offset > 0 || page.end < chars.length) && page.text === chars.slice(page.offset,page.end).join('')
      && page.excerptHash === sha256(page.text), 'purge-source-evidence-gap');
    return true;
  }
  if (name !== 'source.search' || !Array.isArray(page.results)) return false;
  for (const hit of page.results) {
    if (!hit || typeof hit !== 'object') continue;
    const captured = producer === 'capture' && published.get(hit.unitId);
    if (captured) {
      const ref = exactSource(hit.ref, evidence.sources), points = Array.from(captured.text);
      check(captured.kind !== 'proposal' && ref?.locator === captured.ref.locator
        && hit.offset === captured.offset && hit.end === captured.offset + points.length
        && hit.preview === points.slice(0, 160).join(''), 'purge-source-evidence-gap');
      return true;
    }
    const p = producer === 'agent' && publication(hit);
    if (p) {
      const total = Array.from(p.text).length;
      check(hit.range?.offset === 0 && hit.range.end === total && hit.range.total === total && hit.preview === p.preview, 'purge-source-evidence-gap');
      return true;
    }
    const ref = exactSource(hit.ref, evidence.sources);
    if (!ref || !locators.has(ref.locator) || (hit.eventId !== undefined && hit.eventId !== ref.eventId)) continue;
    const raw = evidence.bodies.get(ref.locator);
    if (raw === undefined || !Number.isSafeInteger(hit.offset) || !Number.isSafeInteger(hit.end)) continue;
    const chars = Array.from(raw);
    if (hit.offset >= 0 && hit.end >= hit.offset && hit.end <= chars.length
      && hit.preview === chars.slice(hit.offset, Math.min(hit.end, hit.offset + 160)).join('')) return true;
  }
  return false;
}

// The CLI archives the exact recovery command before appending its decoded input.
// A legacy command with no paired event ID is discovery evidence only.
function resumeCommandCopies(rows: Map<string, Row[]>, carriers: PurgeCarrier[]) {
  const runs = new Map(rows.get('request_runs')!.filter(r => r.related_run_id && r.owner_kind === 'session').map(r => [r.run_id, r]));
  const firstInputs = new Map<string, { parent: string; source: SourceAck }>();
  for (const r of rows.get('request_events')!) {
    const run = runs.get(r.run_id);
    if (!run || r.kind !== 'agent/event@v1' || typeof r.payload !== 'string' || firstInputs.has(String(r.run_id))) continue;
    const event = JSON.parse(r.payload).event;
    if (event.kind === 'input' && event.source.binding.sessionId === run.owner_id)
      firstInputs.set(String(r.run_id), { parent: String(run.related_run_id), source: event.source });
  }
  const pairs = new Map<string, string>(), unresolved: [string, string][] = [], unpaired: string[] = [];
  for (const carrier of carriers) if (carrier.role === 'source') {
    const commands = carrier.entries.filter(e => (e.value as { role: string }).role === 'user' && e.content?.startsWith('/resume '));
    if (!commands.length) continue;
    const inputs = new Map(carrier.entries.filter(e => e.source && (e.value as { role: string }).role === 'user')
      .map(e => [sourceEventId('resume-command', e.id), e]));
    for (const command of commands) {
      let parsed;
      try { parsed = JSON.parse(command.content!.slice(8)); } catch { continue; }
      if (!parsed || Object.keys(parsed).sort().join(',') !== 'acceptDuplicateRisk,input,relatedRunId'
        || typeof parsed.input !== 'string' || typeof parsed.acceptDuplicateRisk !== 'boolean') continue;
      const raw = inspectPurgeJson(command.content!.slice(8));
      if (!raw.uniqueKeys) {
        // Earlier hosts archived the complete command, including superseded field values.
        for (const [key, member] of raw.members ?? []) if (key === 'input')
          unpaired.push(typeof member.value === 'string' ? member.value : JSON.stringify(member.value));
      }
      const input = inputs.get(command.id), locator = command.source!.locator;
      if (input?.source && sameBinding(command.source!.binding, input.source.binding) && input.content === parsed.input) {
        pairs.set(locator, input.source.locator); pairs.set(input.source.locator, locator);
      } else {
        unpaired.push(command.content!.slice(8), parsed.input);
        for (const { parent, source } of firstInputs.values())
          if (parent === parsed.relatedRunId && sameBinding(command.source!.binding, source.binding) && source.contentHash === sha256(parsed.input))
            unresolved.push([locator, source.locator]);
      }
    }
  }
  return { pairs, unresolved, unpaired };
}

// File observations can discover a possible copy, but none of these receipts witnesses
// continuity between the writer's handle and a later reader's handle.
function fileReadDependencies(events: Row[], carriers: PurgeCarrier[], evidence: ArchiveEvidence,
  snapshots: Map<SQLInputValue, { source: SourceAck; snapshot: InstructionSnapshot }>, assemblyIds: Map<Row, SQLInputValue>,
  retainedCards: RetainedPresentation[], recordedReads: ReadonlySet<string>, retainedAttempts: ReadonlyMap<string, Record<string, SQLInputValue>>,
  versions: ControlledFile[], interruptedSnapshots: { runId: string; previousId: string; source: SourceAck; snapshot: InstructionSnapshot }[]) {
  const reads: { writers: ControlledFile[]; source: SourceAck | undefined; runId: string }[] = [];
  const groups = new Map<string, { carrier: Pick<PurgeCarrier,'file'>; writers: ControlledFile[] }>();
  for (const writer of versions) {
    const key = JSON.stringify([writer.identity!.dev, writer.identity!.ino]);
    const group = groups.get(key) ?? { carrier: { file: { path: writer.path, identity: writer.identity! } }, writers: [] };
    group.writers.push(writer); groups.set(key, group);
  }
  const files = [...groups.values()];
  type CatalogCall = { callId: string; runId: string; argumentsHash: string; declaration: SourceAck };
  const catalogCalls = new Map<string, CatalogCall>();
  const settledCatalogs = new Set<string>();
  const toolStarts = new Map<string, number>();
  const archivedPage = (call: Pick<CatalogCall, 'runId' | 'callId' | 'declaration'>, before?: SourceAck) => {
    const id = sourceEventId('tool-result', call.runId, call.callId);
    for (const carrier of carriers) if (carrier.role === 'source') {
      const end = before ? carrier.entries.findIndex(e => e.source?.locator === before.locator) : carrier.entries.length;
      for (let i = 0; i < end; i++) {
        const entry = carrier.entries[i]!;
        if (entry.id === id && entry.source && sameBinding(entry.source.binding, call.declaration.binding)
          && (entry.value as { role: string }).role === 'tool') return entry.source;
      }
    }
  };
  const catalogResult = (callId: string, runId: string, ack: SourceAck, latest: number) => {
    const raw = evidence.bodies.get(ack.locator);
    check(raw, 'purge-source-evidence-gap');
    const archive = JSON.parse(raw);
    check(archive.callId === callId && typeof archive.modelResult === 'string', 'purge-source-evidence-gap');
    if (archive.outcome !== 'success') return;
    const page = JSON.parse(archive.modelResult);
    for (const entry of page.entries) for (const { carrier, writers } of files) {
      if (typeof entry?.ref?.entryLocator !== 'string' || relative(entry.ref.entryLocator, carrier.file.path) !== '') continue;
      const inWindow = readWriters(writers, toolStarts.get(JSON.stringify([runId, callId])) ?? opened.get(runId) ?? 0, latest, ack);
      const possible = inWindow.filter(w => w.ownerId === entry.ref.ownerId
        && (prepared.has(writerKey(w)) || !livePreparations.has(writerKey(w))));
      if (possible.length) reads.push({ writers: possible, source: ack, runId });
    }
  };
  const orders = new Map(events.map(r => [r.event_id, Number(r._rowid)]));
  const opened = new Map(events.filter(r => r.kind === 'run-authorized').map(r => [r.run_id, Number(r._rowid)]));
  const previousFreeze = new Map(opened);
  // A later nonoverlapping overwrite supersedes an old version only if complete before the read.
  const liveCompletions = new Map<string, number>();
  const writerKey = (w: ControlledFile) => JSON.stringify([w.runId, w.callId]);
  const startOf = (w: ControlledFile) => toolStarts.get(writerKey(w)) ?? orders.get(w.writeProof?.startedEventId ?? '');
  const endOf = (w: ControlledFile) => liveCompletions.get(writerKey(w)) ?? orders.get(w.writeProof?.completedEventId ?? '');
  const archivePosition = new Map(carriers.flatMap(c => c.role !== 'source' ? [] : c.entries.flatMap((e, i) => e.source ? [[e.source.locator, i] as const] : [])));
  const readWriters = (writers: ControlledFile[], earliest: number, latest: number, read?: SourceAck) => {
    const begun = writers.filter(w => {
      if ((startOf(w) ?? 0) > latest) return false;
      const presentation = w.source;
      if (!read || !presentation || !sameBinding(read.binding, presentation.binding)) return true;
      const observed = archivePosition.get(read.locator), prepared = archivePosition.get(presentation.locator);
      return observed === undefined || prepared === undefined || prepared < observed;
    });
    return begun.filter(w => {
      const end = endOf(w);
      return end === undefined || !begun.some(other => {
        const start = startOf(other), finish = endOf(other);
        return start !== undefined && finish !== undefined && end < start && start < finish && finish < earliest;
      });
    });
  };
  const guidanceRead = (runId: string, source: SourceAck, snapshot: InstructionSnapshot, earliest: number, latest: number) => {
    for (const block of snapshot.guidance) for (const { carrier, writers } of files) {
      // A rename changes the locator but preserves the identity captured at the read.
      const [dev, ino] = block.version.split(':');
      if (dev !== carrier.file.identity.dev || ino !== carrier.file.identity.ino) continue;
      const possible = readWriters(writers, earliest, latest, source).filter(w => !livePreparations.has(writerKey(w)) || prepared.has(writerKey(w)));
      if (possible.length) reads.push({ writers: possible, source, runId });
    }
  };
  const livePreparations = new Set<string>();
  const prepared = new Map<string, number>();
  for (const row of events) if (row.kind === 'agent/event@v1' && typeof row.payload === 'string') {
    const event = JSON.parse(row.payload).event;
    const order = Number(row._rowid);
    if (event.kind === 'tool-started') toolStarts.set(JSON.stringify([row.run_id, event.callId]), order);
    if (event.kind === 'tool-result' && event.result.file) liveCompletions.set(JSON.stringify([row.run_id, event.result.callId]), order);
    if (event.kind === 'file-reconciled' && event.receipt) liveCompletions.set(JSON.stringify([row.run_id, event.callId]), order);
    if (event.kind === 'file-prepared') livePreparations.add(JSON.stringify([row.run_id, event.admission.callId]));
  }
  for (const row of events) {
    const order = Number(row._rowid), runId = String(row.run_id);
    if (row.kind === 'context/assembly@v1') {
      const frozen = snapshots.get(assemblyIds.get(row)!);
      const earliest = previousFreeze.get(runId) ?? 0;
      previousFreeze.set(runId, order);
      if (!frozen) continue;
      guidanceRead(runId, frozen.source, frozen.snapshot, earliest, order);
      continue;
    }
    if (row.kind !== 'agent/event@v1' || typeof row.payload !== 'string') continue;
    const event = JSON.parse(row.payload).event;
    if (event.kind === 'response') for (const call of event.calls) {
      const declaration = exactSource(event.source, evidence.sources);
      if (call.name === 'skill.search' && declaration) catalogCalls.set(JSON.stringify([runId, call.callId]), { ...call, runId, declaration });
    }
    if (event.kind === 'tool-result') {
      const key = JSON.stringify([runId, event.result.callId]);
      const call = catalogCalls.get(key);
      if (call && call.argumentsHash === event.result.argumentsHash) {
        if (event.result.source.eventId === sourceEventId('tool-result', runId, event.result.callId)) settledCatalogs.add(key);
        else {
          const termination = exactSource(event.result.source, evidence.sources);
          const prior = termination && archivedPage(call, termination);
          if (prior) { catalogResult(call.callId, runId, prior, order); settledCatalogs.add(key); }
        }
        if (event.result.outcome === 'success') {
          const ack = exactSource(event.result.source, evidence.sources);
          check(ack, 'purge-source-evidence-gap');
          catalogResult(event.result.callId, runId, ack, order);
        }
      }
    }
    if (event.kind === 'file-prepared') {
      prepared.set(JSON.stringify([runId,event.admission.callId]), order); continue;
    }
    const receipt: FileReceipt | undefined = event.kind === 'tool-result' ? event.result.file : event.kind === 'file-reconciled' ? event.receipt : undefined;
    if (!receipt) continue;
    const callId = event.kind === 'tool-result' ? event.result.callId : event.callId;
    const start = prepared.get(JSON.stringify([runId,callId]));
    const ack = exactSource(event.kind === 'tool-result' ? event.result.source : event.source, evidence.sources);
    for (const { carrier, writers } of files) {
      if (!writers.length || carrier.file.identity.dev !== receipt.identity.dev || carrier.file.identity.ino !== receipt.identity.ino) continue;
      if (typeof receipt.text !== 'string') continue;
      const candidates = readWriters(writers, start ?? 0, order).filter(w => prepared.has(writerKey(w)) || !livePreparations.has(writerKey(w)));
      if (!candidates.length) continue;
      reads.push({ writers: candidates, source: ack, runId });
    }
  }
  const freezes = new Map([...assemblyIds].map(([row, id]) => [id, Number(row._rowid)]));
  for (const { runId, previousId, source, snapshot } of interruptedSnapshots)
    guidanceRead(runId, source, snapshot, freezes.get(previousId) ?? opened.get(runId) ?? 0, Infinity);
  // The archive append precedes the tool-result ledger event. Inspect only the result address
  // reserved by this declaration, in its own session and role, never an arbitrary matching page.
  for (const [key, call] of catalogCalls) if (!settledCatalogs.has(key)) {
    const source = archivedPage(call);
    if (source) catalogResult(call.callId, call.runId, source, Infinity);
  }
  // The original attempt and result addresses survive an unrelated ledger redaction.
  // Read the actual archived declaration; a similar-looking catalog alone is not a producing call.
  const readAnchors = new Map(retainedCards.map(card => [JSON.stringify([card.runId, card.copy.callId]),
    { runId: card.runId, callId: card.copy.callId, source: card.source, lastEvent: card.lastEvent, admissionOrder: card.admissionOrder }]));
  const lastEvents = new Map(events.filter(r => r.kind === 'agent/event@v1').map(r => [r.run_id, Number(r._rowid)]));
  if (files.length) for (const carrier of carriers) if (carrier.role === 'source') for (const entry of carrier.entries) {
    const attempt = retainedAttempts.get(entry.id);
    if (!attempt?.redacted || !entry.source || attempt.owner_id !== entry.source.binding.sessionId
      || (entry.value as { role: string }).role !== 'assistant' || !entry.content?.startsWith('{"text":')) continue;
    const declaration = JSON.parse(entry.content);
    if (declaration.stop !== 'tools' || !Array.isArray(declaration.calls)) continue;
    const runId = String(attempt.run_id), lastEvent = lastEvents.get(runId) ?? Infinity;
    for (const call of declaration.calls) {
      if (typeof call?.id !== 'string') continue;
      if (call.name === 'skill.search') {
        const page = archivedPage({ runId, callId: call.id, declaration: entry.source });
        if (page) catalogResult(call.id, runId, page, lastEvent);
      } else if (call.name === 'file.read') {
        const key = JSON.stringify([runId, call.id]);
        if (!readAnchors.has(key)) readAnchors.set(key, { runId, callId: call.id, source: entry.source, lastEvent,
          admissionOrder: freezes.get(attempt.assembly_id!) });
      }
    }
  }
  if (files.length && readAnchors.size) {
    const toolEntries = new Map(carriers.flatMap(c => c.role !== 'source' ? [] : c.entries
      .filter(e => e.source && (e.value as { role: string }).role === 'tool').map(e => [e.source!.locator, e] as const)));
    for (const { runId, lastEvent, callId, source, admissionOrder } of readAnchors.values()) {
      for (const kind of ['tool-result', 'file-reconciliation']) {
        const id = sourceEventId(kind, runId, callId);
        const ack = evidence.sources.get(id)?.find(ref => sameBinding(ref.binding, source.binding)), entry = ack && toolEntries.get(ack.locator);
        if (!entry?.content || !entry.source || recordedReads.has(entry.source.locator)) continue;
        const envelope = JSON.parse(entry.content);
        const receipt = kind === 'file-reconciliation' ? envelope : envelope.callId === callId && envelope.outcome === 'success'
          && typeof envelope.modelResult === 'string' && envelope.modelResult.startsWith('{"identity":') ? JSON.parse(envelope.modelResult) : null;
        if (typeof receipt?.text !== 'string' || !receipt.identity) continue;
        for (const { carrier, writers } of files) {
          if (receipt.identity.dev !== carrier.file.identity.dev || receipt.identity.ino !== carrier.file.identity.ino) continue;
          const beforeRead = admissionOrder ?? opened.get(runId) ?? 0;
          const possible = readWriters(writers, beforeRead, lastEvent, entry.source);
          if (!possible.length) continue;
          reads.push({ writers: possible, source: entry.source, runId });
        }
      }
    }
  }
  return reads;
}

// A completion after another completion does not order overlapping filesystem writes.
function lastRegisteredWriter(writers: ControlledFile[], carrier: PurgeCarrier, events: Row[]): ControlledFile {
  let last: ControlledFile | undefined;
  if (writers.length === 1) last = writers[0];
  else {
    const intervals = writers.map(writer => {
      const { start, end } = writeInterval(writer, events);
      check(start !== undefined && end !== undefined && start < end, 'purge-file-write-ownership-unresolved');
      return { writer, start, end };
    });
    last = intervals.find(candidate => intervals.every(other => other === candidate || other.end < candidate.start))?.writer;
  }
  check(last?.writeProof && last.writeProof.hash === carrier.hash && last.writeProof.bytes === carrier.bytes, 'purge-file-write-ownership-unresolved');
  return last;
}

// Discovery may reach a revision through its citation and then reach the
// revision's source. That round trip is not independent authority to delete it.
// Start proof at the requested record and only follow production edges:
// original source -> memory/policy/request -> actual, unambiguous packet bytes.
function targetWriter(writer: ControlledFile, calls: Set<string>, grantRuns: Set<string>, locators: Set<string>) {
  return calls.has(JSON.stringify([writer.runId, writer.callId])) || grantRuns.has(writer.runId!)
    || [writer.writeProof?.grantLocator, writer.writeProof?.responseLocator, writer.source?.locator]
      .some(locator => locator !== undefined && locators.has(locator));
}

type RetainedPresentation = { runId: string; lastEvent: number; admissionOrder?: number; copy: FilePresentation; source: SourceAck };
function assemblyEventIds(rows: Map<string, Row[]>): Map<Row, SQLInputValue> {
  const groups = new Map<SQLInputValue, Row[]>(), result = new Map<Row, SQLInputValue>();
  for (const row of rows.get('request_assemblies')!) {
    const group = groups.get(row.run_id!) ?? [];
    group.push(row); groups.set(row.run_id!, group);
  }
  for (const row of rows.get('request_events')!) if (row.kind === 'context/assembly@v1') {
    const assembly = groups.get(row.run_id!)?.shift();
    check(assembly && (typeof row.payload !== 'string' || JSON.parse(row.payload).assemblyId === assembly.assembly_id), 'purge-guidance-evidence-gap');
    result.set(row, assembly.assembly_id!);
  }
  return result;
}
function authorizedSources(recordId: string, rows: Map<string, Row[]>, selected: Map<string, Row[]>,
  assembliesByDigest: Map<string, Row[]>, evidence: ArchiveEvidence, ruleLines: ReadonlyMap<string, string>,
  guidance: Map<Row, { source: SourceAck; snapshot: InstructionSnapshot }>, fileReads: ReturnType<typeof fileReadDependencies>,
  interruptedReplies: ReadonlyMap<string, SQLInputValue>, interruptedTools: ReadonlyMap<string, InterruptedTool>, resumePairs: ReadonlyMap<string, string>, retainedCards: RetainedPresentation[], assemblyIds: Map<Row, SQLInputValue>) {
  const revisions = rows.get('memory_revisions')!;
  const locators = new Set<string>(), recordIds = new Set<SQLInputValue>([recordId]);
  const attempts = new Map(rows.get('request_attempts')!.map(row => [row.attempt_id, row]));
  const runs = new Map(rows.get('request_runs')!.map(row => [row.run_id, row]));
  const producedBy = new Set<SQLInputValue>();
  const work = new Map(rows.get('capture_work')!.map(row => [row.job_id, row]));
  const ledgerRuns = new Set<string>(), packets = new Map<string, string[]>();
  const writtenCalls = new Set<string>(), fileGrantRuns = new Set<string>(), dependentReceipts = new Set<string>();
  for (const [locator, body] of evidence.bodies) {
    const hash = sha256(body);
    if (!assembliesByDigest.has(hash)) continue;
    const list = packets.get(hash) ?? []; list.push(locator); packets.set(hash, list);
  }
  const publicationsById = new Map(rows.get('project_rule_publications')!.map(row => [row.publication_id, row]));
  const events = rows.get('request_events')!;
  const eventsById = new Map(events.map(row => [row.event_id, row]));
  const lastSnapshot = new Map<SQLInputValue, number>(), snapshotOrder = new Map<SQLInputValue, { earliest: number | undefined; frozen: number }>();
  const appendOrder = new Map<string, number>();
  for (const row of rows.get('source_appends')!) if (row.status === 'durable') {
    const ack = exactSource(JSON.parse(String(row.payload)), evidence.sources);
    if (ack && ack.binding.sessionId === row.source_owner && ack.eventId === row.source_event_id
      && sha256(String(row.payload)) === row.payload_hash) appendOrder.set(ack.locator, Number(row.ordinal));
  }
  const frozenById = new Map([...guidance].map(([row, entry]) => [row.assembly_id, entry.snapshot]));
  const contexts = new Map(rows.get('request_assemblies')!.filter(row => typeof row.context === 'string')
    .map(row => [row.assembly_id, JSON.parse(String(row.context)).guidanceAssemblyId]));
  const currentGuidance = new Map<SQLInputValue, InstructionSnapshot>(), presentationGuidance = new Map<Row, InstructionSnapshot>();
  const presentationOrder = new Map<string, number>();
  const ruleStart = new Map<string, number>(), ruleEnd = new Map<string, number>();
  for (const row of events) {
    const order = Number(row._rowid);
    if (row.kind === 'run-authorized') lastSnapshot.set(row.run_id!, order);
    if (row.kind === 'context/assembly@v1') {
      const assemblyId = assemblyIds.get(row)!;
      snapshotOrder.set(assemblyId, { earliest: lastSnapshot.get(row.run_id!), frozen: order });
      lastSnapshot.set(row.run_id!, order);
      const frozen = frozenById.get(contexts.get(assemblyId));
      if (frozen) currentGuidance.set(row.run_id!, frozen);
      else currentGuidance.delete(row.run_id!);
    }
    if (row.kind !== 'agent/event@v1' || typeof row.payload !== 'string') continue;
    const { event } = JSON.parse(row.payload);
    if (event.kind === 'file-prepared' && event.admission.ruleHash) {
      const id = sourceEventId('rule-publication', String(row.run_id), event.admission.callId);
      ruleStart.set(id, order);
      const snapshot = currentGuidance.get(row.run_id!);
      if (snapshot) presentationGuidance.set(row, snapshot);
      const append = appendOrder.get(event.admission.source.locator);
      if (append !== undefined) presentationOrder.set(id, append);
    }
    const receipt = event.kind === 'tool-result' ? event.result.file : event.kind === 'file-reconciled' ? event.receipt : null;
    if (!receipt) continue;
    const id = sourceEventId('rule-publication', String(row.run_id), event.kind === 'tool-result' ? event.result.callId : event.callId);
    const publication = publicationsById.get(id);
    if (!publication) continue;
    const identity = JSON.parse(String(publication.binding_json)).identity;
    if (receipt.identity.dev === identity.dev && receipt.identity.ino === identity.ino) ruleEnd.set(id, order);
  }
  // A prior purge nulls payloads, not the immutable event addresses. Only a
  // registration made alongside the successful publication can bridge that gap.
  for (const [id, publication] of publicationsById) {
    const proof: ControlledFile['publicationReceipt'] = JSON.parse(String(publication.binding_json)).publicationReceipt;
    if (!proof) continue;
    const start = eventsById.get(proof.preparedEventId), end = eventsById.get(proof.completedEventId);
    if (!start || !end || start.kind !== 'agent/event@v1' || end.kind !== start.kind || end.run_id !== start.run_id
      || Number(start.seq) >= Number(end.seq) || Number(start._rowid) >= Number(end._rowid)) continue;
    if (runs.get(start.run_id)?.redacted !== 1 || start.payload !== null || end.payload !== null) continue;
    ruleStart.set(String(id), Number(start._rowid)); ruleEnd.set(String(id), Number(end._rowid));
  }
  for (const card of retainedCards) {
    const order = appendOrder.get(card.source.locator);
    if (order !== undefined) presentationOrder.set(sourceEventId('rule-publication', card.runId, card.copy.callId), order);
  }
  const predatesRule = (order: number, rule: { publicationId: string; publicationReceipt?: ControlledFile['publicationReceipt'] }) => {
    const first = ruleStart.get(rule.publicationId);
    const boundary = rule.publicationReceipt?.afterEventId && eventsById.get(rule.publicationReceipt.afterEventId);
    return first !== undefined && order < first || Boolean(boundary && order <= Number(boundary._rowid));
  };
  const attributed = (ack: unknown) => {
    const source = exactSource(ack, evidence.sources);
    return source !== undefined && locators.has(source.locator);
  };
  let size: number;
  do {
    size = locators.size + recordIds.size + ledgerRuns.size;
    for (const row of revisions) if (locators.has(String(row.source_locator))) recordIds.add(row.record_id!);
    const members = rows.get('conflict_members')!;
    const sets = new Set(members.filter(member => recordIds.has(member.record_id!)).map(member => member.conflict_set_id));
    for (const member of members) if (sets.has(member.conflict_set_id)) recordIds.add(member.record_id!);
    const ownedRevisions = revisions.filter(row => recordIds.has(row.record_id!));
    for (const row of ownedRevisions) locators.add(String(row.source_locator));
    for (const [source, copy] of resumePairs) if (locators.has(source)) locators.add(copy);
    const revisionIds = new Set(ownedRevisions.map(row => row.revision_id));
    // Context or corroboration is a dependency of this revision. Its producing
    // ledger is affected, but it does not transfer ownership of other memories.
    const contextLocators = new Set(rows.get('provenance_refs')!.filter(row => revisionIds.has(row.revision_id))
      .flatMap(row => { const ack = exactSource(JSON.parse(String(row.source_json)), evidence.sources); return ack ? [ack.locator] : []; }));
    const published = rows.get('project_rule_publications')!.flatMap(row => {
      const line = ruleLines.get(String(row.publication_id));
      if (!line || !JSON.parse(String(row.memory_refs)).some((id: string) => recordIds.has(id))) return [];
      return [{ ...JSON.parse(String(row.binding_json)), publicationId: row.publication_id, line }];
    });
    for (const { runId, lastEvent, copy, source } of retainedCards) {
      if (copy.ruleMemoryIds?.some(id => recordIds.has(id))) { dependentReceipts.add(source.locator); continue; }
      for (const rule of published) {
        if (relative(copy.path, rule.path) !== '' || rule.ownerId !== source.binding.ownerId || rule.projectId !== source.binding.projectId
          || !copy.content.split(/\r?\n/u).some(line => sha256(line) === rule.line)) continue;
        if (sourceEventId('rule-publication', runId, copy.callId) === rule.publicationId) dependentReceipts.add(source.locator);
        else {
          const card = appendOrder.get(source.locator), publication = presentationOrder.get(rule.publicationId);
          check(card !== undefined && publication !== undefined && card < publication || predatesRule(lastEvent, rule),
            'purge-rule-presentation-ownership-unresolved');
        }
      }
    }
    for (const locator of contextLocators) dependentReceipts.add(locator);
    const publications = affectedPublications(rows, evidence, locators);
    const snapshots = new Set<string>();
    for (const row of rows.get('memory_events')!) for (const snapshot of [row.before_snapshot, row.after_snapshot]) {
      if (typeof snapshot === 'string' && revisionIds.has(JSON.parse(snapshot).revisionId)) snapshots.add(snapshot);
    }
    const policies = new Map((selected.get('owner_policies') ?? []).filter(row => isTargetPolicyCopy(String(row.body), ownedRevisions, snapshots))
      .map(row => [row.version, row.content_hash]));
    const ownedIntents = new Set(rows.get('intent_events')!.filter(row => {
      const intent = JSON.parse(String(row.snapshot));
      return attributed(intent.input) || attributed(intent.goalInput);
    }).map(row => row.event_id));
    for (const [row, { source, snapshot }] of guidance) {
      const policy = snapshot.ownerPolicy;
      if (ownedIntents.has(snapshot.intent.eventId) || policy && (selected.get('owner_policies') ?? []).some(p => p.version === policy.version
        && p.content_hash === policy.contentHash && p.owner_id === policy.ownerId && p.store_id === policy.storeId && policies.has(p.version))
        || [...snapshot.directives, ...snapshot.resolutions].some(item => attributed(item.source))
        || snapshot.guidance.some(block => block.kind === 'agents' && published.some(rule => {
          if (rule.ownerId !== block.ownerId || block.scope.kind !== 'project' || rule.projectId !== block.scope.id || relative(rule.path, block.locator) !== ''
            || !block.text.split(/\r?\n/u).some(line => sha256(line) === rule.line)) return false;
          const [dev, ino] = block.version.split(':');
          if (dev !== rule.identity.dev || ino !== rule.identity.ino) return false;
          const freeze = snapshotOrder.get(row.assembly_id!), end = ruleEnd.get(rule.publicationId);
          if (freeze && predatesRule(freeze.frozen, rule)) return false;
          // The file is read before the assembly is appended. If publication falls
          // inside that interval, the later assembly alone cannot date the bytes.
          const observed = rule.publicationReceipt && snapshot.observedPublications?.includes(sourceEventId('observed-rule',
            rule.publicationId, rule.publicationReceipt.completedEventId, block.version));
          check(observed || freeze && end !== undefined && freeze.earliest !== undefined && freeze.earliest > end,
            'purge-rule-snapshot-ownership-unresolved');
          return true;
        }))) locators.add(source.locator);
    }
    for (const row of runs.values()) if (ownedIntents.has(row.intent_event_id)) ledgerRuns.add(String(row.run_id));
    for (const row of rows.get('capture_jobs')!) {
      const job = JSON.parse(String(row.payload)), assignment = work.get(row.job_id), run = assignment && runs.get(assignment.run_id);
      if (run?.owner_kind === 'job' && run.owner_id === row.job_id && (recordIds.has(assignment!.record_id!)
        || attributed(job.source) || job.range?.some(attributed))) ledgerRuns.add(String(run.run_id));
    }
    const targetPresentations = new Set(rows.get('presentation_targets')!.filter(row => revisionIds.has(row.revision_id)).map(row => row.presentation_id));
    const operations = new Set(rows.get('host_presentations')!.filter(row => targetPresentations.has(row.presentation_id)).map(row => row.operation_id));
    for (const row of rows.get('host_operation_delivery')!) if (operations.has(row.operation_id) && typeof row.model_source === 'string') {
      const ack = exactSource(JSON.parse(row.model_source), evidence.sources);
      if (ack && ack.eventId === row.summary_event_id && sha256(row.model_source) === row.model_hash) locators.add(ack.locator);
    }
    for (const [hash, assemblies] of assembliesByDigest) {
      for (const row of assemblies) {
        const context = row.context && JSON.parse(String(row.context));
        const sources: unknown[] = JSON.parse(String(row.sources));
        const memories: { revisionId: string }[] = JSON.parse(String(row.used_memories));
        if ((context && policies.has(context.policyVersion) && policies.get(context.policyVersion) === context.policyContentHash)
          || sources.some(attributed) || memories.some(use => revisionIds.has(use.revisionId)) || ownedIntents.has(row.intent_event_id)) {
          producedBy.add(row.assembly_id!);
          const frozen = guidance.get(row);
          if (frozen) locators.add(frozen.source.locator);
          ledgerRuns.add(String(row.run_id));
        }
      }
      if (assemblies.every(row => producedBy.has(row.assembly_id!)))
        for (const locator of packets.get(hash) ?? []) locators.add(locator);
    }
    for (const [locator, assemblyId] of interruptedReplies) if (producedBy.has(assemblyId)) locators.add(locator);
    for (const [locator, tool] of interruptedTools) {
      if (locators.has(tool.declaration)) { locators.add(locator); continue; }
      if (!tool.success) continue;
      if (tool.name === 'source.search' || tool.name === 'source.expand') {
        if (returnedTargetSource(tool.name, tool.modelResult, evidence, locators, publications, tool.source, tool.producer)) locators.add(locator);
      } else if (tool.name === 'memory.search') {
        const page = JSON.parse(tool.modelResult);
        check(Array.isArray(page.results), 'purge-source-evidence-gap');
        for (const hit of page.results) {
          if (hit?.kind === 'status' && (recordIds.has(hit.unitId) || sets.has(hit.conflictSetId))) {
            const owner = rows.get('memory_records')!.find(r => r.record_id === hit.unitId);
            check(owner && recordIds.has(hit.unitId) && hit.claimRef === sha256(String(owner.claim_key))
              && (hit.conflictSetId === null || members.some(m => m.record_id === hit.unitId && m.conflict_set_id === hit.conflictSetId)),
            'purge-source-evidence-gap');
            locators.add(locator);
            continue;
          }
          if (hit?.kind !== 'memory' || !recordIds.has(hit.unitId) && !revisionIds.has(hit.record?.revisionId)) continue;
          const record = hit.record, revision = ownedRevisions.find(r => r.revision_id === record?.revisionId);
          check(revision && hit.unitId === revision.record_id && record.recordId === hit.unitId
            && record.content === revision.content && record.contentHash === revision.content_hash
            && exactSource(record.source, evidence.sources)?.locator === revision.source_locator, 'purge-source-evidence-gap');
          locators.add(locator);
        }
      }
    }
    // Tool results belong to the response that actually declared the call in
    // that run. Identical provider call IDs in two runs are independent.
    const ruleCommands = new Map<string, SourceAck>();
    const calls = new Set<string>(), declarations = new Map<string, { name: string; argumentsHash: string }>();
    const captureCalls = new Map<string, { name: string; argumentsHash: string }>();
    for (const row of rows.get('request_events')!) {
      if (typeof row.payload !== 'string') continue;
      if (row.kind === 'capture/step@v1') {
        const step = JSON.parse(row.payload), attempt = attempts.get(step.attemptId);
        const output = exactSource(step.source, evidence.sources);
        if (!output || !attempt || attempt.run_id !== row.run_id || step.runId !== row.run_id || work.get(step.jobId)?.run_id !== row.run_id
          || step.inputHash !== attempt.payload_hash || step.outputHash !== output.contentHash) continue;
        if (producedBy.has(attempt.assembly_id!)) locators.add(output.locator);
        const raw = evidence.bodies.get(output.locator);
        if (raw === undefined) continue;
        const archive = JSON.parse(raw);
        if (step.kind === 'response' && Array.isArray(archive.calls)) for (const call of archive.calls) {
          captureCalls.set(JSON.stringify([row.run_id, step.attemptId, call.id]), { name: call.name, argumentsHash: sha256(JSON.stringify(call.arguments)) });
        } else if (step.kind === 'tool' && archive.schema === 'capture-tool@1' && archive.outcome === 'success' && archive.callId === step.callId) {
          const call = captureCalls.get(JSON.stringify([row.run_id, step.attemptId, step.callId]));
          if (call && call.argumentsHash === archive.argumentsHash && returnedTargetSource(call.name, archive.modelResult, evidence, locators, publications, output, 'capture'))
            locators.add(output.locator);
        }
        continue;
      }
      if (row.kind !== 'agent/event@v1') continue;
      const event = JSON.parse(row.payload).event;
      if (event?.kind === 'opened' && attributed(event.files?.source)) fileGrantRuns.add(String(row.run_id));
      if (fileGrantRuns.has(String(row.run_id)) || event?.kind === 'input' && attributed(event.source)
        || event?.kind === 'window-opened' && [...event.recovery, ...(event.compartments ?? []).map((v: { source: SourceAck }) => v.source)].some(attributed)
        || event?.kind === 'cache-epoch-opened' && policies.has(event.policyVersion) && policies.get(event.policyVersion) === event.policyContentHash)
        ledgerRuns.add(String(row.run_id));
      if (event?.kind === 'file-approved' || event?.kind === 'file-reconciled') {
        const ack = exactSource(event.source, evidence.sources), key = JSON.stringify([row.run_id, event.callId]);
        if (ack && (calls.has(key) || writtenCalls.has(key))) locators.add(ack.locator);
      }
      if (event?.kind === 'project-rule') {
        const command = exactSource(event.source, evidence.sources);
        if (command) ruleCommands.set(JSON.stringify([row.run_id,event.callId]), command);
      } else if (event?.kind === 'response') {
        const attempt = attempts.get(event.attemptId);
        if (!attempt || attempt.run_id !== row.run_id) continue;
        for (const call of event.calls) declarations.set(JSON.stringify([row.run_id, call.callId]), call);
        const output = exactSource(event.source, evidence.sources);
        if (!output) continue;
        if (event.calls.some((call: { name: string; callId: string }) => call.name === 'source.expand')) {
          const raw = evidence.bodies.get(output.locator), reply = raw && JSON.parse(raw);
          for (const call of reply?.calls ?? []) {
            if (call.name !== 'source.expand' || !event.calls.some((declared: { callId: string; name: string; argumentsHash: string }) =>
              declared.callId === call.id && declared.name === call.name && declared.argumentsHash === sha256(JSON.stringify(call.arguments)))) continue;
            const args = call.arguments;
            const localSource = (evidence.sources.get(args.eventId) ?? []).some(ack =>
              ack.binding.sessionId === output.binding.sessionId && locators.has(ack.locator));
            if (localSource || publications.has(args.unitId) || recordIds.has(args.recordId)) dependentReceipts.add(output.locator);
          }
        }
        if (contextLocators.has(output.locator)) ledgerRuns.add(String(row.run_id));
        if (!locators.has(output.locator) && !producedBy.has(attempt.assembly_id!)) continue;
        locators.add(output.locator);
        for (const call of event.calls) calls.add(JSON.stringify([row.run_id, call.callId]));
      } else if (event?.kind === 'tool-result') {
        const result = event.result, key = JSON.stringify([row.run_id, result.callId]), call = declarations.get(key);
        const output = exactSource(result.source, evidence.sources);
        if (!output || !call || call.argumentsHash !== result.argumentsHash) continue;
        if (calls.has(key)) locators.add(output.locator);
        if (result.outcome !== 'success') continue;
        if (call.name === 'memory.search' && result.retrieval) {
          for (const candidate of result.retrieval.trace.candidates) if (revisionIds.has(candidate.revisionId)) {
            ledgerRuns.add(String(row.run_id)); // Omitted candidates affect the ledger only.
            if (candidate.decision === 'returned') locators.add(output.locator);
          }
        }
        if (call.name !== 'source.search' && call.name !== 'source.expand') continue;
        const raw = evidence.bodies.get(output.locator);
        if (raw === undefined) continue;
        const archive = JSON.parse(raw);
        if (archive.callId !== result.callId || archive.outcome !== 'success' || typeof archive.modelResult !== 'string') continue;
        if (returnedTargetSource(call.name, archive.modelResult, evidence, locators, publications, output, 'agent')) locators.add(output.locator);
      } else if (event?.kind === 'file-prepared') {
        const admission = event.admission, call = JSON.stringify([row.run_id, admission.callId]);
        const presentation = exactSource(admission.source, evidence.sources);
        if (presentation && calls.has(call)) locators.add(presentation.locator);
        if (admission.operation === 'file.write') {
          if (calls.has(call) || attributed(admission.source)) writtenCalls.add(call);
          if (presentation && (fileGrantRuns.has(String(row.run_id)) || admission.ruleMemoryIds?.some((id: string) => recordIds.has(id))))
            dependentReceipts.add(presentation.locator);
        }
        if (admission.ruleMemoryIds?.some((id: string) => recordIds.has(id))) {
          ledgerRuns.add(String(row.run_id));
          const command = ruleCommands.get(JSON.stringify([row.run_id,admission.callId]));
          const line = command && /^设为项目规则[：:]([^\r\n]+)$/u.exec(evidence.bodies.get(command.locator) ?? '')?.[1]?.trim();
          if (command && line && sha256(line) === admission.ruleHash && published.some(rule => rule.line === admission.ruleHash
            && rule.publicationId === sourceEventId('rule-publication', String(row.run_id), admission.callId)
            && rule.path === admission.target.path && rule.ownerId === command.binding.ownerId && rule.projectId === command.binding.projectId))
            locators.add(command.locator);
        }
        const ack = exactSource(admission.source, evidence.sources), raw = ack && evidence.bodies.get(ack.locator);
        if (!raw || admission.operation !== 'file.write') continue;
        const copy = JSON.parse(raw);
        if (copy.kind === 'file-presentation' && copy.callId === admission.callId && copy.token === admission.presentationId
          && copy.path === admission.target.path && published.some(rule => {
            if (relative(rule.path, copy.path) !== '' || rule.ownerId !== ack!.binding.ownerId || rule.projectId !== ack!.binding.projectId
              || !copy.content.split(/\r?\n/u).some((line: string) => sha256(line) === rule.line)) return false;
            if (predatesRule(Number(row._rowid), rule)) return false;
            if (sourceEventId('rule-publication', String(row.run_id), admission.callId) === rule.publicationId) return true;
            const end = ruleEnd.get(rule.publicationId);
            const snapshot = presentationGuidance.get(row);
            const observed = rule.publicationReceipt && snapshot?.guidance.some(block => block.kind === 'agents'
              && block.scope.kind === 'project' && block.scope.id === rule.projectId && block.ownerId === rule.ownerId
              && relative(block.locator, copy.path) === '' && block.version.startsWith(rule.identity.dev + ':' + rule.identity.ino + ':')
              && block.text.split(/\r?\n/u).some(line => sha256(line) === rule.line) && copy.content.startsWith(block.text)
              && snapshot.observedPublications?.includes(sourceEventId('observed-rule', rule.publicationId,
                rule.publicationReceipt!.completedEventId, block.version)));
            check((observed || end !== undefined && Number(row._rowid) > end) && admission.ruleHash && admission.ruleHash !== rule.line
              && copy.existingIdentity?.dev === rule.identity.dev && copy.existingIdentity?.ino === rule.identity.ino,
              'purge-rule-presentation-ownership-unresolved');
            return true;
          })) {
          ledgerRuns.add(String(row.run_id)); dependentReceipts.add(ack!.locator);
        }
      }
    }
    for (const read of fileReads) {
      const writesTarget = read.writers.some(writer => targetWriter(writer, writtenCalls, fileGrantRuns, locators));
      check(!writesTarget, 'purge-file-read-ownership-unresolved');
    }
  } while (size !== locators.size + recordIds.size + ledgerRuns.size);
  return { locators, ledgerRuns, producedBy, writtenCalls, fileGrantRuns, dependentReceipts };
}

const schemaColumns = new Map<string, Map<string, string>>();
function assertPurgeSchema(db: DatabaseSync, ddl: string, tables: string[]): void {
  let expected = schemaColumns.get(ddl);
  if (!expected) {
    const reference = new DatabaseSync(':memory:');
    try {
      reference.exec(ddl);
      expected = new Map(tables.map(table => [table, JSON.stringify(reference.prepare(`PRAGMA table_xinfo(${table})`).all())]));
      schemaColumns.set(ddl, expected);
    } finally { reference.close(); }
  }
  for (const table of tables) check(expected.get(table) === JSON.stringify(db.prepare(`PRAGMA table_xinfo(${table})`).all()),
    'purge-unregistered-database-reference');
}

const clearAttemptOnRedaction = ['agent/event@v1', 'capture/step@v1'] as const;

export function planPurge(db: DatabaseSync, recordId: string, carriers: PurgeCarrier[], backups: SnapshotCleanupManifest[], ddl: string, sources: BoundSource[], ruleLines: ReadonlyMap<string, string> = new Map()): PurgePlan {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all().map(row => String(row.name));
  const known = Object.values(PURGE_DATABASE_INVENTORY).flat() as string[];
  check(tables.every(table => known.includes(table) || ['search_fts', 'search_fts_data', 'search_fts_idx', 'search_fts_docsize', 'search_fts_config'].includes(table))
    && known.every(table => tables.includes(table)), 'purge-unregistered-database-carrier');
  assertPurgeSchema(db, ddl, known);
  check(db.prepare('SELECT 1 FROM memory_records WHERE record_id=?').get(recordId), 'purge-target-unavailable');
  const rows = new Map([...PURGE_DATABASE_INVENTORY.content, ...PURGE_DATABASE_INVENTORY.ledger]
    .map(table => [table, db.prepare(`SELECT rowid AS _rowid,* FROM ${table} ORDER BY rowid`).all() as Row[]]));
  const tokens = new Set([recordId]), selected = new Map<string, Row[]>();
  const allSources = new Map<string, SourceAck[]>(), sourceBodies = new Map<string, string>();
  for (const carrier of carriers) for (const entry of carrier.entries) if (entry.source) {
    const sources = allSources.get(entry.source.eventId) ?? [];
    sources.push(entry.source); allSources.set(entry.source.eventId, sources);
    if (entry.content !== undefined) sourceBodies.set(entry.source.locator, entry.content);
  }
  // Identical archive bodies can belong to independent runs. Their full ACKs
  // remain distinct; never use that common digest to extend deletion authority.
  const seenDigests = new Set<string>(), sharedDigests = new Set<string>();
  for (const sources of allSources.values()) for (const source of sources) {
    for (const digest of [source.hash, source.contentHash]) {
      if (seenDigests.has(digest)) sharedDigests.add(digest);
      seenDigests.add(digest);
    }
  }
  const addReference = (value: string) => { if (!sharedDigests.has(value)) tokens.add(value); };
  const qualifiedSources = new Map([...allSources].filter(([, sources]) => sources.length > 1));
  for (const task of db.prepare('SELECT task_id FROM intent_tasks').all()) if (allSources.has(String(task.task_id)))
    qualifiedSources.set(String(task.task_id), allSources.get(String(task.task_id))!);
  for (const [table, tableRows] of rows) for (const column of identities[table] ?? []) {
    // Only an attempt directly names its archived response. A job ID is not its body address.
    if (table === 'request_attempts' && column === 'attempt_id') continue;
    for (const row of tableRows) if (typeof row[column] === 'string' && allSources.has(row[column] as string))
      qualifiedSources.set(row[column] as string, allSources.get(row[column] as string)!);
  }
  const sessionAttempts = new Map(db.prepare(`SELECT a.attempt_id,a.assembly_id,a.run_id,r.owner_id,r.redacted FROM request_attempts a
    JOIN request_runs r ON r.run_id=a.run_id WHERE r.owner_kind='session'`).all().map(row => [String(row.attempt_id), row]));
  for (const id of sessionAttempts.keys()) if (allSources.has(String(id))) qualifiedSources.set(String(id), allSources.get(String(id))!);
  const policies = rows.get('owner_policies')!;
  const evidence = { sources: allSources, bodies: sourceBodies };
  const policyTexts = new Map(policies.map(row => [row, copyReferences(String(row.body), allSources, evidence, true)]));
  const activePolicy = policies.at(-1); // version is the INTEGER PRIMARY KEY; rows are in rowid order.
  let policyCopyMarkers: string[] = [], policyRecordIds: string[] = [];
  const historicalPolicies = new Map<number, string>(), removedPolicyRefs = new Set<string>();
  const erasedInputDigests = new Set<string>(), provenInputs = new Set<Row>(), selectedLocators = new Set<string>();
  const assembliesByDigest = new Map<string, Row[]>();
  for (const row of rows.get('request_assemblies')!) if (typeof row.payload_hash === 'string') {
    const list = assembliesByDigest.get(row.payload_hash) ?? [];
    list.push(row); assembliesByDigest.set(row.payload_hash, list);
  }
  // An archived response/tool result has its own producer. Its payload's
  // incidental subtrees are not evidence that another source produced it.
  const producers = new Map<string, string>();
  for (const row of rows.get('request_events')!) if (typeof row.payload === 'string') {
    const payload = JSON.parse(row.payload), event = payload.event;
    const source = row.kind === 'capture/step@v1' ? payload.source : event?.kind === 'response' || event?.kind === 'project-rule' ? event.source
      : event?.kind === 'tool-result' ? event.result.source : event?.kind === 'file-prepared' ? event.admission.source
      : event?.kind === 'file-approved' || event?.kind === 'file-reconciled' ? event.source : undefined;
    const ack = exactSource(source, allSources);
    if (ack) producers.set(ack.locator, String(row.run_id));
  }
  // The response archive is durable before the response event. A ledger address
  // alone must not erase it or its independent source_appends witness.
  const interruptedReplies = new Map<string, SQLInputValue>();
  for (const carrier of carriers) if (carrier.role === 'source') for (const entry of carrier.entries) {
    const source = entry.source, attempt = sessionAttempts.get(entry.id);
    if (!source || !attempt || attempt.owner_id !== source.binding.sessionId || (entry.value as { role: string }).role !== 'assistant'
      || producers.has(source.locator)) continue;
    producers.set(source.locator, String(attempt.run_id));
    if (!attempt.redacted) interruptedReplies.set(source.locator, attempt.assembly_id!);
  }
  // A tool can durably append its result before its ledger event. Match the declaration,
  // reserved address, binding, role and envelope, including for reads of unmanaged files.
  const interruptedTools = new Map<string, InterruptedTool>();
  const toolEntries = new Map(carriers.flatMap(c => c.role !== 'source' ? [] : c.entries.filter(e =>
    e.source && (e.value as { role: string }).role === 'tool').map(e => [e.source!.locator, e] as const)));
  for (const row of rows.get('request_events')!) if (row.kind === 'agent/event@v1' && typeof row.payload === 'string') {
    const event = JSON.parse(row.payload).event;
    if (event.kind !== 'response') continue;
    const declaration = exactSource(event.source, allSources);
    if (!declaration) continue;
    for (const call of event.calls) {
      const id = sourceEventId('tool-result', String(row.run_id), call.callId);
      for (const ack of allSources.get(id) ?? []) {
        if (!sameBinding(ack.binding, declaration.binding) || producers.has(ack.locator)) continue;
        const entry = toolEntries.get(ack.locator);
        if (!entry?.content) continue;
        const result = JSON.parse(entry.content);
        if (result.callId !== call.callId || typeof result.modelResult !== 'string' || !['success', 'failure'].includes(result.outcome)) continue;
        interruptedTools.set(ack.locator, { producer: 'agent', declaration: declaration.locator, name: call.name, success: result.outcome === 'success', modelResult: result.modelResult, source: ack });
        producers.set(ack.locator, String(row.run_id));
      }
    }
  }
  for (const row of rows.get('request_events')!) {
    if (row.step_phase !== 'verifier' || row.step_kind !== 'response' || row.step_outcome !== 'response') continue;
    const step = JSON.parse(String(row.payload)), declaration = exactSource(step.source, allSources);
    if (!declaration || declaration.eventId !== row.attempt_id || declaration.binding.sessionId !== row.source_owner) continue;
    const raw = sourceBodies.get(declaration.locator);
    if (!raw) continue;
    for (const call of JSON.parse(raw).calls) {
      const id = captureToolEventId(declaration.eventId, call.id);
      for (const ack of allSources.get(id) ?? []) {
        if (!sameBinding(ack.binding, declaration.binding) || producers.has(ack.locator)) continue;
        const entry = toolEntries.get(ack.locator);
        const witness = rows.get('source_appends')!.find(w => w.source_owner === ack.binding.sessionId && w.source_event_id === id);
        check(entry?.content && witness?.status === 'durable' && sha256(String(witness.payload)) === witness.payload_hash
          && exactSource(JSON.parse(String(witness.payload)), allSources)?.locator === ack.locator, 'purge-source-evidence-gap');
        const result = JSON.parse(entry.content);
        check(result.schema === 'capture-tool@1' && result.callId === call.id && result.argumentsHash === sha256(JSON.stringify(call.arguments))
          && typeof result.modelResult === 'string' && ['success','failure'].includes(result.outcome), 'purge-source-evidence-gap');
        interruptedTools.set(ack.locator, { producer: 'capture', declaration: declaration.locator, name: call.name,
          success: result.outcome === 'success', modelResult: result.modelResult, source: ack });
        producers.set(ack.locator, String(row.run_id));
      }
    }
  }
  const guidance = new Map<Row, { source: SourceAck; snapshot: InstructionSnapshot }>();
  for (const row of rows.get('request_assemblies')!) if (row.route === 'guidance-acceptance') {
    const [input, output] = JSON.parse(String(row.sources));
    const source = exactSource(output, allSources), raw = source && evidence.bodies.get(source.locator);
    check(source && raw && source.contentHash === row.payload_hash && sha256(raw) === row.payload_hash
      && Buffer.byteLength(raw) === row.byte_length && exactSource(input, allSources), 'purge-guidance-evidence-gap');
    const snapshot: InstructionSnapshot = JSON.parse(raw);
    check(snapshot.schema === 'instruction-snapshot@1' && snapshot.intent.eventId === row.intent_event_id && snapshot.intent.hash === row.intent_hash,
      'purge-guidance-evidence-gap');
    guidance.set(row, { source, snapshot }); producers.set(source.locator, String(row.run_id));
  }
  // A guidance archive is addressed by its generating run, previous frozen assembly and exact bytes.
  // Those envelope IDs survive ledger redaction; never infer a producer from a rule-line digest.
  const retained = carriers.flatMap(c => c.role !== 'source' ? [] : c.entries.filter(e => e.source && e.content?.startsWith('{"schema":"instruction-snapshot@1",')));
  const retainedCards: RetainedPresentation[] = [];
  const lastEvent = new Map(rows.get('request_events')!.filter(r => r.kind === 'agent/event@v1').map(r => [r.run_id, Number(r._rowid)]));
  const previousAssembly = new Map<SQLInputValue, string>();
  const pendingReads = new Map<string, { runId: string; source: SourceAck; admissionOrder: number }>();
  const recordedReads = new Set<string>();
  for (const row of rows.get('request_events')!) if (row.kind === 'agent/event@v1' && typeof row.payload === 'string') {
    const event = JSON.parse(row.payload).event;
    if (event.kind === 'file-prepared' && event.admission.operation === 'file.read') {
      const ack = exactSource(event.admission.source, allSources);
      if (ack) pendingReads.set(ack.locator, { runId: String(row.run_id), source: ack, admissionOrder: Number(row._rowid) });
    }
    const ref = event.kind === 'tool-result' ? event.result.source : event.kind === 'file-reconciled' ? event.source : undefined;
    if (ref) recordedReads.add(ref.locator);
  }
  const redactedOwners = new Map(rows.get('request_runs')!.filter(r => r.owner_kind === 'session' && r.redacted).map(r => [r.run_id, r.owner_id]));
  for (const carrier of carriers) if (carrier.role === 'source') for (const entry of carrier.entries) {
    if (!entry.source || !entry.content?.startsWith('{"kind":"file-presentation",') || (entry.value as { role: string }).role !== 'tool') continue;
    const copy: FilePresentation = JSON.parse(entry.content);
    if (typeof copy.callId !== 'string' || typeof copy.content !== 'string' || copy.token !== entry.source.eventId) continue;
    const pending = pendingReads.get(entry.source.locator);
    if (pending && copy.token === sourceEventId('file-presentation', pending.runId, copy.callId))
      retainedCards.push({ ...pending, copy, lastEvent: Infinity });
    for (const [run, owner] of redactedOwners) {
      if (owner !== entry.source.binding.sessionId || sourceEventId('file-presentation', String(run), copy.callId) !== copy.token) continue;
      producers.set(entry.source.locator, String(run));
      retainedCards.push({ runId: String(run), lastEvent: lastEvent.get(run)!, copy, source: entry.source });
    }
  }
  for (const row of rows.get('request_assemblies')!) {
    const owner = redactedOwners.get(row.run_id);
    if (!owner) continue;
    const previous = previousAssembly.get(row.run_id!) ?? '';
    previousAssembly.set(row.run_id!, String(row.assembly_id));
    for (const entry of retained) {
      const source = entry.source!;
      if (source.binding.sessionId !== owner || row.byte_length !== Buffer.byteLength(entry.content!)
        || source.eventId !== sourceEventId('guidance', String(row.run_id), previous, source.contentHash)) continue;
      guidance.set(row, { source, snapshot: JSON.parse(entry.content!) }); producers.set(source.locator, String(row.run_id));
    }
  }
  // An append can survive without its assembly. Verify the source address against each
  // possible predecessor in the owning session, including a first freeze with no predecessor.
  const interruptedSnapshots = [];
  const assembliesByRun = new Map<SQLInputValue, string[]>();
  for (const row of rows.get('request_assemblies')!) {
    const ids = assembliesByRun.get(row.run_id!) ?? [];
    ids.push(String(row.assembly_id)); assembliesByRun.set(row.run_id!, ids);
  }
  for (const entry of retained) {
    const source = entry.source!;
    if (producers.has(source.locator) || (entry.value as { role: string }).role !== 'user') continue;
    for (const run of rows.get('request_runs')!) {
      if (run.owner_kind !== 'session' || run.owner_id !== source.binding.sessionId) continue;
      const runId = String(run.run_id);
      const predecessors = ['', ...(assembliesByRun.get(runId) ?? [])];
      const previousId = predecessors.find(id => source.eventId === sourceEventId('guidance', runId, id, source.contentHash));
      if (previousId !== undefined) {
        interruptedSnapshots.push({ runId, previousId, source, snapshot: JSON.parse(entry.content!) as InstructionSnapshot });
        break;
      }
    }
  }
  const resume = resumeCommandCopies(rows, carriers);
  const assemblyIds = assemblyEventIds(rows);
  const versions = db.prepare('SELECT rowid AS _rowid,* FROM file_versions ORDER BY rowid').all().map(row => ({ row, writer: fileVersion(row) }));
  const edges = db.prepare('SELECT rowid AS _rowid,* FROM file_version_reads ORDER BY rowid').all();
  const delivery = (row: Row) => evidence.sources.get(String(row.event_id))?.find(s => s.binding.sessionId === row.session_id);
  const fileReads = fileReadDependencies(rows.get('request_events')!, carriers, evidence,
    new Map([...guidance].map(([row, frozen]) => [row.assembly_id!, frozen])), assemblyIds, retainedCards, recordedReads, sessionAttempts, versions.map(v => v.writer), interruptedSnapshots);
  for (const edge of edges) {
    const source = delivery(edge);
    if (!source) continue; // Reserved address whose archive append did not complete.
    const writer = versions.find(v => v.writer.runId === edge.writer_run && v.writer.callId === edge.writer_call)?.writer;
    const body = evidence.bodies.get(source.locator), run = String(edge.reader_run);
    check(writer && body && toolEntries.has(source.locator) && source.contentHash === edge.result_hash, 'purge-file-read-ownership-unresolved');
    checkFileReadDelivery(edge, writer, body);
    // Legacy reservations locate an archived delivery, not its physical producer.
    fileReads.push({ writers: [writer], source, runId: run });
  }
  for (const read of fileReads) if (read.source) producers.set(read.source.locator, read.runId);
  const sourceShapes = new Map<string, Set<string>>(), shapeByLocator = new Map<string, string>();
  for (const [locator, body] of sourceBodies) {
    const shape = structuredBody(body);
    if (!shape) continue;
    shapeByLocator.set(locator, shape);
    const owners = sourceShapes.get(shape) ?? new Set(); owners.add(locator); sourceShapes.set(shape, owners);
  }
  const ownedShapes = new Set<string>(), unresolvedShapes = new Set<string>();
  const entryRefs = carriers.map(carrier => carrier.entries.map(entry => {
    const refs = copyReferences(entry.content ?? entry.value, allSources, evidence, entry.content !== undefined);
    if (entry.content !== undefined) refs.payloadRefs.add(sha256(entry.content));
    return refs;
  }));
  const selectedRows = new Set<string>(), selectedEntries = new Set<string>();
  const rowValues = new Map<Row, string[]>();
  for (const [table, tableRows] of rows) for (const row of tableRows) {
    for (const [column, value] of Object.entries(row)) if (typeof value === 'string' &&
      (['_json', '_snapshot', '_refs'].some(suffix => column.endsWith(suffix))
        || ['payload', 'snapshot', 'sources', 'used_memories', 'selection', 'zones', 'budget', 'context'].includes(column)
        || table === 'pending_operations' && column === 'result')) {
      try { JSON.parse(value); } catch { throw new Error('purge-unsupported-structured-copy'); }
    }
    // Guidance has many independent snapshots in one run. Its ledger addresses
    // survive redaction; a consumer depends on the exact frozen snapshot ACK in
    // its assembly, not on every publication the guidance run ever carried.
    let input: unknown = table === 'owner_policies' ? row.body : contentDependencies(table, row);
    const contextDependencies = (context: Record<string, unknown>) => {
      // A cache checksum (including the digest of an empty summary list) is not a citation.
      const { guidanceRunId, guidanceAssemblyId, operationHash, prefixHash, ...dependencies } = context;
      return dependencies;
    };
    if (table === 'request_assemblies' && typeof row.context === 'string')
      input = { ...row, context: contextDependencies(JSON.parse(row.context)) };
    if (table === 'request_events' && typeof row.payload === 'string') {
      const payload = JSON.parse(row.payload);
      const { guidance_run_id, prefix_hash, operation_hash, policy_content_hash, ...eventRow } = row;
      if (payload.event?.kind === 'file-prepared' && payload.event.admission.ruleHash) {
        // The hash names the newly proposed line, not a reference to a memory with those bytes.
        // The admission's source and ruleMemoryIds still participate in the closure.
        const { ruleHash, ...admission } = payload.event.admission;
        input = { ...row, payload: { ...payload, event: { ...payload.event, admission } } };
      }
      if (row.kind === 'context/assembly@v1' && payload.context) input = { ...row, payload: { ...payload, context: contextDependencies(payload.context) } };
      if (row.kind === 'agent/event@v1' && ['opened', 'cache-epoch-opened'].includes(payload.event?.kind))
        input = { ...eventRow, payload: { ...payload, event: contextDependencies(payload.event) } };
    }
    rowValues.set(row, dependencyValues(input, qualifiedSources, evidence));
  }
  const entryValues = carriers.map(carrier => carrier.entries.map(entry => [
    ...dependencyValues(entry.value, qualifiedSources, evidence),
    ...entry.content === undefined ? [] : dependencyValues(entry.content, qualifiedSources, evidence).map(value => sha256(value)),
  ]));
  let proof: ReturnType<typeof authorizedSources> | undefined;
  const ownership = () => proof ??= authorizedSources(recordId, rows, selected, assembliesByDigest, evidence, ruleLines, guidance, fileReads, interruptedReplies, interruptedTools, resume.pairs, retainedCards, assemblyIds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [table, tableRows] of rows) for (const row of tableRows) {
      if (table === 'owner_policies') continue;
      const key = `${table}/${row._rowid}`;
      const matches = rowValues.get(row)!.filter(value => tokens.has(value));
      const removedAuthority = table === 'capture_scope_resolutions'
        && (selected.get('session_project_bindings') ?? []).some(binding => binding.session_id === row.session_id);
      let usedPolicy = false;
      if (historicalPolicies.size && table === 'request_assemblies' && typeof row.context === 'string') {
        const context = JSON.parse(row.context);
        usedPolicy = typeof context?.policyVersion === 'number' && historicalPolicies.has(context.policyVersion)
          && historicalPolicies.get(context.policyVersion) === context.policyContentHash;
      }
      if (selectedRows.has(key) || !matches.length && !removedAuthority && !usedPolicy) continue;
      // A frozen Info batch is a presentation container, not a dependency of its other memories.
      if (table === 'memory_events' && row.record_id !== null && matches.every(value => value === row.batch_id)) continue;
      if (table === 'memory_events' && row.record_id === null) continue;
      selectedRows.add(key); (selected.get(table) ?? selected.set(table, []).get(table)!).push(row); changed = true;
      for (const column of identities[table] ?? []) if (typeof row[column] === 'string') tokens.add(row[column] as string);
      if (table === 'request_assembly_contexts' || table === 'request_assembly_sources' || table === 'request_assembly_memories') continue;
      for (const [column, value] of Object.entries(row)) {
        if (table === 'request_events' && ['prefix_hash','operation_hash','policy_content_hash'].includes(column)) continue;
        if (['task_hash', 'authority_hash', 'budget_hash'].includes(column) || table === 'verification_runs' && column === 'evidence_hash') continue;
        // Erase shared request digests with the selected row. Follow explicit run
        // identities and actual data references to determine the deletion scope.
        if ((PURGE_DATABASE_INVENTORY.ledger as readonly string[]).includes(table)
          && ['policy_hash', 'intent_hash', 'payload_hash'].includes(column)) continue;
        if (typeof value === 'string' && (column.endsWith('_hash') || column === 'hash' || column === 'digest')) addReference(value);
      }
      // Follow original material owned by the removed memory, and output material
      // produced by affected jobs/runs. A derived artifact does not own its other inputs.
      let sources: unknown;
      if (['memory_revisions', 'provenance_refs', 'compartments', 'host_operation_delivery'].includes(table)) sources = row;
      else if (table === 'capture_jobs' && row.consumer === 'memory') sources = JSON.parse(String(row.payload)).source;
      else if (table === 'host_presentations') sources = JSON.parse(String(row.payload)).input;
      for (const value of sourceValues(sources, qualifiedSources)) addReference(value);
    }
    for (const [ci, carrier] of carriers.entries()) for (const [ei, entry] of carrier.entries.entries()) {
      const key = `${ci}/${ei}`;
      // Ordinary file registrations are handled separately below. Their current
      // bytes and writer ledger addresses are never authority over other archives or requests.
      if (selectedEntries.has(key) || carrier.role === 'project-output' && (entry.value as ControlledFile).runId) continue;
      const refs = entryRefs[ci]![ei]!;
      // Named receiver records follow their own run/attempt. Other controlled
      // carriers may explicitly refer to a request without being its receiver.
      const receiver = carrier.role === 'receiver' ? (entry.value as { record: { attemptId: string | null; runId: string | null } }).record : null;
      const byRequest = (!receiver || receiver.attemptId === null && receiver.runId === null) && intersects(refs.payloadRefs, erasedInputDigests);
      const producer = entry.source && producers.get(entry.source.locator);
      const producedDependency = producer && (ownership().locators.has(entry.source!.locator) || ownership().dependentReceipts.has(entry.source!.locator));
      if (producer && !producedDependency) continue;
      const structuralCopy = !producer && intersects(refs.subtrees, ownedShapes);
      if (entry.source && !producer && !ownership().locators.has(entry.source.locator)
        && entryValues[ci]![ei]!.some(value => value.startsWith('published-rule:') && tokens.has(value))) {
        if (entryValues[ci]![ei]!.includes('instruction-snapshot@1')) throw new Error('purge-rule-snapshot-ownership-unresolved');
        if (entryValues[ci]![ei]!.includes('file-presentation')) throw new Error('purge-rule-presentation-ownership-unresolved');
      }
      const resumeCopy = entry.source && resume.pairs.has(entry.source.locator) && ownership().locators.has(entry.source.locator);
      if (!producedDependency && !resumeCopy && !entryValues[ci]![ei]!.some(value => tokens.has(value)) && !intersects(refs.policyRefs, removedPolicyRefs)
        && !structuralCopy && !byRequest) continue;
      selectedEntries.add(key); changed = true;
      if (entry.source) selectedLocators.add(entry.source.locator);
      if (receiver && receiver.attemptId === null && receiver.runId === null) continue;
      if (!entry.source || !qualifiedSources.has(entry.id)) tokens.add(entry.id);
      addReference(entry.hash);
      const ruleLine = carrier.role === 'project-output' && ruleLines.get(entry.id);
      if (ruleLine) tokens.add('published-rule:' + ruleLine);
      if (entry.source) for (const value of sourceValues(entry.source, qualifiedSources)) addReference(value);
    }
    // Resolve independent policy ownership against the whole closure (including
    // conflict members). An approved historical version can itself lead to old packets.
    if (changed) continue;
    // Release a shared digest only when every archive identity bearing it is
    // independently in the closure. Until then it confers no deletion right.
    if (sharedDigests.size) {
      const owned = new Set<string>(), retained = new Set<string>();
      for (const group of allSources.values()) for (const ack of group) {
        const set = selectedLocators.has(ack.locator) ? owned : retained;
        set.add(ack.contentHash); set.add(ack.hash);
      }
      for (const digest of sharedDigests) if (!tokens.has(digest) && owned.has(digest) && !retained.has(digest)) {
        tokens.add(digest); changed = true;
      }
    }
    for (const row of selected.get('request_assemblies') ?? []) {
      if (typeof row.payload_hash !== 'string' || provenInputs.has(row)) continue;
      if (ownership().producedBy.has(row.assembly_id!)) {
        provenInputs.add(row);
        if (assembliesByDigest.get(row.payload_hash)!.every(assembly => provenInputs.has(assembly))) erasedInputDigests.add(row.payload_hash);
        changed = true;
      }
    }
    if (changed) continue;
    const revisions = selected.get('memory_revisions') ?? [];
    const shapes = new Set([...selectedLocators].map(locator => shapeByLocator.get(locator)));
    for (const row of revisions) shapes.add(structuredBody(String(row.content)));
    for (const shape of shapes) if (shape && !ownedShapes.has(shape)) {
      const owners = sourceShapes.get(shape) ?? new Set<string>();
      if ([...owners].some(locator => !selectedLocators.has(locator))) unresolvedShapes.add(shape);
      else { ownedShapes.add(shape); unresolvedShapes.delete(shape); changed = true; }
    }
    if (changed || !activePolicy) continue;
    const sourceTexts = carriers.flatMap((carrier, ci) => carrier.entries.flatMap((e, ei) =>
      e.source && e.content && selectedEntries.has(`${ci}/${ei}`) ? [e.content] : []));
    policyCopyMarkers = [...new Set([...revisions.map(row => String(row.content)), ...sourceTexts, ...erasedInputDigests].filter(Boolean))];
    policyRecordIds = [...new Set(revisions.map(row => String(row.record_id)))];
    const matches = policies.filter(row => !selectedRows.has(`owner_policies/${row._rowid}`)
      && (tokens.has(String(row.content_hash)) || rowValues.get(row)!.some(value => tokens.has(value))
        || intersects(policyTexts.get(row)!.policyRefs, removedPolicyRefs)
        || policyContainsCopy(policyTexts.get(row)!, policyRecordIds, policyCopyMarkers)));
    check(!matches.includes(activePolicy), 'purge-active-owner-policy-replacement-required:' + activePolicy.version);
    const snapshots = new Set<string>();
    for (const event of selected.get('memory_events') ?? []) for (const snapshot of [event.before_snapshot, event.after_snapshot])
      if (typeof snapshot === 'string') snapshots.add(snapshot);
    for (const row of matches) {
      if (!isTargetPolicyCopy(String(row.body), revisions, snapshots)) continue;
      selectedRows.add(`owner_policies/${row._rowid}`);
      (selected.get('owner_policies') ?? selected.set('owner_policies', []).get('owner_policies')!).push(row);
      historicalPolicies.set(Number(row.version), String(row.content_hash));
      proof = undefined;
      removedPolicyRefs.add(policyIdentity(row.owner_id, row.store_id, row.version, row.content_hash)!);
      addReference(String(row.content_hash));
      changed = true;
    }
    if (!changed && matches.length) throw new Error('purge-owner-policy-ownership-unresolved:' + matches[0]!.version);
  }
  // A complete independent source can retain its own bytes. A separate partial
  // copy referencing a digest shared by selected and retained sources cannot be
  // assigned to either: stop before approval rather than erase or overlook it.
  const mixedDigests = new Set<string>();
  const erasedContent = new Set((selected.get('memory_revisions') ?? []).map(row => String(row.content_hash)));
  for (const group of allSources.values()) for (const ack of group) if (selectedLocators.has(ack.locator)) {
    erasedContent.add(ack.contentHash);
    for (const hash of [ack.hash, ack.contentHash]) if (sharedDigests.has(hash) && !tokens.has(hash)) mixedDigests.add(hash);
  }
  for (const input of resume.unpaired) {
    const refs = copyReferences(input, allSources, evidence, true);
    check(!refs.literals.some(text => erasedContent.has(sha256(text)) || mixedDigests.has(text) || mixedDigests.has(sha256(text)))
      && !tokens.has(sha256(input)) && !dependencyValues(input, qualifiedSources, evidence).some(value => tokens.has(value))
      && !intersects(refs.subtrees, ownedShapes) && !intersects(refs.subtrees, unresolvedShapes)
      && !intersects(refs.payloadRefs, erasedInputDigests) && !intersects(refs.policyRefs, removedPolicyRefs),
    'purge-resume-input-ownership-unresolved');
  }
  for (const [a, b] of [...resume.pairs, ...resume.unresolved])
    check(selectedLocators.has(a) === selectedLocators.has(b), 'purge-resume-input-ownership-unresolved');
  const mixedRequests = new Set([...provenInputs].map(row => String(row.payload_hash)).filter(hash => !erasedInputDigests.has(hash)));
  if (mixedRequests.size) {
    for (const [ci, carrier] of carriers.entries()) for (const [ei, entry] of carrier.entries.entries()) {
      if (selectedEntries.has(`${ci}/${ei}`)) continue;
      const receiver = carrier.role === 'receiver' ? (entry.value as { record: { attemptId: string | null; runId: string | null } }).record : null;
      if (!receiver || receiver.attemptId === null && receiver.runId === null)
        check(!intersects(entryRefs[ci]![ei]!.payloadRefs, mixedRequests), 'purge-unqualified-request-reference');
    }
    for (const row of policies) if (!selectedRows.has(`owner_policies/${row._rowid}`))
      check(!intersects(policyTexts.get(row)!.payloadRefs, mixedRequests), 'purge-unqualified-request-reference');
  }
  // A surviving SQLite object can reference an erased input without owning
  // that input (e.g. an independent memory citing a request by digest).
  // Do not extend this deletion through the object's independently owned sources.
  const affectedRequests: RequestReferences = { payloadRefs: new Set([...erasedInputDigests, ...mixedRequests]),
    assemblyRefs: new Set((selected.get('request_assemblies') ?? []).map(row => String(row.assembly_id))) };
  const secondary = (selected.get('memory_revisions') ?? []).filter(row => row.record_id !== recordId);
  const removedRuns = new Set((selected.get('request_runs') ?? []).map(row => String(row.run_id)));
  if (secondary.length || removedRuns.size) {
    const { locators: authorized, ledgerRuns } = ownership();
    const ownedRuns = new Set(ledgerRuns);
    for (const locator of authorized) {
      const run = producers.get(locator);
      if (run) ownedRuns.add(run);
    }
    // Redaction must not discard the grant check for a surviving local copy of a cross-project source.
    for (const row of rows.get('request_events')!) if (removedRuns.has(String(row.run_id)) && typeof row.payload === 'string') {
      const event = JSON.parse(row.payload).event;
      if (event?.kind === 'source-access') for (const ack of allSources.get(event.sourceEventId) ?? [])
        if (sameBinding(ack.binding, event.binding)) check(selectedLocators.has(ack.locator), 'purge-source-access-ownership-unresolved');
    }
    let count: number;
    do {
      count = ownedRuns.size;
      for (const run of rows.get('request_runs')!) if (ownedRuns.has(String(run.related_run_id))) ownedRuns.add(String(run.run_id));
    } while (count !== ownedRuns.size);
    check([...removedRuns].every(run => ownedRuns.has(run)), 'purge-request-reference-ownership-unresolved');
    for (const row of secondary) if (!authorized.has(String(row.source_locator))) {
      const cites = citesRequest(copyReferences(row.content, allSources, evidence), affectedRequests);
      throw new Error(cites ? 'purge-request-reference-ownership-unresolved' : 'purge-memory-source-ownership-unresolved');
    }
  }
  if (affectedRequests.payloadRefs.size || affectedRequests.assemblyRefs.size) {
    for (const table of PURGE_DATABASE_INVENTORY.content) for (const row of rows.get(table)!) {
      if (!selectedRows.has(`${table}/${row._rowid}`))
        check(!citesRequest(copyReferences(row, allSources, evidence), affectedRequests), 'purge-request-reference-ownership-unresolved');
    }
  }
  if (mixedDigests.size) for (const [ci, carrier] of carriers.entries()) for (const [ei, entry] of carrier.entries.entries()) {
    if (selectedEntries.has(`${ci}/${ei}`)) continue;
    const refs = entryRefs[ci]![ei]!;
    check(!refs.literals.some(text => mixedDigests.has(text) || (!(entry.source && text === entry.content) && mixedDigests.has(sha256(text)))),
      'purge-unqualified-source-reference');
  }
  if (unresolvedShapes.size) for (const [ci, carrier] of carriers.entries()) for (const [ei, entry] of carrier.entries.entries()) {
    if (selectedEntries.has(`${ci}/${ei}`)) continue;
    if (entry.source && producers.has(entry.source.locator)) continue;
    const own = entry.source && shapeByLocator.get(entry.source.locator);
    for (const shape of entryRefs[ci]![ei]!.subtrees)
      check(shape === own || !unresolvedShapes.has(shape), 'purge-unqualified-source-reference');
  }
  const writes = db.prepare('SELECT rowid AS _rowid,* FROM controlled_file_writes').all();
  const { writtenCalls, fileGrantRuns, locators } = ownership();
  const affectedIdentities = new Set<string>(), affectedWriters: ControlledFile[] = [];
  for (const { row, writer } of versions) {
    if (!targetWriter(writer, writtenCalls, fileGrantRuns, locators)) continue;
    (selected.get('file_versions') ?? selected.set('file_versions', []).get('file_versions')!).push(row);
    affectedIdentities.add(JSON.stringify([writer.identity!.dev, writer.identity!.ino]));
    affectedWriters.push(writer);
  }
  for (const edge of edges) {
    const source = delivery(edge);
    const erasedWriter = selected.get('file_versions')?.some(row => row.run_id === edge.writer_run && row.call_id === edge.writer_call);
    if (erasedWriter) check(!source || selectedLocators.has(source.locator), 'purge-file-read-ownership-unresolved');
    if (erasedWriter || source && selectedLocators.has(source.locator))
      (selected.get('file_version_reads') ?? selected.set('file_version_reads', []).get('file_version_reads')!).push(edge);
  }
  const erasedPolicyHashes = new Set(historicalPolicies.values());
  const removedSources = new Set(carriers.flatMap((carrier, ci) => carrier.entries
    .filter((entry, ei) => entry.source && selectedEntries.has(`${ci}/${ei}`)).map(entry => entry.source!.eventId)));
  // Rotate only the address of an erased output, not the independent run whose payload was already redacted.
  const rotateAttempts = rows.get('request_attempts')!.filter(row => {
    const id = String(row.attempt_id), owner = sessionAttempts.get(id);
    if (!removedSources.has(id) || !owner?.redacted && !selectedRows.has(`request_attempts/${row._rowid}`)) return false;
    return !owner || (allSources.get(id) ?? []).some(ack => ack.binding.sessionId === owner.owner_id && selectedLocators.has(ack.locator));
  }).map(row => String(row.attempt_id));
  for (const [table, tableRows] of rows) for (const row of tableRows) if (!selectedRows.has(`${table}/${row._rowid}`))
    check(!rowValues.get(row)!.some(value => qualifiedSources.has(value) && removedSources.has(value)
      && !((table === 'request_events' || table === 'request_attempts') && row.attempt_id === value && sessionAttempts.get(value)?.run_id === row.run_id)),
    'purge-unqualified-source-reference');
  // A retained archive with no producing ledger has no proven read interval. A later
  // overwrite, or a different digest (including after an append), cannot exclude it.
  if (affectedIdentities.size) {
    const recovered = new Set(db.prepare("SELECT owner_id FROM store_recovered_owners WHERE kind='session'").all().map(r => r.owner_id));
    for (const carrier of carriers) if (carrier.role === 'source') for (const entry of carrier.entries) {
      const source = entry.source;
      if (!source || !recovered.has(source.binding.sessionId) || producers.has(source.locator) || locators.has(source.locator)
        || !entry.content?.startsWith('{')) continue;
      if (entry.content.startsWith('{"schema":"instruction-snapshot@1",')) {
        const snapshot = JSON.parse(entry.content);
        if (!Array.isArray(snapshot.guidance)) continue;
        for (const block of snapshot.guidance) {
          if (typeof block?.version !== 'string' || typeof block.text !== 'string') continue;
          const [dev, ino] = block.version.split(':');
          check(!affectedIdentities.has(JSON.stringify([dev, ino])), 'purge-file-read-ownership-unresolved');
        }
        continue;
      }
      if ((entry.value as { role: string }).role !== 'tool') continue;
      let receipt;
      try {
        receipt = JSON.parse(entry.content);
        if (receipt?.outcome === 'success' && typeof receipt.callId === 'string' && typeof receipt.modelResult === 'string')
          receipt = JSON.parse(receipt.modelResult);
      } catch { continue; } // Tool output can contain arbitrary non-JSON text.
      if (receipt?.status === 'available' && Array.isArray(receipt.entries)) for (const item of receipt.entries) {
        const ref = item?.ref;
        if (typeof ref?.entryLocator !== 'string') continue;
        check(!affectedWriters.some(w => ref.ownerId === w.ownerId && relative(ref.entryLocator, w.path) === ''),
          'purge-file-read-ownership-unresolved');
      }
      if (typeof receipt?.text === 'string')
        check(!affectedIdentities.has(JSON.stringify([receipt.identity?.dev, receipt.identity?.ino])), 'purge-file-read-ownership-unresolved');
    }
  }
  for (const carrier of carriers) if (carrier.role === 'project-output') {
    const ordinary = carrier.entries.map(entry => ({ writer: entry.value as ControlledFile, entry })).filter(v => v.writer.runId);
    if (!ordinary.length) continue;
    const affected = new Set(ordinary.map(v => v.writer).filter(writer => targetWriter(writer, writtenCalls, fileGrantRuns, locators)));
    // Ordering can prove a target write was superseded. It cannot authorize unlinking the current file.
    if (affected.size) check(!affected.has(lastRegisteredWriter(ordinary.map(v => v.writer), carrier, rows.get('request_events')!)),
      'purge-file-write-ownership-unresolved');
    for (const { writer, entry } of ordinary) {
      const registration = writes.find(r => r.run_id === writer.runId && r.call_id === writer.callId);
      check(registration && writer.writeProof, 'purge-file-writer-registration-required');
      const proof = writer.writeProof;
      if (affected.has(writer)) {
        // Retire the target's superseded registration without unlinking an independent current version.
        (selected.get('controlled_file_writes') ?? selected.set('controlled_file_writes', []).get('controlled_file_writes')!).push(registration);
      } else if (affected.size) {
        // Preserve the independent overwrite and check its request inputs separately.
        const attempt = rows.get('request_attempts')!.find(row => row.run_id === writer.runId
          && (allSources.get(String(row.attempt_id)) ?? []).some(ack => ack.locator === proof.responseLocator));
        check(attempt && rows.get('request_runs')!.some(row => row.run_id === writer.runId && row.redacted === 0)
          && rows.get('request_assemblies')!.some(row => row.assembly_id === attempt.assembly_id && row.run_id === writer.runId
            && typeof row.payload_hash === 'string' && typeof row.sources === 'string')
          && sourceBodies.has(proof.grantLocator) && sourceBodies.has(writer.source!.locator), 'purge-file-write-ownership-unresolved');
      } else {
        check(!locators.has(proof.grantLocator) && !locators.has(proof.responseLocator) && !locators.has(writer.source!.locator)
          && !tokens.has(carrier.hash) && !dependencyValues(entry.content, qualifiedSources, evidence).some(value => tokens.has(value)),
        'purge-file-write-ownership-unresolved');
      }
    }
  }
  for (const [ci, carrier] of carriers.entries()) for (const [ei] of carrier.entries.entries()) if (!selectedEntries.has(`${ci}/${ei}`))
    check(!entryValues[ci]![ei]!.some(value => qualifiedSources.has(value) && removedSources.has(value)), 'purge-unqualified-source-reference');
  for (const table of PURGE_DATABASE_INVENTORY.backup) {
    const catalog = db.prepare(`SELECT rowid AS _rowid,* FROM ${table} ORDER BY rowid`).all() as Row[];
    if (catalog.length) selected.set(table, catalog);
  }
  const detachBatches = (rows.get('memory_events') ?? []).filter(row => row.record_id !== null
    && !selectedRows.has(`memory_events/${row._rowid}`) && tokens.has(String(row.batch_id)));
  const records = (selected.get('memory_heads') ?? []).map(row => JSON.parse(String(row.snapshot)) as MemoryRecord);
  const recoveryUpdates: PurgePlan['recoveryUpdates'] = [];
  const ownerRows = db.prepare('SELECT rowid AS _rowid,* FROM store_recovered_owners ORDER BY kind,owner_id').all();
  const erasedIssues = db.prepare('SELECT rowid AS _rowid,* FROM store_owner_issues ORDER BY kind,owner_id').all()
    .filter(row => tokens.has(String(row.owner_id)));
  if (erasedIssues.length) selected.set('store_owner_issues', erasedIssues);
  const eraseOwners = ownerRows.filter(row => row.kind !== 'session' && tokens.has(String(row.owner_id)));
  if (eraseOwners.length) {
    selected.set('store_recovered_owners', eraseOwners);
    const findSeal = db.prepare('SELECT rowid AS _rowid,* FROM store_recovery_owner_seals WHERE owner_key=? AND operation_id=?');
    selected.set('store_recovery_owner_seals', eraseOwners.map(row => {
      const seal = findSeal.get(recoveryOwnerKey(String(row.kind), String(row.owner_id)), row.operation_id!);
      check(seal, 'snapshot-recovery-evidence-gap');
      return seal;
    }));
  }
  for (const row of db.prepare('SELECT rowid AS _rowid,* FROM store_recovery_events ORDER BY rowid').all()) {
    const owners = ownerRows.filter(r => r.operation_id === row.operation_id && !eraseOwners.includes(r)).map(r => ({ kind: r.kind, owner_id: r.owner_id }));
    const value = sha256(JSON.stringify(owners));
    if (value !== row.purged_owners_hash) recoveryUpdates.push({ table: 'store_recovery_events', row, value });
  }
  const readRows = new Map<number, Row>();
  for (const session of db.prepare('SELECT rowid AS _rowid,* FROM store_recovery_sessions ORDER BY rowid').all()) {
    const op = String(session.operation_id), id = String(session.session_id);
    const carrierIndex = carriers.findIndex(c => c.role === 'source' && sources.some(s => s.binding.sessionId === id && s.source.path === c.file.path));
    if (carrierIndex < 0) continue;
    const erased = carriers[carrierIndex]!.entries.filter((_, ei) => selectedEntries.has(`${carrierIndex}/${ei}`));
    if (!erased.length) continue;
    if (session.prefix_bytes !== null) recoveryUpdates.push({ table: 'store_recovery_sessions', row: session,
      value: recoverySessionDigest(op, id, session.project_id, null, null) });
    for (const entry of erased) {
      const row = db.prepare('SELECT rowid AS _rowid,* FROM store_recovery_reads WHERE operation_id=? AND session_id=? AND read_key=?')
        .get(op, id, recoveryReadKey(op, id, entry.hash));
      if (row) readRows.set(Number(row._rowid), row);
    }
  }
  if (readRows.size) selected.set('store_recovery_reads', [...readRows.values()]);
  const changedTasks = new Set((selected.get('intent_events') ?? []).map(row => row.intent_id));
  const changedStreams = new Map((selected.get('request_runs') ?? []).map(row => [row.stream_id, row]));
  const database: PurgeManifest['database'] = [...selected].map(([table, chosen]) => ({ table, count: chosen.length,
    rows: chosen.map(row => ({ rowid: Number(row._rowid), hash: sha256(JSON.stringify(row)),
      action: (PURGE_DATABASE_INVENTORY.ledger as readonly string[]).includes(table) ? 'redact-ledger' as const
        : table === 'memory_events' && safeOwnerReceipt(row) ? 'retain-owner-receipt' as const : 'delete' as const })) }));
  const taskRows = db.prepare("SELECT rowid AS _rowid,* FROM intent_tasks WHERE content_state='intact' ORDER BY rowid").all().filter(row => changedTasks.has(row.task_id));
  const streamRows = db.prepare('SELECT rowid AS _rowid,* FROM execution_streams ORDER BY rowid').all().filter(row => changedStreams.has(row.stream_id));
  for (const [table, changed, action] of [['intent_tasks', taskRows, 'purge-task-content'], ['execution_streams', streamRows, 'redact-stream']] as const) {
    if (changed.length) database.push({ table, count: changed.length, rows: changed.map(row => ({ rowid: Number(row._rowid), hash: sha256(JSON.stringify(row)), action })) });
  }
  for (const stream of streamRows) if (stream.owner_kind === 'job' && tokens.has(String(stream.owner_id))) {
    const item = database.find(t => t.table === 'request_runs')!;
    for (const row of rows.get('request_runs')!) if (row.stream_id === stream.stream_id && row.redacted && !item.rows.some(r => r.rowid === row._rowid))
      item.rows.push({ rowid: Number(row._rowid), hash: sha256(JSON.stringify(row)), action: 'rotate-owner' });
    item.count = item.rows.length;
  }
  for (const table of ['request_attempts', 'execution_events', 'request_events']) {
    const rotating = rotateAttempts.flatMap(id => db.prepare(`SELECT rowid AS _rowid,* FROM ${table} WHERE attempt_id=? ORDER BY rowid`).all(id));
    if (!rotating.length) continue;
    let item = database.find(item => item.table === table);
    if (!item) { item = { table, count: 0, rows: [] }; database.push(item); }
    for (const row of rotating) {
      const rowid = Number(row._rowid), existing = item.rows.find(r => r.rowid === rowid);
      if (existing && table === 'request_events' && clearAttemptOnRedaction.some(kind => kind === row.kind)) continue;
      if (existing) existing.action = 'redact-and-rotate-attempt';
      else item.rows.push({ rowid, hash: sha256(JSON.stringify(row)), action: 'rotate-attempt' });
    }
    item.count = item.rows.length;
  }
  for (const { table, row } of recoveryUpdates) {
    let item = database.find(item => item.table === table);
    if (!item) { item = { table, count: 0, rows: [] }; database.push(item); }
    item.rows.push({ rowid: Number(row._rowid), hash: sha256(JSON.stringify(row)),
      action: table === 'store_recovery_sessions' ? 'narrow-recovery-reads' : 'seal-recovery-owners' });
    item.count = item.rows.length;
  }
  database.sort((a, b) => a.table.localeCompare(b.table));
  if (detachBatches.length) {
    const item = database.find(item => item.table === 'memory_events')!;
    item.rows.push(...detachBatches.map(row => ({ rowid: Number(row._rowid), hash: sha256(JSON.stringify(row)), action: 'detach-batch' as const })));
    item.count = item.rows.length;
  }
  const selectedCarriers = carriers.flatMap((carrier, ci) => {
    const entries = carrier.entries.filter((_, ei) => selectedEntries.has(`${ci}/${ei}`)).map(entry => ({ id: entry.id, hash: entry.hash }));
    return entries.length ? [{ role: carrier.role, file: carrier.file, hash: carrier.hash, bytes: carrier.bytes, entries, ...(carrier.output ? { output: carrier.output } : {}) }] : [];
  });
  const manifest: PurgeManifest = {
    schema: 'purge-manifest@1', recordId, records, database,
    inventory: { tables, sources, carriers: carriers.map(({ role, file, hash, bytes }) => ({ role, file, hash, bytes })) },
    carriers: selectedCarriers, backups,
    ...(erasedPolicyHashes.size ? { ownerPolicyVersions: selected.get('owner_policies')!.map(row => ({
      ownerId: String(row.owner_id), storeId: String(row.store_id), version: Number(row.version), contentHash: String(row.content_hash),
    })) } : {}),
    residuals: ['Copies explicitly exported outside the registered local carriers, including remote repositories and external backups.'],
    consequences: ['The listed database contents and references will be irreversibly removed.',
      ...(erasedPolicyHashes.size ? ['The listed historical owner policy versions will be deleted in full; the active policy will not change. An input file is only affected if it is independently listed as a controlled carrier.'] : []),
      'Source, Host carriers, backups and SQLite physical cleanup remain incomplete until their owners finish cleanup.',
      'Normal runtime admission, recovery, derivation and model dispatch remain closed while cleanup is incomplete.'],
  };
  return { manifest, selected, recoveryUpdates, detachBatches, rotateAttempts, tokens, qualifiedSources, policyCopyMarkers, policyRecordIds, evidence, affectedRequests, digest: sha256(JSON.stringify(manifest)) };
}

// A verification checksum authenticates that row's evidence list. Other rows
// can authenticate the same (often empty) list without sharing a source.
function contentDependencies(table: string, row: Row) {
  // The ledger verifies these mirrors against the assembly. Follow its qualified
  // dependencies, never a bare event ID, shared hash or guidance run.
  if (table === 'request_assembly_contexts' || table === 'request_assembly_sources') return { assembly_id: row.assembly_id };
  if (table === 'project_rule_publications') {
    // Receipt addresses survive ledger redaction; they are evidence, not content dependencies.
    const { publicationReceipt, ...binding } = JSON.parse(String(row.binding_json));
    return { ...row, binding_json: JSON.stringify(binding) };
  }
  if (table === 'request_runs' || table === 'capture_work') {
    const { budget_hash, ...dependencies } = row;
    return dependencies;
  }
  if (table !== 'verification_runs') return row;
  const { evidence_hash, ...dependencies } = row;
  return dependencies;
}

function safeOwnerReceipt(row: Row): boolean {
  if (typeof row.receipt_payload !== 'string' || sha256(row.receipt_payload) !== row.receipt_hash) return false;
  const receipt = JSON.parse(row.receipt_payload);
  return Object.keys(receipt).sort().join(',') === 'afterRevision,beforeRevision,kind,operationId,outcome,receiptId,schema,subjectRef'
    && receipt.schema === 'owner-receipt@1' && receipt.receiptId === row.receipt_id
    && receipt.operationId === (row.operation_id ?? row.event_id) && receipt.kind === row.kind
    && ['correct', 'forget', 'restore', 'rollback'].includes(receipt.kind) && receipt.outcome === 'committed'
    && typeof receipt.subjectRef === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(receipt.subjectRef)
    && receipt.subjectRef !== row.record_id && receipt.subjectRef !== row.revision_id
    && Number.isSafeInteger(receipt.afterRevision) && receipt.afterRevision > 0
    && (receipt.beforeRevision === null || Number.isSafeInteger(receipt.beforeRevision))
    && JSON.stringify(JSON.parse(String(row.payload)).ownerReceipt) === row.receipt_payload;
}

/** Only called inside the Store's exclusive, approved privacy transaction. No filesystem writes. */
export function applyLogicalPurge(db: DatabaseSync, plan: PurgePlan): void {
  db.exec('PRAGMA defer_foreign_keys=ON');
  // A controlled delete and FTS rebuild must not invalidate surviving publications
  // or clear damage that was already present before the purge.
  const cleanProjects = new Set((plan.selected.get('search_documents') ?? [])
    .filter(row => row.owner_kind !== 'memory').map(row => String(row.project_id)));
  for (const id of cleanProjects)
    if (db.prepare('SELECT 1 FROM source_projection_health WHERE project_id=? AND dirty=1').get(id)) cleanProjects.delete(id);
  for (const row of plan.selected.get('intent_events') ?? [])
    db.prepare("UPDATE intent_tasks SET content_state='purged' WHERE task_id=? AND content_state='intact'").run(row.intent_id!);
  for (const row of plan.detachBatches) {
    const payload = JSON.stringify({ ...JSON.parse(String(row.payload)), batchId: null, batchOrdinal: null });
    db.prepare('UPDATE memory_events SET batch_id=NULL,batch_ordinal=NULL,payload=?,payload_hash=? WHERE rowid=?')
      .run(payload, sha256(payload), row._rowid!);
  }
  for (const [table, rows] of plan.selected) {
    if ((PURGE_DATABASE_INVENTORY.ledger as readonly string[]).includes(table)) continue;
    for (const row of rows) {
      if (table === 'memory_events' && safeOwnerReceipt(row)) {
        db.prepare(`UPDATE memory_events SET record_id=NULL,seq=NULL,revision_id=NULL,before_snapshot=NULL,after_snapshot=NULL,
          request_hash=NULL,origin_host_id=NULL,origin_seq=NULL,batch_id=NULL,target_event_id=NULL,payload=NULL,payload_hash=NULL,
          verification_run_id=NULL,comparison_origin_id=NULL,comparison_relation=NULL,same_claim_candidate_id=NULL,
          same_claim_candidate_head_id=NULL,replacement_peer_id=NULL,replacement_peer_head_id=NULL,
          comparison_job_id=NULL,comparison_peer_id=NULL,comparison_peer_revision_id=NULL,comparison_peer_head_id=NULL,
          comparison_peer_index=NULL,comparison_next_relation=NULL,
          comparison_event_id=NULL,duplicate_of=NULL,superseded_by=NULL,feedback_id=NULL,lane=NULL,automatic=0,
          source_event_id=NULL,batch_ordinal=NULL,operation_id=NULL WHERE rowid=?`).run(row._rowid!);
      } else db.prepare(`DELETE FROM ${table} WHERE rowid=?`).run(row._rowid!);
    }
  }
  for (const run of plan.selected.get('request_runs') ?? []) {
    // Keep the model ledger link for subsequent attempt rotation, not the response or capture output links.
    db.prepare(`UPDATE request_events SET payload=NULL,hash=NULL,attempt_id=CASE WHEN kind IN (?,?) THEN NULL ELSE attempt_id END,
      agent_kind=NULL,agent_terminal=NULL,response_stop=NULL,
      assembly_id=NULL,input_tokens=NULL,output_tokens=NULL,finish_reason=NULL,
      step_phase=NULL,step_kind=NULL,step_outcome=NULL,step_claim_head_id=NULL,step_call_id=NULL,step_fallback_ordinal=NULL,
      agent_route=NULL,file_observed=NULL,tool_outcome=NULL,source_owner=NULL,
      source_event_id=NULL,discovery_grant_id=NULL,cache_epoch=NULL,guidance_run_id=NULL,window_id=NULL,prefix_hash=NULL,
      operation_hash=NULL,policy_version=NULL,policy_content_hash=NULL,guidance_only=NULL,reconciliation=NULL WHERE run_id=?`)
      .run(...clearAttemptOnRedaction, run.run_id!);
    db.prepare(`UPDATE request_assemblies SET route=NULL,model=NULL,policy_hash=NULL,estimator=NULL,identity_hash=NULL,
      payload_hash=NULL,budget=NULL,sources=NULL,used_memories=NULL,intent_event_id=NULL,intent_hash=NULL,zones=NULL,
      selection=NULL,degradation=NULL,claim_head_event_id=NULL,context=NULL,capture_phase=NULL,fallback_ordinal=NULL WHERE run_id=?`).run(run.run_id!);
    db.prepare('UPDATE request_attempts SET payload_hash=NULL,encoding=NULL,hash_algorithm=NULL,adapter_version=NULL WHERE run_id=?').run(run.run_id!);
    db.prepare(`UPDATE request_runs SET state='sealed',redacted=1,budget='{}',budget_hash=NULL,
      context_limit=NULL,output_reserve=NULL,safety_margin=NULL,max_model_attempts=NULL,max_tool_calls=NULL,
      max_total_tokens=NULL,wall_clock_ms=NULL,tool_timeout_ms=NULL,authorization_id='',
      intent_event_id=NULL,intent_hash=NULL,related_run_id=NULL WHERE run_id=?`).run(run.run_id!);
    db.prepare("UPDATE execution_streams SET redacted=1,authorization_id=CASE WHEN owner_kind='session' THEN authorization_id ELSE '' END WHERE stream_id=?").run(run.stream_id!);
    if (run.owner_kind === 'job' && plan.tokens.has(String(run.owner_id))) {
      const owner = randomUUID();
      db.prepare('UPDATE execution_streams SET owner_id=?,authorization_id=? WHERE stream_id=?').run(owner, '', run.stream_id!);
      db.prepare('UPDATE request_runs SET owner_id=? WHERE stream_id=? AND redacted=1').run(owner, run.stream_id!);
    }
  }
  for (const attemptId of plan.rotateAttempts) {
    const identity = randomUUID();
    for (const table of ['execution_events', 'request_attempts', 'request_events'])
      db.prepare(`UPDATE ${table} SET attempt_id=? WHERE attempt_id=?`).run(identity, attemptId);
  }
  // Every controlled snapshot can reproduce an earlier database/source state. Its exact
  // file inventory is retained by the operation before catalog references are removed.
  check(!db.prepare('SELECT 1 FROM store_snapshots UNION ALL SELECT 1 FROM store_restores LIMIT 1').get(), 'purge-database-postcondition-failed');
  for (const { table, row, value } of plan.recoveryUpdates) {
    if (table === 'store_recovery_sessions') {
      db.prepare('UPDATE store_recovery_sessions SET prefix_bytes=NULL,prefix_key=NULL,digest=? WHERE rowid=?').run(value, row._rowid!);
    } else db.prepare('UPDATE store_recovery_events SET purged_owners_hash=? WHERE operation_id=?').run(value, row.operation_id!);
  }
  for (const row of plan.selected.get('store_owner_issues') ?? [])
    check(!db.prepare('SELECT 1 FROM store_owner_issues WHERE kind=? AND owner_id=?').get(row.kind!, row.owner_id!), 'purge-database-postcondition-failed');
  for (const row of plan.selected.get('store_recovery_owner_seals') ?? [])
    check(!db.prepare('SELECT 1 FROM store_recovery_owner_seals WHERE owner_key=?').get(row.owner_key!), 'purge-database-postcondition-failed');
  for (const row of plan.selected.get('store_recovered_owners') ?? [])
    check(!db.prepare('SELECT 1 FROM store_recovered_owners WHERE kind=? AND owner_id=?').get(row.kind!, row.owner_id!), 'purge-database-postcondition-failed');
  for (const row of plan.selected.get('store_recovery_reads') ?? [])
    check(!db.prepare('SELECT 1 FROM store_recovery_reads WHERE operation_id=? AND session_id=? AND read_key=?')
      .get(row.operation_id!, row.session_id!, row.read_key!), 'purge-database-postcondition-failed');
  for (const { table, row, value } of plan.recoveryUpdates) {
    const applied = table === 'store_recovery_sessions'
      ? db.prepare(`SELECT 1 FROM store_recovery_sessions WHERE operation_id=? AND session_id=? AND project_id IS ?
          AND prefix_bytes IS NULL AND prefix_key IS NULL AND digest=?`).get(row.operation_id!, row.session_id!, row.project_id!, value)
      : db.prepare('SELECT 1 FROM store_recovery_events WHERE operation_id=? AND purged_owners_hash=?').get(row.operation_id!, value);
    check(applied, 'purge-database-postcondition-failed');
  }
  db.exec("INSERT INTO search_fts(search_fts) VALUES ('rebuild')");
  for (const id of cleanProjects) db.prepare('UPDATE source_projection_health SET dirty=0 WHERE project_id=?').run(id);
  for (const run of plan.selected.get('request_runs') ?? []) {
    check(db.prepare("SELECT 1 FROM request_runs WHERE run_id=? AND redacted=1 AND state='sealed' AND budget='{}' AND authorization_id='' AND intent_hash IS NULL AND intent_event_id IS NULL AND related_run_id IS NULL").get(run.run_id!), 'purge-database-postcondition-failed');
    check(!db.prepare('SELECT 1 FROM request_events WHERE run_id=? AND (payload IS NOT NULL OR hash IS NOT NULL)').get(run.run_id!), 'purge-database-postcondition-failed');
    check(!db.prepare('SELECT 1 FROM request_attempts WHERE run_id=? AND (payload_hash IS NOT NULL OR encoding IS NOT NULL OR hash_algorithm IS NOT NULL OR adapter_version IS NOT NULL)').get(run.run_id!), 'purge-database-postcondition-failed');
    check(!db.prepare(`SELECT 1 FROM request_assemblies WHERE run_id=? AND (sources IS NOT NULL OR used_memories IS NOT NULL
      OR payload_hash IS NOT NULL OR identity_hash IS NOT NULL OR claim_head_event_id IS NOT NULL OR context IS NOT NULL
      OR capture_phase IS NOT NULL OR fallback_ordinal IS NOT NULL
      OR selection IS NOT NULL OR zones IS NOT NULL OR intent_hash IS NOT NULL OR intent_event_id IS NOT NULL)`).get(run.run_id!), 'purge-database-postcondition-failed');
  }
  check(db.prepare('PRAGMA foreign_key_check').all().length === 0, 'purge-database-postcondition-failed');
  for (const table of PURGE_DATABASE_INVENTORY.content) {
    for (const row of db.prepare(`SELECT * FROM ${table}`).all()) {
      if (table === 'memory_events' && row.record_id === null) continue;
      if (plan.affectedRequests.payloadRefs.size || plan.affectedRequests.assemblyRefs.size)
        check(!citesRequest(copyReferences(row, plan.evidence.sources, plan.evidence), plan.affectedRequests), 'purge-database-postcondition-failed');
      const values = dependencyValues(contentDependencies(table, row), plan.qualifiedSources, plan.evidence);
      check(!values.some(value => plan.tokens.has(value)), 'purge-database-postcondition-failed');
      if (table === 'owner_policies') check(!policyContainsCopy(copyReferences(String(row.body), plan.evidence.sources, plan.evidence, true),
        plan.policyRecordIds, plan.policyCopyMarkers), 'purge-database-postcondition-failed');
    }
  }
}
