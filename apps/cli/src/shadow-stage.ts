import koffi from 'koffi';
import { constants as fsConstants, openSync, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { lockPreparationFile, pinSqliteName } from './windows-files.ts';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { check, fileIdentity, sameFile, sha256 } from '@euler/core';
import type { FileIdentity } from '@euler/core';
import { fixture, fixtureDigest, initializePreparation, OWNER_INFO_FILE, syncFile } from './sandbox.ts';
import type { Sandbox } from './sandbox.ts';

const LOCK_SH = 1, LOCK_EX = 2, LOCK_NB = 4;

const names = { stage: 'staging', source: 'source', evidence: 'evidence', live: 'live', mc: 'mc' } as const;
export interface ShadowLayout {
  root: string; stage: string; source: string; evidence: string; live: string; mc: string;
  anchors: { path: string; identity: FileIdentity }[];
  protected: { path: string; identity: FileIdentity; hash: string }[];
}
const artifactBase = fileURLToPath(new URL('../../../artifacts', import.meta.url));
function inspect(path: string, directory: boolean) {
  const stat = lstatSync(path, { bigint: true });
  check((directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n) && stat.ino !== 0n
    && !stat.isSymbolicLink() && realpathSync(path) === path, 'shadow-unsafe-identity');
  return { dev: String(stat.dev), ino: String(stat.ino) };
}
function chain(path: string): string[] {
  const parent = dirname(path);
  return parent === path ? [path] : [...chain(parent), path];
}
const sourceRoots = new Map<string,WeakRef<ShadowLayout>>();
const sourceRootRegistry = new FinalizationRegistry<string>(path => {
  if (sourceRoots.get(path)?.deref() === undefined) sourceRoots.delete(path);
});
export function withShadowSourceRoot<T>(path:string,action:()=>T): T {
  const layout = sourceRoots.get(path)?.deref();
  check(layout && path === layout.source,'shadow-unauthorized-source-root');
  return withShadowPaths(layout,undefined,action);
}
export function createShadowLayout(persistent = false): ShadowLayout {
  const base = persistent ? artifactBase : realpathSync(tmpdir());
  const release: (() => void)[] = [];
  function bindDirectory(path: string) {
    const identity = inspect(path, true);
    if (process.platform === 'win32') release.push(pinSqliteName({path,identity},true));
  }
  try {
    for (const path of chain(dirname(base))) bindDirectory(path);
    if (persistent && !lstatSync(base,{throwIfNoEntry:false})) mkdirSync(base,{mode:0o700});
    bindDirectory(base);
    return initializeLayout(base);
  } finally { for (const close of release.reverse()) close(); }
}
function initializeLayout(base: string): ShadowLayout {
  const root = mkdtempSync(join(base, 'euler-t25-'));
  const children = Object.fromEntries(Object.entries(names).map(([key, name]) => [key, join(root, name)])) as Record<keyof typeof names,string>;
  for (const dir of Object.values(children)) mkdirSync(dir, { mode: 0o700 });
  const anchors = [...chain(root), ...Object.values(children)].map(path => ({ path, identity: inspect(path, true) }));
  const protectedFiles = [join(children.live, 'request-cache'), join(children.mc, 'legacy-control')].map(path => {
    writeFileSync(path, JSON.stringify({ synthetic: true, dispatches: [], hooks: [], cache: [] }), { flag: 'wx', mode: 0o600 });
    return { path, identity: inspect(path, false), hash: sha256(readFileSync(path)) };
  });
  const layout = { root, ...children, anchors, protected: protectedFiles };
  sourceRoots.set(layout.source,new WeakRef(layout));
  sourceRootRegistry.register(layout, layout.source);
  return layout;
}
export function inspectShadowLayout(layout: ShadowLayout) {
  const base = dirname(layout.root);
  check((base === realpathSync(tmpdir()) || base === artifactBase) && /^euler-t25-[\w-]+$/.test(layout.root.slice(base.length + 1)), 'shadow-unauthorized-root');
  const expected = Object.entries(names).map(([key, name]) => {
    const path = join(layout.root, name); check(layout[key as keyof typeof names] === path, 'shadow-unauthorized-location'); return path;
  });
  const paths = [...chain(layout.root), ...expected];
  check(paths.length === layout.anchors.length, 'shadow-anchor-gap');
  for (const [i,path] of paths.entries()) { check(layout.anchors[i]!.path === path, 'shadow-anchor-gap'); inspect(path, true); sameFile(path, layout.anchors[i]!.identity); }
  const blocked = [join(layout.live, 'request-cache'), join(layout.mc, 'legacy-control')];
  check(layout.protected.length === blocked.length, 'shadow-protection-gap');
  for (const [i,path] of blocked.entries()) {
    const bound = layout.protected[i]!; check(path === bound.path, 'shadow-protection-gap'); inspect(path, false); sameFile(path, bound.identity);
    check(sha256(readFileSync(path)) === bound.hash, 'shadow-protected-file-changed');
  }
}
const stageFiles = /^(?:session(?:-[a-f0-9-]{36})?\.jsonl|owner-info\.jsonl|counting-receiver\.jsonl|store\.sqlite3(?:-wal|-shm|-journal)?|sandbox\.json)$/;
function verifyStage(layout: ShadowLayout, sandbox: Sandbox) {
  inspectShadowLayout(layout);
  check(sandbox.root === layout.stage && sandbox.sourceName === undefined && sandbox.sessionBinding === undefined, 'shadow-stage-binding');
  const files = readdirSync(layout.stage);
  for (const name of files) { check(stageFiles.test(name), 'shadow-undeclared-file'); inspect(join(layout.stage, name), false); }
  sameFile(layout.stage, sandbox.rootIdentity); sameFile(join(layout.stage,'session.jsonl'), sandbox.archiveIdentity);
  sameFile(join(layout.stage,'store.sqlite3'), sandbox.storeIdentity); sameFile(join(layout.stage,'counting-receiver.jsonl'), sandbox.receiverIdentity);
  check(sandbox.ownerInfoIdentity, 'shadow-info-identity-gap'); sameFile(join(layout.stage,OWNER_INFO_FILE), sandbox.ownerInfoIdentity);
}
export function shadowAppId(snapshotDigest: string, mappingPolicyDigest: string) {
  check([snapshotDigest,mappingPolicyDigest].every(value => /^[0-9a-f]{64}$/.test(value)), 'shadow-digest-gap');
  return `euler-t25-${sha256(JSON.stringify([snapshotDigest,mappingPolicyDigest]))}`;
}
const issued = new WeakMap<Sandbox,ShadowLayout>();
function checkPrivateRoot(layout: ShadowLayout) {
  const stat = lstatSync(layout.root);
  check(stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0, 'shadow-private-root-required');
}
export function withShadowPaths<T>(layout:ShadowLayout,sandbox:Sandbox|undefined,action:()=>T) {
  const release:(()=>void)[] = [];
  try {
    inspectShadowLayout(layout);
    if (process.platform === 'win32') {
      for (const anchor of layout.anchors) release.push(pinSqliteName(anchor,true));
      if (sandbox) {
        const path = join(layout.stage,'store.sqlite3');
        release.push(pinSqliteName({path,identity:sandbox.storeIdentity},false));
        for (const suffix of ['-wal','-shm','-journal']) {
          if (lstatSync(path+suffix,{throwIfNoEntry:false})) release.push(pinSqliteName({path:path+suffix,identity:inspect(path+suffix,false)},false));
        }
      }
    } else {
      checkPrivateRoot(layout);
    }
    if (sandbox) verifyStage(layout,sandbox); else inspectShadowLayout(layout);
    return action();
  } finally { for (const close of release.reverse()) close(); }
}
export function preparationOpen<T>(sandbox:Sandbox,action:()=>T): T {
  const layout = issued.get(sandbox);
  if (layout) return withShadowPaths(layout,sandbox,action);
  check(!sandbox.appId.startsWith('euler-t25-'),'shadow-unregistered-preparation'); return action();
}
export function prepareShadow(layout: ShadowLayout, snapshotDigest: string, mappingPolicyDigest: string) {
  const appId = shadowAppId(snapshotDigest, mappingPolicyDigest);
  inspectShadowLayout(layout);
  check(readdirSync(layout.stage).length === 0, 'shadow-stage-not-empty');
  initializePreparation(layout,appId);
  const binding = inspect(join(layout.stage,'sandbox.json'),false);
  const manifestHash = sha256(readFileSync(join(layout.stage,'sandbox.json')));
  writeFileSync(join(layout.root,'preparation.json'),JSON.stringify({appId,binding,manifestHash}),{flag:'wx',mode:0o600,flush:true});
  return reopenShadow(layout,snapshotDigest,mappingPolicyDigest);
}
let flock: ((fd:number,operation:number)=>number)|undefined;
function lock(layout:ShadowLayout,exclusive:boolean) {
  inspectShadowLayout(layout);
  const path = join(layout.root,'preparation.json'), identity = inspect(path,false);
  if (process.platform === 'win32') return lockPreparationFile({path,identity},exclusive);
  check(process.platform === 'linux' || process.platform === 'darwin','shadow-lock-unsupported');
  checkPrivateRoot(layout);
  flock ??= koffi.load(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6').func('int flock(int fd, int op)');
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd,{bigint:true});
    check(stat.isFile() && stat.nlink === 1n && String(stat.ino) === identity.ino && String(stat.dev) === identity.dev,'shadow-pin-identity');
    check(flock!(fd,(exclusive?LOCK_EX:LOCK_SH)|LOCK_NB) === 0,'shadow-preparation-busy');
    let closed = false;
    return () => { if (closed) return; closed = true; closeSync(fd); };
  } catch(error) { closeSync(fd); throw error; }
}
export function acquirePreparationWriter(sandbox: Sandbox) {
  const layout = issued.get(sandbox);
  if (!layout || activeHost.has(sandbox)) return undefined;
  const release = lock(layout,false);
  try {
    check(!lstatSync(join(layout.root,'cutover.sqlite'),{throwIfNoEntry:false}), 'shadow-preparation-retired');
    return release;
  } catch (error) { release(); throw error; }
}
// Only the newly reopened host object can write while the process owns the exclusive lock.
const activeHost = new WeakSet<Sandbox>();
const hostLocks = new WeakSet<ShadowLayout>();
export function withSyntheticHost<T>(layout:ShadowLayout, snapshot:string, policy:string, action:(sandbox:Sandbox)=>T):T {
  const release = lock(layout,true);
  try {
    const sandbox = reopenShadow(layout,snapshot,policy);
    hostLocks.add(layout);
    activeHost.add(sandbox);
    try { return action(sandbox); }
    finally { activeHost.delete(sandbox); hostLocks.delete(layout); }
  } finally { release(); }
}
export function withQuiescentShadow<T>(layout:ShadowLayout,inspectClosed:()=>T): T {
  if (hostLocks.has(layout)) return inspectClosed();
  const release = lock(layout,true);
  try { return inspectClosed(); } finally { release(); }
}
/** Open store.sqlite3 with ?immutable=1 only while holding the exclusive quiescent lock and verifying no uncheckpointed sidecars remain. */
export function openQuiescentDatabase<T>(target: ShadowLayout | Sandbox, action: (db: DatabaseSync) => T, alreadyLocked = false): T {
  const layout = 'stage' in target ? target : issued.get(target);
  check(layout, 'shadow-preparation-required');
  const run = () => {
    inspectShadowLayout(layout);
    if (!('stage' in target)) check(checkedPreparation(target), 'shadow-preparation-required');
    const path = join(layout.stage, 'store.sqlite3');
    inspect(path, false);
    check(!lstatSync(path + '-journal', { throwIfNoEntry: false }), 'shadow-uncheckpointed');
    const wal = lstatSync(path + '-wal', { throwIfNoEntry: false });
    check(!wal || (wal.isFile() && wal.size === 0 && wal.nlink === 1), 'shadow-uncheckpointed');
    const db = new DatabaseSync(pathToFileURL(path).href + '?immutable=1', { readOnly: true });
    try { return action(db); } finally { db.close(); }
  };
  return alreadyLocked ? run() : withQuiescentShadow(layout, run);
}
const checks = new WeakMap<Sandbox, () => Sandbox>();
export function checkedPreparation(sandbox: Sandbox) { return checks.get(sandbox)?.(); }
export function reopenShadow(layout: ShadowLayout, snapshotDigest: string, mappingPolicyDigest: string): Sandbox {
  inspectShadowLayout(layout);
  const manifest = join(layout.stage,'sandbox.json'); inspect(manifest,false);
  const sealPath = join(layout.root,'preparation.json'); inspect(sealPath,false);
  const seal = JSON.parse(readFileSync(sealPath,'utf8')); sameFile(manifest,seal.binding);
  const raw = readFileSync(manifest,'utf8'); check(sha256(raw) === seal.manifestHash && seal.appId === shadowAppId(snapshotDigest,mappingPolicyDigest),'shadow-preparation-mismatch');
  const sandbox: Sandbox = { ...JSON.parse(raw), fixture };
  check(sandbox.schema === 'euler-disposable@1' && sandbox.fixtureDigest === fixtureDigest
    && sandbox.appId === shadowAppId(snapshotDigest,mappingPolicyDigest), 'shadow-preparation-mismatch');
  verifyStage(layout,sandbox);
  issued.set(sandbox,layout);
  checks.set(sandbox, () => {
    verifyStage(layout,sandbox); check(readFileSync(manifest,'utf8') === raw, 'shadow-manifest-changed'); return sandbox;
  });
  return sandbox;
}
export function writeShadowEvidence(layout: ShadowLayout, name: string, value: unknown) {
  inspectShadowLayout(layout); check(/^[a-z][a-z0-9-]*\.json$/.test(name), 'shadow-evidence-name');
  const path = join(layout.evidence,name); writeFileSync(path, JSON.stringify(value,null,2)+'\n', { flag:'wx', mode:0o600 }); syncFile(path);
  return { locator:name, hash:sha256(readFileSync(path)) };
}
