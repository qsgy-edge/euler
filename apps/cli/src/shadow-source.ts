import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { check, fileIdentity, sameFile, type FileIdentity } from '@euler/core';
import { withShadowSourceRoot } from './shadow-stage.ts';
import firstTurn from '../../../fixtures/first-turn.json' with { type: 'json' };
import seed from '../../../fixtures/t25-shadow.json' with { type: 'json' };

const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const policy = { ...seed.policy, ownerId: firstTurn.ownerId, projectId: firstTurn.projectId };
const mappingPolicyDigest = digest(JSON.stringify(policy));
const legacyTables = ['memories', 'user_memories', 'notes', 'summaries'] as const;
const marker = '.synthetic-shadow';
const catalogLimit = 256 * 1024;
const recordLimit = 16 * 1024;

type Scenario = 'normal' | 'truncated';

function registeredFixture(scenario: Scenario) {
  if (scenario !== 'normal' && scenario !== 'truncated') throw new Error('unregistered synthetic scenario');
  const messages = scenario === 'normal' ? seed.messages : seed.truncatedDecisions.map((text, i) => ({
    session: i % 2 ? 'secondary' : 'primary', id: `decision-${i + 1}`, text,
  }));
  const registrations: typeof seed.manifest = scenario === 'normal' ? seed.manifest : messages.map(({ session, id }) =>
    ({ ...policy.bindings[0]!, session, id }));
  const ranges = new Map<string, { start: number; length: number; hash: string }>();
  const carriers = new Map<string, string>();
  for (const m of messages) {
    const line = JSON.stringify({ id: m.id, session: m.session, message: { role: 'user', text: m.text } });
    const previous = carriers.get(m.session) ?? '';
    ranges.set(`${m.session}:${m.id}`, { start: Buffer.byteLength(previous), length: Buffer.byteLength(line), hash: digest(line) });
    carriers.set(m.session, previous + line + '\n');
  }
  const manifest = registrations.map(m => {
    const range = ranges.get(`${m.session}:${m.id}`);
    return { selector: m.selector ?? seed.selector, session: m.session, id: m.id, start: range?.start ?? null,
      length: range?.length ?? null,
      raw_hash: m.omitHash ? null : m.corruptHash && range ? digest(`mismatch:${range.hash}`) : range?.hash ?? null,
      authority: m.authority, scope: m.scope, project: m.project };
  });
  const fixtureDigest = digest(JSON.stringify({ schema: seed.schema, installId: seed.installId, scenario, messages, manifest, legacy: seed.legacy, mappingPolicyDigest }));
  return { carriers, manifest, fixtureDigest };
}

export function createShadowSources(sourceDir: string, scenario: Scenario = 'normal'): void {
  withShadowSourceRoot(sourceDir, () => seedIssuedSource(sourceDir, scenario));
}

function seedIssuedSource(sourceDir: string, scenario: Scenario) {
  if (!lstatSync(sourceDir).isDirectory() || readdirSync(sourceDir).length) throw new Error('empty synthetic source directory required');
  const { carriers, manifest, fixtureDigest } = registeredFixture(scenario);
  for (const [session, lines] of carriers) {
    const path = join(sourceDir, session, 'session.jsonl');
    mkdirSync(dirname(path), { mode: 0o700 });
    writeFileSync(path, lines, { flag: 'wx', mode: 0o600 });
  }
  const db = new DatabaseSync(join(sourceDir, 'catalog.sqlite'));
  try {
    db.exec(`BEGIN; PRAGMA user_version=1;
      CREATE TABLE source_fixture(scenario TEXT, fixture_digest TEXT, host_id TEXT, install_id TEXT);
      CREATE TABLE source_manifest(selector TEXT, session TEXT, id TEXT, start INTEGER, length INTEGER, raw_hash TEXT, authority TEXT, scope TEXT, project TEXT)`);
    db.prepare('INSERT INTO source_fixture VALUES(?,?,?,?)').run(scenario, fixtureDigest, firstTurn.hostId, seed.installId);
    const insert = db.prepare('INSERT INTO source_manifest VALUES(?,?,?,?,?,?,?,?,?)');
    for (const m of manifest) insert.run(m.selector, m.session, m.id, m.start, m.length, m.raw_hash, m.authority, m.scope, m.project);
    for (const table of legacyTables) {
      db.exec(`CREATE TABLE ${table}(text TEXT, status TEXT, verification_status TEXT)`);
      const add = db.prepare(`INSERT INTO ${table} VALUES(?, 'active', 'verified')`);
      for (const text of seed.legacy[table]) add.run(text);
    }
    db.exec('COMMIT');
  } finally { db.close(); }
  writeFileSync(join(sourceDir, marker), `${seed.schema}:${scenario}:${fixtureDigest}:${catalogHash(sourceDir)}`, { flag: 'wx', mode: 0o600 });
}

