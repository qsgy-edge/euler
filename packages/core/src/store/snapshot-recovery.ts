import { closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, writeSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { ControlledFile } from '../context/file-contract.ts';
import type { BoundFile, BoundSource } from './probe-store.ts';
import type { StoreSnapshot, SnapshotFile } from './snapshots.ts';
import { sameFile } from './probe-store.ts';
import type { DatabaseSync } from 'node:sqlite';
import { parseAnalysisArtifact } from '../context/analysis-artifacts.ts';
import { check, sameBinding, sha256, uuid } from '../contracts.ts';
import type { SourceAck } from '../contracts.ts';

export interface SnapshotRecoveryReceipt {
  schema: 'store/recovered-from-snapshot@v1'; operationId: string; outcome: 'recovered_with_gap'; createdAt: string;
}
// These are internal read witnesses, separate from the content-free owner receipt.
interface SourceReadCoverage { local: string[]; restricted: string[]; projectId: string | null; prefix?: { bytes: number; key: string } }
// Legacy arrays did not certify report dependencies or the project of a post-bind entry.
export type RecoverySourceReads = Record<string, SourceReadCoverage | string[]>;
type StoredRecovery = { receipt: SnapshotRecoveryReceipt; sourceReads?: RecoverySourceReads };
function readLegacyCoverage(row: Record<string, unknown>): RecoverySourceReads {
  check(row.digest === sha256(JSON.stringify([row.operation_id, row.coverage])), 'snapshot-recovery-evidence-gap');
  return JSON.parse(String(row.coverage));
}

export function recoverySessionDigest(op: unknown, session: unknown, project: unknown, bytes: unknown, key: unknown) {
  return sha256(JSON.stringify([op, session, project, bytes, key]));
}

function checkedSession(row: Record<string, unknown>): SourceReadCoverage {
  check(row.digest === recoverySessionDigest(row.operation_id, row.session_id, row.project_id, row.prefix_bytes, row.prefix_key),
    'snapshot-recovery-evidence-gap');
  return { local: [], restricted: [], projectId: row.project_id as string | null,
    ...(row.prefix_key === null ? {} : { prefix: { bytes: Number(row.prefix_bytes), key: String(row.prefix_key) } }) };
}

function checkedAccess(row: Record<string, unknown>): 'local' | 'restricted' {
  check((row.access === 'local' || row.access === 'restricted')
    && row.digest === sha256(JSON.stringify([row.operation_id, row.session_id, row.read_key, row.access])), 'snapshot-recovery-evidence-gap');
  return row.access;
}

function sessionReads(db: DatabaseSync, operationId: string, sessionId: string, coverage: SourceReadCoverage) {
  for (const row of db.prepare('SELECT * FROM store_recovery_reads WHERE operation_id=? AND session_id=? ORDER BY read_key').all(operationId, sessionId))
    coverage[checkedAccess(row)].push(String(row.read_key));
  return coverage;
}

// Arrays in older plans certify neither local reads nor publication dependencies.
function normalizedReads(reads: RecoverySourceReads = {}) {
  return Object.fromEntries(Object.keys(reads).sort().map(id => {
    const entry = reads[id]!;
    if (Array.isArray(entry)) return [id, { local: [], restricted: [], projectId: null }];
    return [id, { local: [...new Set(entry.local)].sort(), restricted: [...new Set(entry.restricted)].sort(),
      projectId: entry.projectId, ...(entry.prefix ? { prefix: { bytes: entry.prefix.bytes, key: entry.prefix.key } } : {}) }];
  })) as Record<string, SourceReadCoverage>;
}

export function recoveryReadDigest(reads?: RecoverySourceReads) {
  return sha256(JSON.stringify(normalizedReads(reads)));
}

// Older prepared operations may have classified less of the archive. Intersect
// with their ceiling only after independently classifying the frozen bytes.
export function limitLegacyReadCoverage(reads: RecoverySourceReads, ceiling: RecoverySourceReads, originalStoreSchemaVersion?: number) {
  const limits = normalizedReads(ceiling);
  for (const [id, entry] of Object.entries(normalizedReads(reads))) {
    const listed = ceiling[id];
    if (originalStoreSchemaVersion === 34 && Array.isArray(listed)) {
      // The old list supplies membership only. Scope and binding come from the frozen archive.
      const keys = new Set(listed), local = entry.local.filter(key => keys.has(key));
      reads[id] = { local, restricted: [], projectId: local.length ? entry.projectId : null };
      continue;
    }
    const limit = limits[id];
    const local = new Set(limit?.local), restricted = new Set(limit?.restricted);
    reads[id] = { projectId: entry.projectId === limit?.projectId ? entry.projectId : null,
      local: entry.local.filter(key => local.has(key)),
      restricted: [...entry.restricted.filter(key => local.has(key) || restricted.has(key)), ...entry.local.filter(key => restricted.has(key))],
      ...(entry.prefix && entry.prefix.bytes === limit?.prefix?.bytes && entry.prefix.key === limit.prefix.key ? { prefix: entry.prefix } : {}) };
  }
}

export function storedReads(db: DatabaseSync, operationId: string): RecoverySourceReads {
  const reads: RecoverySourceReads = {};
  for (const row of db.prepare('SELECT * FROM store_recovery_sessions WHERE operation_id=?').all(operationId)) {
    const id = String(row.session_id);
    reads[id] = sessionReads(db, operationId, id, checkedSession(row));
  }
  return reads;
}

export function writeRecoveryReads(db: DatabaseSync, operationId: string, reads: RecoverySourceReads) {
  const normalized = normalizedReads(reads);
  const session = db.prepare('INSERT INTO store_recovery_sessions VALUES (?,?,?,?,?,?)');
  const entry = db.prepare('INSERT INTO store_recovery_reads VALUES (?,?,?,?,?)');
  for (const [id, coverage] of Object.entries(normalized)) {
    uuid(id);
    if (coverage.projectId !== null) uuid(coverage.projectId);
    const bytes = coverage.prefix?.bytes ?? null, key = coverage.prefix?.key ?? null;
    session.run(operationId, id, coverage.projectId, bytes, key, recoverySessionDigest(operationId, id, coverage.projectId, bytes, key));
    for (const access of ['local', 'restricted'] as const) for (const hash of coverage[access])
      entry.run(operationId, id, hash, access, sha256(JSON.stringify([operationId, id, hash, access])));
  }
}

function checkedEvent(operationId: string, bytes: string, digest: unknown, legacy = false): StoredRecovery {
  check(sha256(bytes) === digest, 'snapshot-recovery-evidence-gap');
  const value = JSON.parse(bytes);
  const receipt = legacy && 'receipt' in value ? value.receipt : value;
  check(Object.keys(receipt).sort().join(',') === 'createdAt,operationId,outcome,schema' && receipt.operationId === operationId
    && receipt.schema === 'store/recovered-from-snapshot@v1' && receipt.outcome === 'recovered_with_gap'
    && typeof receipt.createdAt === 'string', 'snapshot-recovery-evidence-gap');
  return legacy ? { receipt, sourceReads: value.sourceReads } : { receipt };
}

function storedRecovery(db: DatabaseSync, operationId: string, bytes: string, digest: unknown): StoredRecovery {
  const version = db.prepare('PRAGMA user_version').get()!.user_version;
  const event = checkedEvent(operationId, bytes, digest, version === 34);
  if (version === 34) return event;
  const { receipt } = event;
  if (Number(version) < 37) {
    const row = db.prepare('SELECT * FROM store_recovery_reads WHERE operation_id=?').get(operationId);
    return row ? { receipt, sourceReads: readLegacyCoverage(row) } : { receipt };
  }
  return { receipt, sourceReads: storedReads(db, operationId) };
}
// Only the private stage is replaced. In particular a wider historical read scope in
// the selected snapshot may never override the current recovery control history.
export function copyRecoveryHistory(current: DatabaseSync, stage: DatabaseSync) {
  recoveryReceipts(current);
  stage.function('euler_purge_writer', () => 1);
  try { stage.exec('DELETE FROM store_owner_issues; DELETE FROM store_recovery_owner_seals; DELETE FROM store_recovered_owners; DELETE FROM store_recovery_reads; DELETE FROM store_recovery_sessions; DELETE FROM store_recovery_events'); }
  finally { stage.function('euler_purge_writer', () => 0); }
  const wrappedReceipts = current.prepare('PRAGMA user_version').get()!.user_version === 34;
  for (const row of current.prepare('SELECT * FROM store_recovery_events ORDER BY rowid').all()) {
    const id = String(row.operation_id), bytes = String(row.receipt);
    const { receipt } = checkedEvent(id, bytes, row.digest, wrappedReceipts);
    const canonical = 'receipt' in JSON.parse(bytes) ? JSON.stringify(receipt) : bytes;
    stage.prepare('INSERT INTO store_recovery_events VALUES (?,?,?,?)').run(id, canonical, sha256(canonical), row.purged_owners_hash!);
  }
  for (const row of current.prepare('SELECT * FROM store_recovered_owners').all())
    sealRecoveryOwner(stage, String(row.kind), String(row.owner_id), String(row.operation_id));
}

export function recoveryOwnerKey(kind: string, id: string) {
  return sha256(JSON.stringify([kind, id]));
}

export function sealRecoveryOwner(db: DatabaseSync, kind: string, id: string, operationId: string) {
  const result = db.prepare('INSERT INTO store_recovered_owners VALUES (?,?,?) ON CONFLICT(kind,owner_id) DO NOTHING').run(kind, id, operationId);
  if (result.changes) db.prepare('INSERT INTO store_recovery_owner_seals VALUES (?,?)').run(recoveryOwnerKey(kind, id), operationId);
}

export function ownerIssueDigest(kind: string, id: string, operationId: string, purpose: string) {
  return sha256(JSON.stringify([kind, id, operationId, purpose]));
}

export function ownerRecoveryReceipt(db: DatabaseSync, kind: string, id: string) {
  const marker = db.prepare('SELECT operation_id FROM store_recovered_owners WHERE kind=? AND owner_id=?').get(kind, id);
  const seal = db.prepare('SELECT operation_id FROM store_recovery_owner_seals WHERE owner_key=?').get(recoveryOwnerKey(kind, id));
  check(marker?.operation_id === seal?.operation_id, 'snapshot-recovery-evidence-gap');
  if (!marker) {
    const latest = db.prepare('SELECT operation_id FROM store_recovery_events ORDER BY rowid DESC LIMIT 1').get();
    if (!latest) return undefined;
    if (kind === 'session') {
      const session = db.prepare('SELECT registered_after_recovery FROM sessions WHERE session_id=?').get(id);
      check(session?.registered_after_recovery === latest.operation_id, 'snapshot-recovery-evidence-gap');
    } else {
      const issue = db.prepare('SELECT operation_id,purpose,digest FROM store_owner_issues WHERE kind=? AND owner_id=?').get(kind, id);
      check(issue && issue.purpose === 'worker' && issue.operation_id === latest.operation_id
        && issue.digest === ownerIssueDigest(kind, id, String(latest.operation_id), 'worker'), 'snapshot-recovery-evidence-gap');
    }
    return undefined;
  }
  const event = db.prepare('SELECT receipt,digest FROM store_recovery_events WHERE operation_id=?').get(marker.operation_id!);
  check(event, 'snapshot-recovery-evidence-gap');
  return checkedEvent(String(marker.operation_id), String(event.receipt), event.digest).receipt;
}

export function recoveryReadKey(operationId: string, sessionId: string, hash: string): string {
  return sha256(JSON.stringify([operationId, sessionId, hash]));
}

export function readRecoveryPlanMetadata(row: Record<string, unknown>): SnapshotRecoveryPlan {
  check(sha256(String(row.payload)) === row.digest, 'snapshot-recovery-evidence-gap');
  const plan = JSON.parse(String(row.payload)) as SnapshotRecoveryPlan;
  check(plan.operationId === row.operation_id && plan.snapshot.id === row.snapshot_id
    && plan.receipt.operationId === plan.operationId && plan.receipt.schema === 'store/recovered-from-snapshot@v1'
    && plan.receipt.outcome === 'recovered_with_gap' && Array.isArray(plan.owners) && Array.isArray(plan.sources), 'snapshot-recovery-evidence-gap');
  for (const owner of plan.owners) {
    check(['session', 'job', 'maintenance', 'migration'].includes(owner.kind), 'snapshot-recovery-evidence-gap');
    uuid(owner.ownerId);
  }
  return plan;
}

export function recoveryReceipts(db: DatabaseSync): Map<string, SnapshotRecoveryReceipt> {
  const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
  const latest = db.prepare('SELECT operation_id FROM store_recovery_events ORDER BY rowid DESC LIMIT 1').get()?.operation_id;
  if (version >= 38) check(!db.prepare('SELECT 1 FROM store_recovery_sessions WHERE operation_id IS NOT ? LIMIT 1').get(latest ?? null), 'snapshot-recovery-evidence-gap');
  const expected = new Map<string, Set<string>>(), receipts = new Map<string, SnapshotRecoveryReceipt>();
  for (const row of db.prepare(`SELECT r.*,e.receipt AS recovery_receipt,e.digest AS recovery_digest
    FROM store_restores r JOIN store_recovery_events e ON e.operation_id=r.operation_id`).all()) {
    const plan = readRecoveryPlanMetadata(row);
    const saved = storedRecovery(db, plan.operationId, String(row.recovery_receipt), row.recovery_digest);
    let matches: boolean;
    if (version >= 38) matches = plan.sourceReads === undefined && (plan.operationId !== latest || plan.readSetDigest === recoveryReadDigest(saved.sourceReads));
    else if (version === 37) matches = recoveryReadDigest(plan.sourceReads) === recoveryReadDigest(saved.sourceReads);
    else matches = JSON.stringify(plan.sourceReads) === JSON.stringify(saved.sourceReads);
    check(JSON.stringify(plan.receipt) === JSON.stringify(saved.receipt) && matches,
      'snapshot-recovery-evidence-gap');
    receipts.set(plan.operationId, plan.receipt);
    for (const owner of plan.owners) {
      const key = `${owner.kind}/${owner.ownerId}`;
      const operations = expected.get(key) ?? new Set<string>();
      operations.add(plan.operationId); expected.set(key, operations);
    }
  }
  for (const row of db.prepare(`SELECT * FROM store_recovery_events e WHERE NOT EXISTS
    (SELECT 1 FROM store_restores r WHERE r.operation_id=e.operation_id)`).all()) {
    const owners = db.prepare('SELECT kind,owner_id FROM store_recovered_owners WHERE operation_id=? ORDER BY kind,owner_id').all(row.operation_id!);
    check(row.purged_owners_hash !== null && row.purged_owners_hash === sha256(JSON.stringify(owners))
      && sha256(String(row.receipt)) === row.digest, 'snapshot-recovery-evidence-gap');
    const { receipt } = storedRecovery(db, String(row.operation_id), String(row.receipt), row.digest);
    check(receipt.schema === 'store/recovered-from-snapshot@v1' && receipt.operationId === row.operation_id
      && receipt.outcome === 'recovered_with_gap', 'snapshot-recovery-evidence-gap');
    receipts.set(receipt.operationId, receipt);
    for (const owner of owners) {
      const key = `${String(owner.kind)}/${String(owner.owner_id)}`, operations = expected.get(key) ?? new Set<string>();
      operations.add(receipt.operationId); expected.set(key, operations);
    }
  }
  const result = new Map<string, SnapshotRecoveryReceipt>();
  for (const row of db.prepare('SELECT * FROM store_recovered_owners').all()) {
    const key = `${String(row.kind)}/${String(row.owner_id)}`, operationId = String(row.operation_id);
    check(expected.get(key)?.has(operationId), 'snapshot-recovery-evidence-gap');
    result.set(key, receipts.get(operationId)!);
  }
  if (version >= 39) {
    const issued = new Set<string>();
    for (const issue of db.prepare('SELECT * FROM store_owner_issues').all()) {
      const key = `${issue.kind}/${issue.owner_id}`;
      check(issue.operation_id === latest && issue.digest === ownerIssueDigest(String(issue.kind), String(issue.owner_id), String(latest), String(issue.purpose))
        && !expected.has(key), 'snapshot-recovery-evidence-gap');
      issued.add(key);
    }
    if (latest) {
      for (const row of db.prepare(`SELECT owner_kind AS kind,owner_id FROM execution_streams WHERE redacted=0 AND owner_kind!='session'
        UNION SELECT 'job',job_id FROM capture_jobs`).all()) {
        const key = `${row.kind}/${row.owner_id}`;
        check(result.has(key) || issued.has(key), 'snapshot-recovery-evidence-gap');
      }
      for (const row of db.prepare('SELECT session_id,registered_after_recovery FROM sessions').all())
        check(result.has('session/' + row.session_id) || row.registered_after_recovery === latest, 'snapshot-recovery-evidence-gap');
    }
  }
  if (version >= 38) {
    const seals = db.prepare('SELECT owner_key,operation_id FROM store_recovery_owner_seals').all();
    check(seals.length === result.size, 'snapshot-recovery-evidence-gap');
    const byKey = new Map([...result].map(([key, receipt]) => {
      const [kind, id] = key.split('/');
      return [recoveryOwnerKey(kind!, id!), receipt.operationId];
    }));
    for (const seal of seals) check(byKey.get(String(seal.owner_key)) === seal.operation_id, 'snapshot-recovery-evidence-gap');
  }
  check(result.size === expected.size, 'snapshot-recovery-evidence-gap');
  return result;
}

function legacyCoverage(db: DatabaseSync, sessionId: string) {
  if (!db.prepare("SELECT 1 FROM store_recovered_owners WHERE kind='session' AND owner_id=?").get(sessionId)) {
    // A missing marker is not proof of a new session. Check the recorded owner set before using normal reads.
    if (db.prepare('SELECT 1 FROM store_recovery_events LIMIT 1').get()) recoveryReceipts(db);
    return null;
  }
  // Each restore covers every surviving archive. Missing proof in the newest operation cannot fall back to an older grant.
  const row = db.prepare('SELECT operation_id,receipt,digest FROM store_recovery_events ORDER BY rowid DESC LIMIT 1').get();
  const entry = row && storedRecovery(db, String(row.operation_id), String(row.receipt), row.digest).sourceReads?.[sessionId];
  if (row && entry && !Array.isArray(entry)) return { operationId: String(row.operation_id), entry };
  return { operationId: '', entry: { local: [], restricted: [], projectId: null } as SourceReadCoverage };
}

// Use the newest operation only. An absent owner marker cannot turn a pre-restore
// session into a fresh one: new sessions bind their registration to that operation.
function typedCoverage(db: DatabaseSync, sessionId: string) {
  const latest = db.prepare('SELECT operation_id,receipt,digest FROM store_recovery_events ORDER BY rowid DESC LIMIT 1').get();
  const owner = Number(db.prepare('PRAGMA user_version').get()!.user_version) >= 38
    ? ownerRecoveryReceipt(db, 'session', sessionId)
    : db.prepare("SELECT 1 FROM store_recovered_owners WHERE kind='session' AND owner_id=?").get(sessionId);
  if (!latest) { check(!owner, 'snapshot-recovery-evidence-gap'); return null; }
  checkedEvent(String(latest.operation_id), String(latest.receipt), latest.digest);
  if (!owner) {
    const session = db.prepare('SELECT registered_after_recovery FROM sessions WHERE session_id=?').get(sessionId);
    check(!session || session.registered_after_recovery === latest.operation_id, 'snapshot-recovery-evidence-gap');
    return null;
  }
  const operationId = String(latest.operation_id);
  const row = db.prepare('SELECT * FROM store_recovery_sessions WHERE operation_id=? AND session_id=?').get(operationId, sessionId);
  return { operationId, witnessed: !!row, entry: row ? checkedSession(row) : { local: [], restricted: [], projectId: null } as SourceReadCoverage };
}

function previousCoverage(db: DatabaseSync, sessionId: string) {
  if (Number(db.prepare('PRAGMA user_version').get()!.user_version) < 37) return legacyCoverage(db, sessionId);
  const prior = typedCoverage(db, sessionId);
  if (prior?.witnessed) sessionReads(db, prior.operationId, sessionId, prior.entry);
  return prior;
}

export function recoveryReadProject(db: DatabaseSync, sessionId: string): string | null {
  const prior = Number(db.prepare('PRAGMA user_version').get()!.user_version) >= 37 ? typedCoverage(db, sessionId) : legacyCoverage(db, sessionId);
  return prior?.entry.projectId ?? null;
}
export function recoveryAllowsRead(db: DatabaseSync, ref: SourceAck, publishedEvidence = false): boolean {
  const id = ref.binding.sessionId, prior = typedCoverage(db, id);
  if (!prior) return true;
  if (!prior.witnessed) return false;
  const key = recoveryReadKey(prior.operationId, id, ref.hash);
  const row = db.prepare('SELECT * FROM store_recovery_reads WHERE operation_id=? AND session_id=? AND read_key=?').get(prior.operationId, id, key);
  return !!row && (checkedAccess(row) === 'local' || publishedEvidence);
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
  const local = new Map<string, string>(), restricted: string[] = [];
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
        const localRef = (ref: SourceAck) => local.get(ref.hash) === JSON.stringify(ref);
        // The original task ACK may precede the confirmed null → project binding cut.
        // Only already classified, exact ACKs from this same archive are in local.
        isLocal = localRef(task) && (!supersedes || localRef(supersedes)) && evidence.every(item =>
          item.projectId === expectedProject && ('ref' in item.request ? localRef(item.request.ref) : !item.request.grantId));
      }
    }
    if (isLocal) local.set(ack.hash, String(row.payload));
    else restricted.push(ack.hash);
  }
  return confirmed && !sawConfirmation ? empty : { local: [...local.keys()], restricted, projectId };
}

