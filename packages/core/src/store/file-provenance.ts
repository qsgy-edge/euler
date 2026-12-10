import type { DatabaseSync } from 'node:sqlite';
import { relative } from 'node:path';
import { check, sameBinding, sha256, sourceEventId } from '../contracts.ts';
import type { BoundSource } from './probe-store.ts';
import { snapshotBytes } from './snapshots.ts';
import type { ControlledFile, FileAdmission, FileReceipt } from '../context/file-contract.ts';

// Membership alone controls physical inventory. A historical version can explain a surviving
// delivery after its file is gone, but is never a reason to open or unlink a path.
export const fileProvenanceDDL = `
CREATE TABLE file_versions (
  run_id TEXT NOT NULL, call_id TEXT NOT NULL, registration TEXT NOT NULL, digest TEXT NOT NULL,
  PRIMARY KEY(run_id,call_id)
) STRICT;
CREATE TABLE controlled_file_writes (
  run_id TEXT NOT NULL, call_id TEXT NOT NULL, PRIMARY KEY(run_id,call_id),
  FOREIGN KEY(run_id,call_id) REFERENCES file_versions(run_id,call_id)
) STRICT;
CREATE TABLE file_version_reads (
  session_id TEXT NOT NULL, event_id TEXT NOT NULL, reader_run TEXT NOT NULL, call_id TEXT NOT NULL,
  result_hash TEXT NOT NULL, writer_run TEXT NOT NULL, writer_call TEXT NOT NULL,
  PRIMARY KEY(session_id,event_id),
  FOREIGN KEY(writer_run,writer_call) REFERENCES file_versions(run_id,call_id)
) STRICT;
` + ['file_versions','controlled_file_writes','file_version_reads'].map(table => `
CREATE TRIGGER owned_${table}_insert BEFORE INSERT ON ${table}
WHEN euler_store_writer()!=1 BEGIN SELECT RAISE(ABORT,'store-owned-identity'); END;
CREATE TRIGGER immutable_${table}_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER immutable_${table}_delete BEFORE DELETE ON ${table}
WHEN euler_purge_writer()!=1 BEGIN SELECT RAISE(ABORT,'append-only'); END;
`).join('');

export function fileReceiptContent(text: string, byteLength: number): string | undefined {
  const delivered = Buffer.byteLength(text);
  if (delivered === byteLength) return text;
  if (delivered + 3 === byteLength) return '\uFEFF' + text;
  return undefined;
}

export function fileVersion(row: Record<string, unknown>) {
  check(typeof row.registration === 'string' && sha256(row.registration) === row.digest, 'file-cleanup-evidence-gap');
  const version: ControlledFile = JSON.parse(row.registration);
  const proof = version.writeProof;
  check(version.runId === row.run_id && version.callId === row.call_id && version.identity && version.source
    && version.state === 'recorded' && version.started && proof && typeof proof.grantLocator === 'string'
    && typeof proof.responseLocator === 'string' && /^[a-f0-9]{64}$/u.test(proof.hash)
    && Number.isSafeInteger(proof.bytes) && proof.bytes >= 0, 'file-cleanup-evidence-gap');
  return { ...version, writeProof: proof };
}

export function physicalVersions(db: DatabaseSync) {
  return db.prepare('SELECT v.* FROM file_versions v JOIN controlled_file_writes w USING(run_id,call_id) ORDER BY v.run_id,v.call_id').all();
}

type WitnessRow = Record<string, unknown>;