function readRange(path: string, start: number, length: number, limit = recordLimit, identity?: FileIdentity): Buffer {
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 1 || length > limit) throw new Error('unbounded range');
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('unsafe source file');
  if (identity) check(String(stat.dev) === identity.dev && String(stat.ino) === identity.ino, 'shadow-original-identity');
  const fd = openSync(path, 'r');
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1n || BigInt(start) + BigInt(length) > opened.size) throw new Error('source range unavailable');
    const bytes = Buffer.alloc(length);
    if (readSync(fd, bytes, 0, length, start) !== length) throw new Error('short source range');
    return bytes;
  } finally { closeSync(fd); }
}

interface ShadowRejection {
  originalSourceIdentity: string;
  locator: string | null;
  reason: string;
  disposition: 'quarantine' | 'evidence-gap' | 'duplicate';
  expectedHash: string | null;
  observedHash: string | null;
}

interface ShadowEntry {
  originalSourceIdentity: string; locator: string; rawHash: string; origin: string; mappingReason: string;
  eventId: string; ownerId: string; projectId: string; text: string; contentHash: string;
}

function catalogHash(sourceDir: string) {
  const path = join(sourceDir, 'catalog.sqlite');
  return digest(readRange(path, 0, lstatSync(path).size, catalogLimit));
}

function inventory(sourceDir: string) {
  if (!lstatSync(sourceDir).isDirectory()) throw new Error('synthetic source required');
  const path = join(sourceDir, 'catalog.sqlite');
  const sealPath = join(sourceDir, marker);
  const seal = readRange(sealPath, 0, lstatSync(sealPath).size, 256).toString();
  const [schema, scenario, fixtureDigest, sealedHash] = seal.split(':');
  if (schema !== seed.schema || (scenario !== 'normal' && scenario !== 'truncated')) throw new Error('synthetic source required');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false })) throw new Error('unexpected synthetic catalog sidecar');
  }
  const registered = registeredFixture(scenario);
  const catalogDigest = catalogHash(sourceDir);
  if (fixtureDigest !== registered.fixtureDigest || sealedHash !== catalogDigest || seal.split(':').length !== 4) throw new Error('synthetic catalog seal mismatch');
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN');
    const schemaHead = db.prepare('PRAGMA user_version').get()!.user_version;
    // The first read pins SQLite's snapshot. Bind the inventory to the sealed bytes under that lock.
    if (catalogHash(sourceDir) !== catalogDigest) throw new Error('synthetic catalog changed before snapshot');
    const counts = Object.fromEntries([...legacyTables, 'source_fixture', 'source_manifest'].map(table =>
      [table, db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n as number]));
    const rows = db.prepare(`SELECT selector,session,id,start,length,raw_hash,authority,scope,project FROM source_manifest
      WHERE selector=? ORDER BY rowid LIMIT 65`).all(seed.selector);
    const identity = db.prepare('SELECT * FROM source_fixture LIMIT 1').get();
    if (counts.source_fixture !== 1 || identity?.scenario !== scenario || identity.fixture_digest !== fixtureDigest ||
        identity.host_id !== firstTurn.hostId || identity.install_id !== seed.installId ||
        JSON.stringify(rows) !== JSON.stringify(registered.manifest.filter(m => m.selector === seed.selector))) throw new Error('unregistered synthetic inventory');
    if (schemaHead !== 1 || rows.length > 64) throw new Error('unsupported synthetic inventory');
    const catalog = { locator: 'catalog.sqlite', transaction: 'read-only', selector: seed.selector, schemaHead, counts, scenario, fixtureDigest,
      hostId: firstTurn.hostId, installId: seed.installId, referenceOnlyTables: [...legacyTables], digest: catalogDigest };
    db.exec('COMMIT');
    return { catalog, rows };
  } finally { db.close(); }
}