export function frozenRecoveryOwners(current: DatabaseSync, snapshot: DatabaseSync, sources: BoundSource[]): SnapshotRecoveryPlan['owners'] {
  const rows = [current, snapshot].flatMap(database => [
    ...database.prepare('SELECT owner_kind AS kind,owner_id FROM execution_streams').all(),
    ...database.prepare("SELECT 'session' AS kind,session_id AS owner_id FROM sessions").all(),
    ...database.prepare("SELECT 'job' AS kind,job_id AS owner_id FROM capture_jobs").all(),
  ]);
  for (const { binding } of sources) rows.push({ kind: 'session', owner_id: binding.sessionId });
  return [...new Map(rows.map(row => [`${String(row.kind)}/${String(row.owner_id)}`,
    { kind: row.kind as SnapshotRecoveryPlan['owners'][number]['kind'], ownerId: String(row.owner_id) }])).values()];
}

export function recoverySourceOwners(snapshot: DatabaseSync, current: BoundSource[]): Iterable<BoundSource> {
  const sources = new Map(current.map(item => [item.binding.sessionId, item]));
  for (const row of snapshot.prepare('SELECT * FROM sessions').all()) {
    const sessionId = String(row.session_id);
    if (!sources.has(sessionId)) sources.set(sessionId, {
      binding: { sessionId, branchId: String(row.branch_id), ownerId: String(row.owner_id), hostId: String(row.host_id),
        projectId: row.project_id === null ? null : String(row.project_id) },
      source: { path: String(row.source_path), identity: { dev: String(row.source_dev), ino: String(row.source_ino) } },
    });
  }
  return sources.values();
}

