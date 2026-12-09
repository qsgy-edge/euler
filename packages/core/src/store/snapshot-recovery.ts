import { closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, writeSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { ControlledFile } from '../context/file-contract.ts';
import type { BoundFile, BoundSource } from './probe-store.ts';
import type { StoreSnapshot, SnapshotFile } from './snapshots.ts';
import { sameFile } from './probe-store.ts';
import type { DatabaseSync } from 'node:sqlite';
import { parseAnalysisArtifact } from '../context/analysis-artifacts.ts';
import { check, sameBinding, sha256 } from '../contracts.ts';
import type { SourceAck } from '../contracts.ts';

export interface SnapshotRecoveryReceipt {
  schema: 'store/recovered-from-snapshot@v1'; operationId: string; outcome: 'recovered_with_gap'; createdAt: string;
}
// These are internal read witnesses, separate from the content-free owner receipt.
interface SourceReadCoverage { local: string[]; restricted: string[]; projectId: string | null }
// Legacy arrays did not certify report dependencies or the project of a post-bind entry.
export type RecoverySourceReads = Record<string, SourceReadCoverage | string[]>;
type StoredRecovery = { receipt: SnapshotRecoveryReceipt; sourceReads?: RecoverySourceReads };
export function storedRecovery(bytes: string, digest: unknown): StoredRecovery {
  check(sha256(bytes) === digest, 'snapshot-recovery-evidence-gap');
  const value = JSON.parse(bytes);
  return 'receipt' in value ? value : { receipt: value };
}
export function recoveryReadKey(operationId: string, sessionId: string, hash: string): string {
  return sha256(JSON.stringify([operationId, sessionId, hash]));
}

function previousCoverage(db: DatabaseSync, sessionId: string) {
  if (!db.prepare("SELECT 1 FROM store_recovered_owners WHERE kind='session' AND owner_id=?").get(sessionId)) return null;
  // Each restore covers every surviving archive. Missing proof in the newest operation cannot fall back to an older grant.
  const row = db.prepare('SELECT operation_id,receipt,digest FROM store_recovery_events ORDER BY rowid DESC LIMIT 1').get();
  const entry = row && storedRecovery(String(row.receipt), row.digest).sourceReads?.[sessionId];
  if (row && entry && !Array.isArray(entry)) return { operationId: String(row.operation_id), entry };
  return { operationId: '', entry: { local: [], restricted: [], projectId: null } as SourceReadCoverage };
}

export function recoveryReadProject(db: DatabaseSync, sessionId: string): string | null {
  return previousCoverage(db, sessionId)?.entry.projectId ?? null;
}
export function recoveryAllowsRead(db: DatabaseSync, ref: SourceAck, publishedEvidence = false): boolean {
  const prior = previousCoverage(db, ref.binding.sessionId);
  if (!prior) return true;
  const key = recoveryReadKey(prior.operationId, ref.binding.sessionId, ref.hash);
  return prior.entry.local.includes(key) || publishedEvidence && prior.entry.restricted.includes(key);
}

// Only the database owning these exact carrier bytes can attest their original scope.
function classifyArchive(db: DatabaseSync, owner: BoundSource, lines: string[]): SourceReadCoverage {
  const { sessionId } = owner.binding, empty = { local: [], restricted: [], projectId: null };
  const prior = previousCoverage(db, sessionId);
  if (prior) {
    const match = (keys: string[]) => {
      const selected = new Set(keys);
      return lines.map(line => sha256(line)).filter(hash => selected.has(recoveryReadKey(prior.operationId, sessionId, hash)));
    };
    return { local: match(prior.entry.local), restricted: match(prior.entry.restricted), projectId: prior.entry.projectId };
  }
  const session = db.prepare('SELECT * FROM sessions WHERE session_id=?').get(sessionId);
  if (!session || session.source_path !== owner.source.path || session.source_dev !== owner.source.identity.dev
    || session.source_ino !== owner.source.identity.ino || session.branch_id !== owner.binding.branchId || session.project_id !== owner.binding.projectId
    || session.owner_id !== owner.binding.ownerId || session.host_id !== owner.binding.hostId) return empty;
  const confirmed = db.prepare('SELECT * FROM session_project_bindings WHERE session_id=?').get(sessionId);
  const projectId = confirmed ? String(confirmed.project_id) : owner.binding.projectId;
  const witnesses = db.prepare("SELECT ordinal,source_event_id,payload,payload_hash FROM source_appends WHERE source_owner=? AND status='durable' ORDER BY ordinal").all(sessionId);
  if (witnesses.length !== lines.length) return empty;
  const limited = new Set<string>();
  for (const run of db.prepare("SELECT run_id,redacted FROM request_runs WHERE owner_kind='session' AND owner_id=?").all(sessionId)) {
    const events = db.prepare('SELECT seq,kind,payload,hash FROM request_events WHERE run_id=? ORDER BY seq').all(run.run_id!);
    if (run.redacted || !events.length || events[0]!.kind !== 'run-authorized') return empty;
    let scoped = false;
    for (const [index, row] of events.entries()) {
      if (row.seq !== index + 1 || typeof row.payload !== 'string' || sha256(row.payload) !== row.hash) return empty;
      const event = JSON.parse(row.payload).event;
      if (event?.kind === 'opened') scoped = Boolean(event.discoveryGrantId);
      if (event?.kind === 'source-access' && (event.discoveryGrantId || event.sourceGrantIds?.length)) {
        if (event.binding.sessionId !== sessionId) return empty;
        limited.add(event.sourceEventId);
      }
      const output = event?.kind === 'response' ? event.source : event?.kind === 'tool-result' ? event.result.source : null;
      if (scoped && output && !limited.has(output.eventId)) return empty;
    }
  }
  let sawConfirmation = false;
  const local = new Set<string>(), restricted: string[] = [];
  for (const [index, row] of witnesses.entries()) {
    if (sha256(String(row.payload)) !== row.payload_hash) return empty;
    const ack = JSON.parse(String(row.payload)) as SourceAck;
    const line = lines[index]!, event = JSON.parse(line);
    const expectedProject = confirmed && Number(row.ordinal) > Number(confirmed.source_cut) ? projectId : owner.binding.projectId;
    if (event.schema !== 'cli-input@1' || ack.schema !== 'cli-source-ack@1' || ack.status !== 'durable' || ack.hash !== sha256(line)
      || ack.eventId !== row.source_event_id || ack.eventId !== event.eventId || ack.contentHash !== sha256(event.text)
      || ack.locator !== `cli-jsonl@1/${sessionId}/${event.eventId}`
      || ack.byteLength !== Buffer.byteLength(line) || !sameBinding(ack.binding, { ...owner.binding, projectId: expectedProject })
      || (event.projectId === undefined ? owner.binding.projectId : event.projectId) !== expectedProject) return empty;
    if (confirmed && confirmed.confirmation === row.payload) {
      const root = confirmed.root_json === null ? null : JSON.parse(String(confirmed.root_json)).path;
      const command = event.role === 'user' && event.text.startsWith('/bind ') ? JSON.parse(event.text.slice(6)) : null;
      // Binding already validated the supplied path against the real root. The read witness must not reopen a
      // former workspace or require its owner's spelling (case, dot segments or aliases) to be canonical.
      sawConfirmation = expectedProject === null && command?.projectId === projectId
        && (root === null && command.root === null || typeof root === 'string' && isAbsolute(root)
          && typeof command.root === 'string' && isAbsolute(command.root))
        && sha256(JSON.stringify([sessionId, projectId, confirmed.confirmation, confirmed.root_json, confirmed.task_id, confirmed.source_cut])) === confirmed.authority_hash;
    }
    let isLocal = !limited.has(ack.eventId);
    if (isLocal && event.role === 'assistant') {
      // A report can depend on discovery without having been produced by an AgentRun.
      // Its exact earlier raw sources must themselves have been admitted as local.
      const artifact = parseAnalysisArtifact(event.text);
      if (artifact) {
        const { task, evidence, supersedes } = artifact.header;
        const localRef = (ref: SourceAck) => sameBinding(ref.binding, ack.binding) && local.has(ref.hash);
        isLocal = localRef(task) && (!supersedes || localRef(supersedes)) && evidence.every(item =>
          item.projectId === expectedProject && ('ref' in item.request ? localRef(item.request.ref) : !item.request.grantId));
      }
    }
    if (isLocal) local.add(ack.hash);
    else restricted.push(ack.hash);
  }
  return confirmed && !sawConfirmation ? empty : { local: [...local], restricted, projectId };
}

export function freezeSourceReads(operationId: string, db: DatabaseSync, current: DatabaseSync, owner: BoundSource, bytes: Buffer): SourceReadCoverage {
  const { sessionId } = owner.binding;
  const [header, ...rows] = bytes.toString('utf8').split('\n');
  const empty = { local: [], restricted: [], projectId: null };
  const identity = JSON.parse(header!);
  if (identity.schema !== 'cli-session@1' || !sameBinding(identity.binding, owner.binding)) return empty;
  let coverage: SourceReadCoverage;
  try {
    coverage = classifyArchive(db, owner, rows.filter(line => line && !/^ +$/u.test(line)));
  } catch (error) {
    // Malformed historical envelopes or report headers supply no read proof; actual database and I/O failures still surface.
    if (error instanceof SyntaxError || error instanceof TypeError || error instanceof Error
      && ['analysis-artifact-integrity', 'invalid-identity'].includes(error.message)) return empty;
    throw error;
  }
  const prior = db === current ? null : previousCoverage(current, sessionId);
  const key = (hash: string) => recoveryReadKey(operationId, sessionId, hash);
  if (!prior) return { ...coverage, local: coverage.local.map(key), restricted: coverage.restricted.map(key) };
  const local = new Set(prior.entry.local), restricted = new Set(prior.entry.restricted);
  const result: SourceReadCoverage = { ...empty, projectId: coverage.projectId === prior.entry.projectId ? coverage.projectId : null };
  for (const [group, hashes] of [['local', coverage.local], ['restricted', coverage.restricted]] as const) for (const hash of hashes) {
    const earlier = recoveryReadKey(prior.operationId, sessionId, hash);
    if (group === 'local' && local.has(earlier)) result.local.push(key(hash));
    else if (local.has(earlier) || restricted.has(earlier)) result.restricted.push(key(hash));
  }
  return result;
}

export interface SnapshotRecoveryPlan {
  operationId: string; snapshot: StoreSnapshot; original: BoundFile; stage: BoundFile;
  originals: SnapshotFile[]; sources: BoundSource[]; sourceReads?: RecoverySourceReads; controlledFiles: ControlledFile[]; receipt: SnapshotRecoveryReceipt;
  owners: { kind: 'session' | 'job' | 'maintenance' | 'migration'; ownerId: string }[];
}
export interface SnapshotRecoveryPreparation {
  operationId: string; snapshot: StoreSnapshot; original: { path: string; identity: BoundFile['identity'] | null };
  files: Pick<SnapshotFile, 'source' | 'name' | 'role'>[]; sources: BoundSource[]; controlledFiles: ControlledFile[]; receipt: SnapshotRecoveryReceipt;
}
export function recoveryFileNames(recovery: SnapshotRecoveryPlan | SnapshotRecoveryPreparation): string[] {
  const files = 'originals' in recovery ? recovery.originals : recovery.files;
  return [...files.map(file => file.name), 'store.sqlite-wal',
    'restore.sqlite', 'restore.sqlite-wal', 'restore.sqlite-shm', 'restore.sqlite-journal'];
}

/** Existing resources keep their identity; interruption is resumed under the closed Store fence. */
export function restoreFile(file: BoundFile, bytes: Uint8Array): void {
  sameFile(file.path, file.identity);
  const fd = openSync(file.path, 'r+');
  try {
    const stat = fstatSync(fd, { bigint: true });
    check(stat.dev.toString() === file.identity.dev && stat.ino.toString() === file.identity.ino, 'file-identity-changed');
    ftruncateSync(fd, 0);
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset, offset);
      check(written > 0, 'snapshot-restore-short-write');
      offset += written;
    }
    fsyncSync(fd);
  } finally { closeSync(fd); }
  sameFile(file.path, file.identity);
}