export function checkFileReadDelivery(edge: WitnessRow, writer: ControlledFile, body: string): void {
  const run = String(edge.reader_run), call = String(edge.call_id);
  const reconciled = edge.event_id === sourceEventId('file-reconciliation', run, call);
  check(sha256(body) === edge.result_hash && (reconciled || edge.event_id === sourceEventId('tool-result', run, call)),
    'file-read-evidence-gap');
  const envelope = JSON.parse(body);
  check(reconciled || envelope.callId === call && envelope.outcome === 'success', 'file-read-evidence-gap');
  const receipt: FileReceipt = reconciled ? envelope : JSON.parse(envelope.modelResult);
  const content = typeof receipt.text === 'string' ? fileReceiptContent(receipt.text, receipt.byteLength) : undefined;
  check(content !== undefined && receipt.identity.dev === writer.identity!.dev && receipt.identity.ino === writer.identity!.ino
    && receipt.byteLength === writer.writeProof!.bytes && sha256(content) === writer.writeProof!.hash, 'file-read-evidence-gap');
}

export function auditFileEvidence(db: DatabaseSync, archives: () => BoundSource[]): void {
  const versions = new Map(db.prepare('SELECT * FROM file_versions').all().map(row => {
    const version = fileVersion(row);
    return [JSON.stringify([version.runId, version.callId]), version];
  }));
  const sessions = new Map<string, Map<string, WitnessRow>>();
  for (const edge of db.prepare('SELECT * FROM file_version_reads').all()) {
    const session = String(edge.session_id), event = String(edge.event_id), run = String(edge.reader_run), call = String(edge.call_id);
    check((event === sourceEventId('tool-result', run, call) || event === sourceEventId('file-reconciliation', run, call))
      && /^[a-f0-9]{64}$/u.test(String(edge.result_hash)), 'file-read-evidence-gap');
    const entries = sessions.get(session) ?? new Map<string, WitnessRow>();
    entries.set(event, edge); sessions.set(session, entries);
  }
  if (!sessions.size) return;
  for (const owner of archives()) {
    const entries = sessions.get(owner.binding.sessionId);
    if (!entries) continue;
    const bytes = snapshotBytes(owner.source);
    check(bytes.at(-1) === 10, 'file-read-evidence-gap');
    const [first, ...lines] = new TextDecoder('utf-8', { fatal: true }).decode(bytes).slice(0, -1).split('\n');
    const header = JSON.parse(first!);
    check(header.schema === 'cli-session@1' && sameBinding(header.binding, owner.binding), 'file-read-evidence-gap');
    const seen = new Set<string>();
    for (const line of lines) {
      if (/^ +$/u.test(line)) continue;
      const event = JSON.parse(line), edge = entries.get(event.eventId);
      if (!edge) continue;
      const writer = versions.get(JSON.stringify([edge.writer_run, edge.writer_call]));
      check(writer && event.schema === 'cli-input@1' && event.role === 'tool' && !seen.has(event.eventId)
        && writer.ownerId === owner.binding.ownerId && writer.projectId === (event.projectId === undefined ? header.binding.projectId : event.projectId),
      'file-read-evidence-gap');
      checkFileReadDelivery(edge, writer, event.text);
      seen.add(event.eventId);
    }
    // An address reserved before an interrupted append need not have a delivered line.
    sessions.delete(owner.binding.sessionId);
  }
  check(!sessions.size, 'file-read-evidence-gap');
}

// Legacy registrations lack boundary IDs, but an intact ledger still names the exact run/call.
export function writeInterval(writer: ControlledFile, events: ReadonlyArray<Record<string, unknown>>) {
  let start: number | undefined, end: number | undefined;
  for (const row of events) {
    if (row.kind !== 'agent/event@v1' || row.run_id !== writer.runId) continue;
    const order = Number(row._rowid);
    if (row.event_id === writer.writeProof?.startedEventId) start = order;
    if (row.event_id === writer.writeProof?.completedEventId) end = order;
    if (typeof row.payload !== 'string') continue;
    const event = JSON.parse(row.payload).event;
    if (event.kind === 'tool-started' && event.callId === writer.callId) start = order;
    if (event.kind === 'tool-result' && event.result.callId === writer.callId && event.result.file
      || event.kind === 'file-reconciled' && event.callId === writer.callId && event.receipt) end = order;
  }
  return { start, end };
}

