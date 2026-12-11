import { closeSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, readdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { acquirePreparationWriter, checkedPreparation, preparationOpen, withShadowPaths, type ShadowLayout } from './shadow-stage.ts';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { check, sha256 } from '@euler/core';
import fixtureData from '../../../fixtures/first-turn.json' with { type: 'json' };
import { ProbeStore, fileIdentity, sameFile } from '@euler/core';
import type { FileIdentity, StoreResources } from '@euler/core';
import type { Binding } from '@euler/core';

export interface Fixture extends Binding {
  projectId: string;
  schema: string;
  eventId: string;
  text: string;
  constraints: string[];
}
export const fixture: Fixture = fixtureData;
export const fixtureDigest = sha256(JSON.stringify(fixture));
/** The owner-facing Info carrier (T12); maintenance treats it as a known disposable carrier. */
export const OWNER_INFO_FILE = 'owner-info.jsonl';

export function syncFile(path: string): void {
  const fd = openSync(path, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function syncDirectory(path: string): void {
  if (process.platform === 'win32') return; // No portable Node directory flush on Windows.
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export interface Sandbox<B extends Binding = Binding> {
  schema: 'euler-disposable@1';
  appId: string;
  storeId: string;
  root: string;
  rootIdentity: FileIdentity;
  archiveIdentity: FileIdentity;
  sourceName?: string;
  storeIdentity: FileIdentity;
  receiverIdentity: FileIdentity;
  /** Owner-facing append-only Info carrier (T12); a Host presentation, never model context. */
  ownerInfoIdentity?: FileIdentity;
  fixtureDigest: string;
  fixture: B & Omit<Fixture, keyof Binding>;
  sessionBinding?: B;
}

export function bindingOf<B extends Binding>(sandbox: Sandbox<B>): B {
  const { ownerId, hostId, projectId, sessionId, branchId } = sandbox.fixture;
  return { ownerId, hostId, projectId, sessionId, branchId } as B;
}

export function resourcesOf(sandbox: Sandbox): StoreResources {
  return {
    root: { path: sandbox.root, identity: sandbox.rootIdentity },
    source: { path: join(sandbox.root, sandbox.sourceName ?? 'session.jsonl'), identity: sandbox.archiveIdentity },
    store: { path: join(sandbox.root, sandbox.appId === 'euler' ? 'probe.sqlite' : 'store.sqlite3'), identity: sandbox.storeIdentity },
  };
}

export function resolveDataRoot(appId = 'euler'): string {
  check(/^[a-z][a-z0-9-]{0,80}$/.test(appId), 'invalid-app-id');
  const base = process.platform === 'win32' ? process.env.LOCALAPPDATA
    : process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
      : process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  check(base && isAbsolute(base), 'local-data-root-unavailable');
  return join(base, appId);
}

export function createSandbox(appId = 'euler'): Sandbox<Fixture> {
  return arguments.length === 0 ? createDisposable(fixture) : createDisposable(fixture, appId);
}

export function createSessionSandbox(ownerId: string, hostId: string): Sandbox {
  const binding = { ownerId, hostId, projectId: null, sessionId: randomUUID(), branchId: randomUUID() };
  return createDisposable({ ...fixture, ...binding }, undefined, binding);
}

function createDisposable<B extends Binding>(identity: B & Omit<Fixture, keyof Binding>, appId?: string, sessionBinding?: B): Sandbox<B> {
  let root: string;
  if (appId === undefined) { appId = 'euler'; root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'euler-t01-'))); }
  else {
    check(/^euler-t04-[0-9a-f-]{36}$/.test(appId), 'synthetic-app-id-required');
    const path = resolveDataRoot(appId);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    mkdirSync(path, { mode: 0o700 }); // Existing identities are opened, never reset.
    root = realpathSync(path);
  }
  return initializeDisposable(root, appId, identity, sessionBinding);
}

export function initializePreparation(layout:ShadowLayout,appId:string) {
  check(/^euler-t25-[a-f0-9]{64}$/.test(appId),'shadow-preparation-required');
  return withShadowPaths(layout,undefined,() => {
    check(readdirSync(layout.stage).length === 0,'shadow-stage-not-empty');
    return initializeDisposable(layout.stage,appId,fixture,undefined,(sandbox,open) => withShadowPaths(layout,sandbox,open));
  });
}
/** Only callers that have already reserved the root may initialize it. */
function initializeDisposable<B extends Binding>(root: string, appId: string, identity: B & Omit<Fixture, keyof Binding>, sessionBinding?: B, guardOpen?: (sandbox: Sandbox<B>, open: () => ProbeStore) => ProbeStore): Sandbox<B> {
  const archive = join(root, 'session.jsonl');
  const store = join(root, appId === 'euler' ? 'probe.sqlite' : 'store.sqlite3');
  writeFileSync(archive, JSON.stringify({ schema: 'cli-session@1', binding: bindingOf({ fixture: identity } as Sandbox<B>) }) + '\n', { flag: 'wx', mode: 0o600 });
  writeFileSync(store, '', { flag: 'wx', mode: 0o600 });
  syncFile(archive);
  syncFile(store);
  const receiver = join(root, 'counting-receiver.jsonl');
  const receiverStoreId = randomUUID();
  writeFileSync(receiver, JSON.stringify({ schema: 'counting-receiver@1', storeId: receiverStoreId }) + '\n', { flag: 'wx', mode: 0o600 });
  syncFile(receiver);
  const ownerInfo = join(root, OWNER_INFO_FILE);
  writeFileSync(ownerInfo, JSON.stringify({ schema: 'owner-info@1', storeId: receiverStoreId }) + '\n', { flag: 'wx', mode: 0o600 });
  syncFile(ownerInfo);
  const sandbox: Sandbox<B> = {
    schema: 'euler-disposable@1', appId, storeId: receiverStoreId, root,
    receiverIdentity: fileIdentity(receiver), ownerInfoIdentity: fileIdentity(ownerInfo),
    rootIdentity: fileIdentity(root), archiveIdentity: fileIdentity(archive), storeIdentity: fileIdentity(store),
    fixtureDigest, fixture: identity, ...(sessionBinding ? { sessionBinding } : {}),
  };
  const open = () => new ProbeStore(resourcesOf(sandbox), sandbox.storeId, bindingOf(sandbox), true, undefined, appId);
  const initialized = guardOpen ? guardOpen(sandbox,open) : open();
  initialized.close();
  const { fixture: _fixture, ...manifest } = sandbox;
  writeFileSync(join(root, 'sandbox.json'), JSON.stringify(manifest) + '\n', { flag: 'wx', mode: 0o600 });
  syncFile(join(root, 'sandbox.json'));
  syncDirectory(root);
  return sandbox;
}

export function createSandboxSession(sandbox: Sandbox, binding: Binding): void {
  sandbox = refreshSandbox(sandbox);
  const release = acquirePreparationWriter(sandbox);
  try { bindSandboxSession(sandbox,binding); } finally { release?.(); }
}
function bindSandboxSession(sandbox:Sandbox,binding:Binding) {
  const store = preparationOpen(sandbox,() => new ProbeStore(resourcesOf(sandbox), sandbox.storeId, bindingOf(sandbox), false, undefined, sandbox.appId));
  try {
    const activity = store.register();
    store.withActivity(activity, () => {
      const path = join(sandbox.root, `session-${binding.sessionId}.jsonl`);
      // The Store validates the complete binding before any session becomes usable.
      check(/^[0-9a-f-]{36}$/.test(binding.sessionId), 'invalid-session-id');
      writeFileSync(path, JSON.stringify({ schema: 'cli-session@1', binding }) + '\n', { flag: 'wx', mode: 0o600 });
      syncFile(path);
      store.bindSession(activity, binding, { path, identity: fileIdentity(path) });
      syncDirectory(sandbox.root);
    });
  } finally { store.close(); }
}

// Harness-issued objects can revalidate their entire isolated resource set; paths alone never acquire this capability.
export function refreshSandbox(sandbox: Sandbox): Sandbox {
  return checkedPreparation(sandbox) ?? openSandbox(sandbox.root);
}

export function openSandbox(path: string): Sandbox {
  const root = resolve(path);
  const standard = /^euler-t04-[0-9a-f-]{36}$/.test(basename(root)) && resolveDataRoot(basename(root)) === root;
  check(standard || (dirname(root) === realpathSync(tmpdir()) && basename(root).startsWith('euler-t01-')), 'not-disposable-root');
  check(realpathSync(root) === root, 'unsafe-root-alias');
  const sandbox = JSON.parse(readFileSync(join(root, 'sandbox.json'), 'utf8')) as Omit<Sandbox, 'fixture'>;
  check(sandbox.schema === 'euler-disposable@1' && sandbox.appId === (standard ? basename(root) : 'euler') && sandbox.root === root, 'invalid-sandbox');
  check(sandbox.fixtureDigest === fixtureDigest, 'fixture-mismatch');
  sameFile(root, sandbox.rootIdentity);
  sameFile(join(root, standard ? 'store.sqlite3' : 'probe.sqlite'), sandbox.storeIdentity);
  sameFile(join(root, 'session.jsonl'), sandbox.archiveIdentity);
  return { ...sandbox, fixture: { ...fixture, ...(sandbox.sessionBinding ?? {}) } };
}
