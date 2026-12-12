import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sha256 } from '@euler/core';
import { boot, prepareCutover, type Site } from './cutover.ts';

const preCommit = ['quiesce','exit','before','during'];
const points = [...preCommit,'after','hook','assembly','started','received','finished'];
const repo = fileURLToPath(new URL('../',import.meta.url));
function worker(site:Site, point:string) {
  const interrupt = (stage:string) => {
    if (stage !== point) return;
    process.send!({stage,pid:process.pid});
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,60000);
    throw Error('checkpoint-timeout');
  };
  boot(site,'commit',interrupt);
  boot(site,'send',interrupt);
}

function killAt(site:Site, point:string) {
  return new Promise<{pid:number; signal:string; stage:string}>((resolve,reject) => {
    const child = fork(fileURLToPath(import.meta.url),['worker'],{execArgv:[]});
    const timer = setTimeout(() => child.kill('SIGKILL'),90000);
    let hit = false;
    child.on('error',reject);
    child.on('message',(msg:{stage:string;pid:number}) => {
      if (msg.stage === point && msg.pid === child.pid) hit = child.kill('SIGKILL');
    });
    child.on('close',(code,signal) => {
      clearTimeout(timer);
      if (hit && signal === 'SIGKILL') resolve({pid:child.pid!,signal,stage:point});
      else reject(Error(`missed checkpoint ${point}: ${code}/${signal}`));
    });
    child.send({site,point});
  });
}
function deliveries(site:Site) {
  return readFileSync(join(site.layout.evidence,'receiver.jsonl'),'utf8').split('\n').filter(Boolean).map(line => {
    const {attemptId,payload,payloadHash} = JSON.parse(line);
    assert.equal(sha256(payload),payloadHash);
    return {attemptId,payloadHash,...JSON.parse(payload).syntheticCutover};
  });
}
async function runCase(point:string) {
  const site = await prepareCutover();
  try {
    boot(site,'old-request');
    const exit = await killAt(site,point);
    const before = boot(site,'inspect'), received = deliveries(site);
    const committed = !preCommit.includes(point);
    assert.equal(before.owner,committed ? 'euler':'mc');
    assert.equal(before.epoch,committed ? 2:1);
    assert.equal(!!before.lifecycle,committed);
    assert.equal(before.configured,'mc');
    assert.equal(before.oldDispatches,1);
    assert.equal(received.length,Number(['received','finished'].includes(point)));
    const request = before.requests[0];
    assert.equal(before.requests.length,Number(['assembly','started','received','finished'].includes(point)));
    if (request) {
      assert.equal(request.state,point === 'assembly' ? 'not-dispatched' : point === 'finished' ? 'finished':'unknown-sent');
      assert.equal(request.outcome,point === 'assembly' ? null : point === 'finished' ? 'received':'unknown-sent');
    }
    if (!committed) {
      assert.equal(boot(site,'cancel').phase,'open');
      boot(site,'commit');
    }
    assert.throws(() => boot(site,'cancel'),/already-committed/);
    const paused = ['hook','assembly','started','received'].includes(point);
    if (paused) assert.throws(() => boot(site,'send'),/paused/);
    assert.deepEqual(deliveries(site),received);
    const after = boot(site,paused ? 'repair':'send');
    assert.equal(after.epoch,paused ? 3:2);
    assert.equal(after.lifecycle?.isolated,1);
    assert.equal(after.requests.at(-1)?.outcome,'received');
    assert.equal(after.requests.length,before.requests.length+1);
    if (request) assert.notEqual(request.assembly_id,after.requests.at(-1)?.assembly_id);
    const packets = deliveries(site);
    assert.equal(packets.length,received.length+1);
    assert.equal(new Set(packets.map(p=>p.attemptId)).size,packets.length);
    for (const packet of packets) {
      const row = after.requests.find(r=>r.attempt_id === packet.attemptId);
      assert.equal(row?.payload_hash,packet.payloadHash);
      assert.equal(packet.receipt,sha256(JSON.stringify(after.lifecycle)));
      assert.ok(after.events.some(e => e.kind === 'started' && e.attemptId === packet.attemptId && e.epoch === packet.epoch && e.assemblyId === row?.assembly_id));
    }
    return {point,exit,receiptDigest:site.receiptDigest,gateDigest:site.gateDigest,before,received,after,packets};
  } finally { rmSync(site.layout.root,{recursive:true,force:true,maxRetries:5}); }
}
export async function runMatrix() {
  const cases = [];
  for (const point of points) cases.push(await runCase(point));
  return cases;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv[2] === 'worker' && process.send) {
    process.once('message',({site,point}:{site:Site;point:string}) => worker(site,point));
  } else {
    const git = (...args:string[]) => execFileSync('git',args,{cwd:repo,encoding:'utf8'}).trim();
    const commit = git('rev-parse','HEAD');
    assert.equal(git('status','--short'),'','clean implementation required');
    const fixtures = ['fixtures/first-turn.json','fixtures/t25-shadow.json'].map(path=>({path,hash:sha256(readFileSync(join(repo,path)))}));
    const cases = await runMatrix();
    assert.equal(git('rev-parse','HEAD'),commit);
    assert.equal(git('status','--short'),'');
    console.log(JSON.stringify({synthetic:true,liveOwner:false,realCanary:'evidence-gap',commit,fixtures,
      platform:process.platform,arch:process.arch,node:process.version,sqlite:process.versions.sqlite,cases},null,2));
  }
}