// Reserve the address and digest of this delivery before appending it. A reservation without
// matching archive bytes is not a delivery. Missing or overlapping intervals prove no edge.
export function reserveFileRead(db: DatabaseSync, sessionId: string, runId: string, eventId: string, resultHash: string,
  admission: FileAdmission, admissionId: string, receipt: FileReceipt, controlledFiles: () => ControlledFile[]) {
  check(admission.target.identity && admission.target.identity.dev === receipt.identity.dev
    && admission.target.identity.ino === receipt.identity.ino, 'file-receipt-mismatch');
  if (typeof receipt.text !== 'string') return;
  const content = fileReceiptContent(receipt.text, receipt.byteLength);
  if (content === undefined) return;
  const order = db.prepare('SELECT rowid AS ordinal FROM request_events WHERE event_id=? AND run_id=?');
  const beforeRead = order.get(admissionId,runId)?.ordinal;
  if (typeof beforeRead !== 'number') return;
  const prior = db.prepare('SELECT * FROM file_version_reads WHERE session_id=? AND event_id=?').get(sessionId,eventId);
  if (prior) {
    check(prior.reader_run === runId && prior.call_id === admission.callId && prior.result_hash === resultHash, 'file-receipt-mismatch');
    return;
  }
  const candidates = physicalVersions(db).map(fileVersion).filter(w => w.identity!.dev === receipt.identity.dev && w.identity!.ino === receipt.identity.ino);
  const ledger = db.prepare("SELECT rowid AS _rowid,run_id,event_id,kind,payload FROM request_events WHERE run_id=? AND kind='agent/event@v1'");
  const intervals = candidates.map(w => {
    const proof = w.writeProof!;
    if (!proof.startedEventId || !proof.completedEventId) return { w, ...writeInterval(w, ledger.all(w.runId)) };
    return { w, start: order.get(proof.startedEventId,w.runId)?.ordinal, end: order.get(proof.completedEventId,w.runId)?.ordinal };
  });
  const current = intervals.find(i => typeof i.start === 'number' && typeof i.end === 'number' && i.start < i.end && i.end < beforeRead
    && intervals.every(j => j === i || typeof j.end === 'number' && j.end < Number(i.start)));
  if (!current) return;
  const w = current.w;
  if (w.ownerId !== admission.source.binding.ownerId || w.projectId !== admission.source.binding.projectId
    || relative(w.path, admission.target.path) !== '' || relative(w.root.path, admission.root.path) !== ''
    || w.root.identity.dev !== admission.root.identity.dev || w.root.identity.ino !== admission.root.identity.ino
    || relative(w.parent.path, admission.target.parent.path) !== '' || JSON.stringify(w.parent.identity) !== JSON.stringify(admission.target.parent.identity)
    || w.writeProof!.hash !== sha256(content) || w.writeProof!.bytes !== receipt.byteLength) return;
  const writerRun = db.prepare('SELECT redacted FROM request_runs WHERE run_id=?').get(w.runId);
  if (!writerRun) return;
  if (writerRun.redacted === 1) {
    // Successful ordinary writes were ordered above. An unsettled write or a publication
    // on the same resource is also a possible writer unless it predates this version.
    for (const file of controlledFiles()) {
      if (!file.started || file.state === 'no_effect') continue;
      const sameTarget = file.identity ? file.identity.dev === receipt.identity.dev && file.identity.ino === receipt.identity.ino
        : relative(file.path, admission.target.path) === '';
      if (!sameTarget || candidates.some(v => v.runId === file.runId && v.callId === file.callId)) continue;
      const endId = file.publicationReceipt?.completedEventId ?? file.writeProof?.completedEventId;
      const end = endId && db.prepare('SELECT rowid AS ordinal FROM request_events WHERE event_id=?').get(endId)?.ordinal;
      if (file.state !== 'recorded' || typeof end !== 'number' || end >= Number(current.start)) return;
    }
  }
  db.prepare('INSERT INTO file_version_reads VALUES (?,?,?,?,?,?,?)')
    .run(sessionId,eventId,runId,admission.callId,resultHash,w.runId,w.callId);
}
