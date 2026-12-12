import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { copyFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { release } from 'node:os';
import { backup, DatabaseSync } from 'node:sqlite';
import { inventory, verifyCase } from './cutover-verifier.ts';
import { sha256 } from '@euler/core';
import { boot, prepareCutover, type Checkpoint, type Site } from './cutover.ts';

const preCommit:Checkpoint[] = ['quiesce','exit','before','during'];
const points:Checkpoint[] = [...preCommit,'after','hook','opened','assembly','started','received','finished'];
const repo = fileURLToPath(new URL('../',import.meta.url));
function worker(site:Site, point:Checkpoint) {
  const interrupt = (stage:string) => {
    if (stage !== point) return;
    process.send!({stage,pid:process.pid});
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,60000);
    throw Error('checkpoint-timeout');
  };
  boot(site,'commit',interrupt);
  boot(site,'send',interrupt);
}

function killAt(site:Site, point:Checkpoint) {
  return new Promise<{pid:number; signal:string; stage:string}>((resolve,reject) => {
    const child = fork(fileURLToPath(import.meta.url),['worker'],{execArgv:[],silent:true});
    const stdout:Buffer[] = [], stderr:Buffer[] = [];
    child.stdout!.on('data',bytes=>stdout.push(bytes));
    child.stderr!.on('data',bytes=>stderr.push(bytes));
    const timer = setTimeout(() => child.kill('SIGKILL'),90000);
    let hit = false;
    child.on('error',reject);
    child.on('message',(msg:{stage:string;pid:number}) => {
      if (msg.stage === point && msg.pid === child.pid) hit = child.kill('SIGKILL');
    });
    child.on('close',(code,signal) => {
      clearTimeout(timer);
      writeFileSync(join(site.layout.evidence,'stdout'),Buffer.concat(stdout),{flag:'wx'});
      writeFileSync(join(site.layout.evidence,'stderr'),Buffer.concat(stderr),{flag:'wx'});
      if (hit && signal === 'SIGKILL') resolve({pid:child.pid!,signal,stage:point});
      else reject(Error(`missed checkpoint ${point}: ${code}/${signal} ${Buffer.concat(stderr)}`));
    });
    child.send({site,point});
  });
}
async function snapshot(site:Site,stage:'before'|'after') {
  for (const name of ['cutover','store','fence']) {
    const path = name === 'store' ? join(site.layout.stage,'store.sqlite3') : join(site.layout.root,name+'.sqlite');
    const db = new DatabaseSync(path,{readOnly:true});
    try { await backup(db,join(site.layout.evidence,stage+'-'+name+'.sqlite')); }
    finally { db.close(); }
  }
}

export async function runCase(point:Checkpoint,persistent=false) {
  const site = await prepareCutover(persistent);
  const {root,evidence} = site.layout;
  try {
    boot(site,'old-request');
    const exit = await killAt(site,point);
    writeFileSync(join(evidence,'exit.json'),JSON.stringify(exit),{flag:'wx'});
    const startup = {configured:'mc' as const,resident:[]};
    const before = boot(site,'inspect',undefined,startup);
    writeFileSync(join(evidence,'startup.json'),JSON.stringify({startup,owner:before.owner,epoch:before.epoch,phase:before.phase}),{flag:'wx'});
    await snapshot(site,'before');
    const receiver = join(evidence,'receiver.jsonl');
    copyFileSync(receiver,join(evidence,'before.jsonl'));
    const cancellation = preCommit.includes(point) ? boot(site,'cancel') : null;
    if (cancellation) {
      const control = new DatabaseSync(join(root,'cutover.sqlite'),{readOnly:true});
      try { await backup(control,join(evidence,'cancelled.sqlite')); } finally { control.close(); }
      boot(site,'commit');
    }
    let rejection:string|null = null;
    try { boot(site,'cancel'); } catch (error) {
      if (!(error instanceof Error)) throw error;
      rejection = error.message;
    }
    writeFileSync(join(evidence,'cancel.json'),JSON.stringify({cancellation,rejection}),{flag:'wx'});
    assert.equal(rejection,'already-committed');
    const paused = ['hook','opened','assembly','started','received'].includes(point);
    if (paused) assert.throws(() => boot(site,'send'),/paused/);
    assert.deepEqual(readFileSync(receiver),readFileSync(join(evidence,'before.jsonl')));
    boot(site,paused ? 'repair':'send');
    await snapshot(site,'after');
    const raw = {site,point,files:inventory(site)};
    const observations = verifyCase(raw);
    return {...raw,...observations,assertions:{staleConfiguration:true,cancellation:true,noReplay:true,
      ownerAndEpoch:true,ledgerAndReceiver:true},verdict:'pass'};
  } catch (error) {
    if (persistent) console.error('incomplete synthetic evidence:',root);
    throw error;
  } finally { if (!persistent) rmSync(root,{recursive:true,force:true,maxRetries:5}); }
}
export async function runMatrix(persistent=false) {
  const cases = [];
  for (const point of points) cases.push(await runCase(point,persistent));
  return cases;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv[2] === 'worker' && process.send) {
    process.once('message',({site,point}:{site:Site;point:Checkpoint}) => worker(site,point));
  } else {
    const git = (...args:string[]) => execFileSync('git',args,{cwd:repo,encoding:'utf8'}).trim();
    const commit = git('rev-parse','HEAD');
    assert.equal(git('status','--short'),'','clean implementation required');
    const fixtures = ['fixtures/first-turn.json','fixtures/t25-shadow.json'].map(path=>({path,hash:sha256(readFileSync(join(repo,path)))}));
    const started = new Date().toISOString();
    const cases = await runMatrix(true);
    assert.equal(git('rev-parse','HEAD'),commit);
    assert.equal(git('status','--short'),'');
    console.log(JSON.stringify({synthetic:true,liveOwner:false,realCanary:'evidence-gap',commit,fixtures,
      experiment:'T26@1',refs:['I20','D7.3','D7.4','X-06','X-12'],tree:git('rev-parse','HEAD^{tree}'),
      command:'npm run --silent evidence:cutover',started,ended:new Date().toISOString(),heldOut:'not-applicable',
      provider:'synthetic',model:'cutover-v1',adapter:'local-receiver',externalDispatches:0,verdict:'pass',
      platform:process.platform,release:release(),arch:process.arch,node:process.version,sqlite:process.versions.sqlite,cases},null,2));
  }
}