export function freezeShadowSources(sourceDir: string) {
  const observedAt = new Date().toISOString();
  const { catalog, rows } = inventory(sourceDir);
  const entries: ShadowEntry[] = [];
  const rejected: ShadowRejection[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const carrier = policy.carriers.find(c => c.session === r.session);
    const origin = `pi-session:${r.session}`;
    const originalSourceIdentity = `${origin}:${r.id}`;
    const locator = carrier && r.start !== null && r.length !== null ? `${carrier.path}#bytes=${r.start}:${r.length}` : null;
    const expectedHash = typeof r.raw_hash === 'string' ? r.raw_hash : null;
    const reject = (reason: string, disposition: ShadowRejection['disposition'], observedHash: string | null = null) =>
      rejected.push({ originalSourceIdentity, locator, reason, disposition, expectedHash, observedHash });
    if (!r.authority) { reject('missing-owner', 'evidence-gap'); continue; }
    const binding = policy.bindings.find(b => b.authority === r.authority);
    if (!binding) { reject('owner-mismatch', 'quarantine'); continue; }
    if (!carrier || binding.scope !== r.scope || binding.project !== r.project) {
      reject('unmapped-scope', 'quarantine'); continue;
    }
    if (!locator || typeof r.start !== 'number' || typeof r.length !== 'number') { reject('source-missing', 'evidence-gap'); continue; }
    if (typeof r.raw_hash !== 'string' || !/^[a-f0-9]{64}$/.test(r.raw_hash)) { reject('missing-hash', 'evidence-gap'); continue; }
    if (seen.has(originalSourceIdentity)) { reject('duplicate', 'duplicate'); continue; }
    seen.add(originalSourceIdentity);
    const path = join(sourceDir, carrier.path);
    let raw: Buffer;
    try {
      if (!lstatSync(dirname(path)).isDirectory()) throw new Error('unsafe carrier');
      raw = readRange(path, r.start, r.length);
    } catch { reject('source-unavailable', 'evidence-gap'); continue; }
    const rawHash = digest(raw);
    if (rawHash !== r.raw_hash) { reject('hash-mismatch', 'quarantine', rawHash); continue; }
    const record = JSON.parse(raw.toString('utf8'));
    if (record.id !== r.id || record.session !== carrier.session || record.message?.role !== 'user' || typeof record.message.text !== 'string') {
      reject('record-mismatch', 'quarantine', rawHash); continue;
    }
    const text: string = record.message.text;
    const hash = digest(originalSourceIdentity);
    entries.push({ originalSourceIdentity, locator, rawHash, origin, contentHash: digest(text),
      mappingReason: 'explicit-owner-manifest', eventId: `${hash.slice(0,8)}-${hash.slice(8,12)}-8${hash.slice(13,16)}-a${hash.slice(17,20)}-${hash.slice(20,32)}`,
      ownerId: policy.ownerId, projectId: policy.projectId, text });
  }
  const snapshotDigest = digest(JSON.stringify({ catalog, mappingPolicyDigest, manifest: rows, entries, rejected }));
  return { catalog, observedAt, mappingPolicy: structuredClone(policy), mappingPolicyDigest, snapshotDigest, manifest: rows, entries, rejected };
}

/** Recheck only ranges actually observed in the fixed snapshot. No catalog query or extraction on consume. */
export function inspectShadowOriginals(sourceDir: string, frozen: ReturnType<typeof freezeShadowSources>,
  sealed?: readonly { locator: string; identity: FileIdentity }[]) {
  const scenario = frozen.catalog.scenario;
  check(scenario === 'normal' || scenario === 'truncated', 'shadow-original-manifest-gap');
  const registered = registeredFixture(scenario);
  check(registered.fixtureDigest === frozen.catalog.fixtureDigest, 'shadow-original-manifest-gap');
  const observed = new Map(frozen.entries.map(e => [e.locator, e.rawHash]));
  for (const r of frozen.rejected) if (r.locator && r.observedHash) observed.set(r.locator, r.observedHash);
  const originals = policy.carriers.map(carrier => {
    const path = join(sourceDir, carrier.path);
    check(lstatSync(dirname(path)).isDirectory(), 'shadow-unsafe-original');
    const identity = fileIdentity(path);
    if (sealed) {
      const bound = sealed.find(c => c.locator === carrier.path);
      check(bound && bound.identity.dev === identity.dev && bound.identity.ino === identity.ino, 'shadow-original-identity');
    }
    const ranges = [];
    for (const row of registered.manifest) {
      if (row.selector !== seed.selector || row.session !== carrier.session || !row.raw_hash || row.start === null || row.length === null
        || !policy.bindings.some(b => b.authority === row.authority && b.scope === row.scope && b.project === row.project)) continue;
      const locator = `${carrier.path}#bytes=${row.start}:${row.length}`;
      const hash = observed.get(locator);
      if (!hash) continue;
      check(digest(readRange(path, row.start, row.length, recordLimit, identity)) === hash, 'shadow-original-range-mismatch');
      ranges.push({ start: row.start, length: row.length, sha256: hash });
      observed.delete(locator);
    }
    sameFile(path, identity);
    return { locator: carrier.path, identity, ranges };
  });
  check(observed.size === 0, 'shadow-original-manifest-gap');
  return originals;
}