export function freezeSourceReads(operationId: string, db: DatabaseSync, current: DatabaseSync, owner: BoundSource, bytes: Buffer): SourceReadCoverage {
  const { sessionId } = owner.binding;
  const empty = { local: [], restricted: [], projectId: null };
  let lines: string[], coverage: SourceReadCoverage;
  try {
    const [header, ...rows] = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\n');
    const identity = JSON.parse(header!);
    if (identity.schema !== 'cli-session@1' || !sameBinding(identity.binding, owner.binding)) return empty;
    lines = rows.filter(line => line && !/^ +$/u.test(line));
    coverage = classifyArchive(db, owner, lines);
  } catch (error) {
    // Malformed historical envelopes or report headers supply no read proof; actual database and I/O failures still surface.
    if (error instanceof SyntaxError || error instanceof TypeError || error instanceof Error
      && ['analysis-artifact-integrity', 'invalid-identity'].includes(error.message)) return empty;
    throw error;
  }
  const prior = db === current ? null : previousCoverage(current, sessionId);
  const key = (hash: string) => recoveryReadKey(operationId, sessionId, hash);
  // Only a byte-identical, fully classified prefix can prove that a later entry did not
  // exist at the earlier restore. Equal text, or absence from a read list, is not that proof.
  const prefix = prior?.entry.prefix;
  const extendsPrefix = prior && prefix && prefix.bytes < bytes.length && bytes[prefix.bytes - 1] === 10
    && recoveryReadKey(prior.operationId, sessionId, sha256(bytes.subarray(0, prefix.bytes))) === prefix.key;
  const suffix = new Set(extendsPrefix ? bytes.subarray(prefix.bytes).toString('utf8').split('\n')
    .filter(line => line && !/^ +$/u.test(line)).map(line => sha256(line)) : []);
  const result: SourceReadCoverage = { ...empty, projectId: !prior || coverage.projectId === prior.entry.projectId
    || extendsPrefix && prior.entry.projectId === null ? coverage.projectId : null };
  const local = new Set(prior?.entry.local), restricted = new Set(prior?.entry.restricted);
  for (const [group, hashes] of [['local', coverage.local], ['restricted', coverage.restricted]] as const) for (const hash of hashes) {
    if (!prior || suffix.has(hash)) result[group].push(key(hash));
    else {
      const earlier = recoveryReadKey(prior.operationId, sessionId, hash);
      if (group === 'local' && local.has(earlier)) result.local.push(key(hash));
      else if (local.has(earlier) || restricted.has(earlier)) result.restricted.push(key(hash));
    }
  }
  if (result.local.length + result.restricted.length === lines.length && bytes.at(-1) === 10) {
    result.prefix = { bytes: bytes.length, key: key(sha256(bytes)) };
  }
  return result;
}

export interface SnapshotRecoveryPlan {
  operationId: string; snapshot: StoreSnapshot; original: BoundFile; stage: BoundFile;
  originals: SnapshotFile[]; sources: BoundSource[]; readSetDigest?: string; sourceReads?: RecoverySourceReads; controlledFiles: ControlledFile[]; receipt: SnapshotRecoveryReceipt;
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
