import { closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, writeSync } from 'node:fs';
import type { ControlledFile } from '../context/file-contract.ts';
import type { BoundFile, BoundSource } from './probe-store.ts';
import type { StoreSnapshot, SnapshotFile } from './snapshots.ts';
import { sameFile } from './probe-store.ts';
import type { DatabaseSync } from 'node:sqlite';
import { check, sha256 } from '../contracts.ts';
import type { SourceAck } from '../contracts.ts';

export interface SnapshotRecoveryReceipt {
  schema: 'store/recovered-from-snapshot@v1'; operationId: string; outcome: 'recovered_with_gap'; createdAt: string;
}
// These are internal read witnesses, separate from the content-free owner receipt.
export type RecoverySourceReads = Record<string, string[]>;
type StoredRecovery = { receipt: SnapshotRecoveryReceipt; sourceReads?: RecoverySourceReads };
export function storedRecovery(bytes: string, digest: unknown): StoredRecovery {
  check(sha256(bytes) === digest, 'snapshot-recovery-evidence-gap');
  const value = JSON.parse(bytes);
  return 'receipt' in value ? value : { receipt: value };
}
export function recoveryReadKey(operationId: string, sessionId: string, hash: string): string {
  return sha256(JSON.stringify([operationId, sessionId, hash]));
}

// A restore may be older than the source carrier. Only a positive proof for the exact
// archived bytes can survive the loss of the request that originally restricted them.
function priorReadCoverage(db: DatabaseSync, sessionId: string): { operationId: string; keys: Set<string> } | null {
  if (!db.prepare("SELECT 1 FROM store_recovered_owners WHERE kind='session' AND owner_id=?").get(sessionId)) return null;
  for (const row of db.prepare('SELECT * FROM store_recovery_events ORDER BY rowid DESC').all()) {
    const recovery = storedRecovery(String(row.receipt), row.digest);
    const keys = recovery.sourceReads?.[sessionId];
    if (keys) return { operationId: String(row.operation_id), keys: new Set(keys) };
  }
  // Legacy recovery did not bind this carrier to any access evidence.
  return { operationId: '', keys: new Set() };
}

export function recoveryAllowsRead(db: DatabaseSync, ref: SourceAck): boolean {
  const prior = priorReadCoverage(db, ref.binding.sessionId);
  return !prior || prior.keys.has(recoveryReadKey(prior.operationId, ref.binding.sessionId, ref.hash));
}

export function readableSourceHashes(db: DatabaseSync, owner: BoundSource, bytes: Buffer): string[] {
  const { sessionId } = owner.binding;
  const lines = bytes.toString('utf8').split('\n').slice(1).filter(line => line.length && !/^ +$/u.test(line));
  const hashes = lines.map(line => sha256(line)), prior = priorReadCoverage(db, sessionId);
  if (prior) return hashes.filter(hash => prior.keys.has(recoveryReadKey(prior.operationId, sessionId, hash)));

  const session = db.prepare('SELECT * FROM sessions WHERE session_id=?').get(sessionId);
  if (!session || session.source_path !== owner.source.path || session.source_dev !== owner.source.identity.dev
    || session.source_ino !== owner.source.identity.ino || session.branch_id !== owner.binding.branchId
    || session.owner_id !== owner.binding.ownerId || session.host_id !== owner.binding.hostId) return [];
  const witnesses = db.prepare("SELECT source_event_id,payload,payload_hash FROM source_appends WHERE source_owner=? AND status='durable' ORDER BY ordinal").all(sessionId);
  if (witnesses.length !== lines.length) return [];
  const restricted = new Set<string>();
  const runs = db.prepare("SELECT run_id,redacted FROM request_runs WHERE owner_kind='session' AND owner_id=?").all(sessionId);
  for (const run of runs) {
    const events = db.prepare('SELECT seq,kind,payload,hash FROM request_events WHERE run_id=? ORDER BY seq').all(run.run_id!);
    if (run.redacted || !events.length || events[0]!.kind !== 'run-authorized') return [];
    for (const [index, row] of events.entries()) {
      if (row.seq !== index + 1 || typeof row.payload !== 'string' || sha256(row.payload) !== row.hash) return [];
      const event = JSON.parse(row.payload).event;
      if (event?.kind === 'source-access' && (event.discoveryGrantId || event.sourceGrantIds?.length)) {
        if (event.binding.sessionId !== sessionId) return [];
        restricted.add(event.sourceEventId);
      }
    }
  }
  const readable: string[] = [];
  for (const [index, row] of witnesses.entries()) {
    if (sha256(String(row.payload)) !== row.payload_hash) return [];
    const ack = JSON.parse(String(row.payload)) as SourceAck;
    if (ack.schema !== 'cli-source-ack@1' || ack.status !== 'durable' || ack.hash !== hashes[index]
      || ack.eventId !== row.source_event_id || ack.binding.sessionId !== sessionId
      || ack.binding.branchId !== owner.binding.branchId || ack.binding.ownerId !== owner.binding.ownerId
      || ack.binding.hostId !== owner.binding.hostId) return [];
    if (!restricted.has(ack.eventId)) readable.push(ack.hash);
  }
  return readable;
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
