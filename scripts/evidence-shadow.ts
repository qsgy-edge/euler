import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { check, fileIdentity, sha256, shadowWriteTables } from '@euler/core';
import { createShadowLayout, inspectShadowLayout, prepareShadow, reopenShadow, writeShadowEvidence } from '../apps/cli/src/shadow-stage.ts';
import type { ShadowLayout } from '../apps/cli/src/shadow-stage.ts';
import { createShadowSources, freezeShadowSources } from '../apps/cli/src/shadow-source.ts';
import { rebuildShadow } from '../apps/cli/src/shadow-rebuild.ts';
import { runShadowPairs, verifyShadowPairs } from '../apps/cli/src/shadow-pair.ts';
import { consumePreparation, sealPreparation, tableInventory, verifyPreparation } from './shadow-receipt.ts';
import { runShadowFaults, verifyFaultReceipts } from './shadow-faults.ts';

const repo = fileURLToPath(new URL('../',import.meta.url));
const title = 'T25 synthetic fresh-rebuild/shadow — synthetic=true';
const limits = { synthetic:true,realProviderEvidence:'evidence-gap',externalDispatches:0,liveDispatchCount:0,liveHook:false,
  realMCControlBaseline:false,realCutoverThreshold:null,liveOwner:false,realCanary:'T27-only',productionReadiness:'not-applicable' } as const;
const expectedPairs: Record<string,string> = {first:'expected difference',tight:'inconclusive',ambiguous:'equivalent',history:'equivalent',improve:'improvement',legacy:'legacy defect','no-search-fault':'regression','rule-drop-fault':'regression',empty:'equivalent',cancel:'inconclusive',freeze:'inconclusive',expand:'equivalent'};
function canonical(layout:ShadowLayout,snapshot:ReturnType<typeof freezeShadowSources>) {
  const tables = tableInventory(layout,snapshot);
  return {jobs:tables.capture_jobs!,events:tables.memory_events!,batches:tables.activation_batches!};
}
function validatePairs(pairs:ReturnType<typeof runShadowPairs>['pairs']) {
  check(pairs.length === Object.keys(expectedPairs).length && pairs.every(pair => pair.synthetic && expectedPairs[pair.scenario] === pair.classification
    && pair.control.hardGates.length === 0 && isDeepStrictEqual(pair.treatment.hardGates,pair.scenario === 'rule-drop-fault' ? ['missing-project-rule'] : [])
    && (pair.classification !== 'inconclusive' || pair.verdict === 'INCONCLUSIVE') && (pair.classification !== 'regression' || pair.verdict === 'FAIL')),'shadow-pair-gate');
}
function implementation() {
  const git = (...args:string[]) => execFileSync('git',['--no-optional-locks',...args],{cwd:repo,encoding:'utf8'}).trimEnd();
  const status = git('status','--short','-uall');
  const files = [...new Set([...git('diff','HEAD','--name-only').split('\n'),...git('ls-files','--others','--exclude-standard').split('\n')])]
    .filter(path=>path && (path.startsWith('apps/') || path.startsWith('packages/') || path.startsWith('scripts/')
      || path === 'fixtures/t25-shadow.json' || path === 'fixtures/first-turn.json' || path === 'package.json'));
  return {commit:git('rev-parse','HEAD'),tree:git('rev-parse','HEAD^{tree}'),status,
    // Bind dirty and untracked implementation inputs, not just HEAD.
    implementationDigest:sha256(JSON.stringify(files.sort().map(path=>[path,existsSync(join(repo,path)) ? sha256(readFileSync(join(repo,path))) : null])))};
}
function readOriginalBytes(layout: ShadowLayout, name: string) {
  inspectShadowLayout(layout); const path = join(layout.evidence,name); fileIdentity(path);
  check(statSync(path).isFile(),'shadow-evidence-file');
  return readFileSync(path);
}
function readOriginal(layout: ShadowLayout, name:string) {
  return JSON.parse(readOriginalBytes(layout, name).toString('utf8'));
}
function readSealedSidecar(layout: ShadowLayout, name: string, sealed: { locator: string; hash: string } | undefined) {
  const bytes = readOriginalBytes(layout, name);
  check(sealed?.locator === name && sealed.hash === sha256(bytes), 'shadow-sidecar-mismatch');
  return JSON.parse(bytes.toString('utf8'));
}
function writeSet(before:ReturnType<typeof tableInventory>, after:ReturnType<typeof tableInventory>) {
  check(isDeepStrictEqual(Object.keys(before),Object.keys(after)),'shadow-schema-changed');
  return Object.keys(after).filter(name => !isDeepStrictEqual(before[name],after[name])).map(name=>{
    check(shadowWriteTables.has(name),`shadow-forbidden-table:${name}`);return {name,before:before[name],after:after[name]};
  });
}
export async function runShadowEvidence(persistent = true) {
  const layout = createShadowLayout(persistent);
  try {
    createShadowSources(layout.source);const frozen = freezeShadowSources(layout.source);
    writeShadowEvidence(layout,'layout.json',layout);
    const snapshotSidecar = writeShadowEvidence(layout,'snapshot.json',frozen);
    const sandbox = prepareShadow(layout,frozen.snapshotDigest,frozen.mappingPolicyDigest);
    const before = tableInventory(layout,frozen);
    const initialTablesSidecar = writeShadowEvidence(layout,'initial-tables.json',before);
    const first = await rebuildShadow(layout,frozen), firstSeal = sealPreparation(layout,frozen);
    const firstCanonical = canonical(layout,frozen);
    const canonicalSidecar = writeShadowEvidence(layout,'canonical-before-replay.json',firstCanonical);
    const replay = await rebuildShadow(layout,frozen), secondSeal = sealPreparation(layout,frozen);
    check(isDeepStrictEqual(first.jobs,replay.jobs) && isDeepStrictEqual(firstSeal.jobs,secondSeal.jobs)
      && isDeepStrictEqual(firstSeal.eligible,secondSeal.eligible),'shadow-replay-mismatch');
    const queryProbe = {query:'Juniper',byteBudget:4096,status:replay.search.status,recordIds:replay.search.results.map(hit=>hit.unitId),modelRequests:0};
    check(queryProbe.status === 'ready' && isDeepStrictEqual(queryProbe.recordIds,firstSeal.eligible.map(h=>h.recordId)),'shadow-page-probe');
    const replayed = canonical(layout,frozen);
    check(isDeepStrictEqual(firstCanonical,replayed),'shadow-duplicate-canonical-write');
    const pairDir=join(layout.evidence,'pairs');mkdirSync(pairDir,{mode:0o700});
    const pairs = runShadowPairs(sandbox,pairDir,frozen.snapshotDigest);
    validatePairs(pairs.pairs);
    const receipt = sealPreparation(layout,frozen), receiptDigest = sha256(JSON.stringify(receipt));
    writeShadowEvidence(layout,'receipt.json',receipt);
    const faults = await runShadowFaults();writeShadowEvidence(layout,'faults.json',faults);
    check(faults.pass,'shadow-fault-case-failed');
    const report = {title,schema:'t25-synthetic-shadow@1',...limits,syntheticMechanism:'pass',implementation:implementation(),
      environment:{platform:process.platform,arch:process.arch,node:process.version,sqlite:process.versions.sqlite},rerun:'npm run evidence:shadow',
      fixture:{locator:'fixtures/t25-shadow.json',hash:sha256(readFileSync(join(repo,'fixtures/t25-shadow.json')))},snapshotDigest:frozen.snapshotDigest,
      mappingPolicyDigest:frozen.mappingPolicyDigest,queryProbe,receipt:{locator:'receipt.json',digest:receiptDigest},
      sidecars:{snapshot:snapshotSidecar,initialTables:initialTablesSidecar,canonicalBeforeReplay:canonicalSidecar},
      replay:{jobs:firstSeal.jobs.map(j=>j.jobId),eligible:firstSeal.eligible,newCanonicalEvents:replayed.events.rows-firstCanonical.events.rows,newJobs:replayed.jobs.rows-firstCanonical.jobs.rows,newBatches:replayed.batches.rows-firstCanonical.batches.rows},
      tables:writeSet(before,tableInventory(layout,frozen)),faults:{locator:'faults.json',digest:sha256(JSON.stringify(faults)),cases:faults.cases.length},
      ...pairs};
    writeShadowEvidence(layout,'report.json',report);verifyShadowReport(layout);
    return {root:layout.root,report:join(layout.evidence,'report.json'),receipt:join(layout.evidence,'receipt.json'),schema:report.schema,...limits,
      syntheticMechanism:report.syntheticMechanism,snapshotDigest:frozen.snapshotDigest,mappingPolicyDigest:frozen.mappingPolicyDigest,storeId:receipt.storeId,
      receiptDigest,pairs:pairs.pairs.length,faultCases:faults.cases.length,replay:report.replay,eligible:receipt.eligible.length,rejected:receipt.rejected.length};
  } catch(error) {
    if (persistent) console.error(`synthetic=true; incomplete evidence: ${layout.root}`);
    else rmSync(layout.root,{recursive:true,force:true});
    throw error;
  }
}
/** Recompute facts from fixed original locations. No caller-supplied DB, carrier, or report-relative paths. */
export function verifyShadowReport(layout: ShadowLayout) {
  const report = readOriginal(layout,'report.json'), receipt = readOriginal(layout,'receipt.json');
  check(report.title === title && report.schema === 't25-synthetic-shadow@1' && report.syntheticMechanism === 'pass'
    && Object.entries(limits).every(([k,v]) => report[k] === v),'shadow-not-synthetic');
  const fields = ['title','schema',...Object.keys(limits),'syntheticMechanism','implementation','environment','rerun','fixture','snapshotDigest','mappingPolicyDigest','queryProbe','receipt','sidecars','replay','tables','faults','pairs'];
  check(isDeepStrictEqual(Object.keys(report).sort(),fields.sort()) && isDeepStrictEqual(report.implementation,implementation()),'shadow-report-provenance');
  const snapshot = readSealedSidecar(layout,'snapshot.json',report.sidecars?.snapshot);
  const initialTables = readSealedSidecar(layout,'initial-tables.json',report.sidecars?.initialTables);
  const canonicalBeforeReplay = readSealedSidecar(layout,'canonical-before-replay.json',report.sidecars?.canonicalBeforeReplay);
  const fresh = freezeShadowSources(layout.source);
  const {observedAt,...facts} = fresh;
  check(Number.isFinite(Date.parse(snapshot.observedAt)) && isDeepStrictEqual(JSON.parse(JSON.stringify({...facts,observedAt:snapshot.observedAt})),snapshot)
    && report.snapshotDigest === fresh.snapshotDigest && report.mappingPolicyDigest === fresh.mappingPolicyDigest
    && report.fixture.locator === 'fixtures/t25-shadow.json' && report.fixture.hash === sha256(readFileSync(join(repo,'fixtures/t25-shadow.json'))),'shadow-fixture-mismatch');
  verifyPreparation(layout,receipt);
  check(isDeepStrictEqual(report.queryProbe,{query:'Juniper',byteBudget:4096,status:'ready',recordIds:receipt.eligible.map((h:{recordId:string})=>h.recordId),modelRequests:0}),'shadow-page-probe');
  check(report.receipt.locator === 'receipt.json' && sha256(JSON.stringify(receipt)) === report.receipt.digest,'shadow-receipt-mismatch');
  const sandbox = reopenShadow(layout,fresh.snapshotDigest,fresh.mappingPolicyDigest);
  verifyShadowPairs(sandbox,join(layout.evidence,'pairs'),{pairs:report.pairs},fresh.snapshotDigest);
  validatePairs(report.pairs);
  check(isDeepStrictEqual(canonical(layout,fresh),canonicalBeforeReplay),'shadow-replay-sidecar');
  const faults = readOriginal(layout,'faults.json');
  verifyFaultReceipts(faults);
  check(report.faults.locator === 'faults.json' && faults.cases.length === report.faults.cases
    && report.faults.digest === sha256(JSON.stringify(faults)),'shadow-fault-receipt');
  check(isDeepStrictEqual(report.replay.jobs,receipt.jobs.map((j:{jobId:string})=>j.jobId)) && isDeepStrictEqual(report.replay.eligible,receipt.eligible)
    && ['newJobs','newCanonicalEvents','newBatches'].every(k=>report.replay[k] === 0),'shadow-replay-mismatch');
  check(isDeepStrictEqual(report.tables,writeSet(initialTables,tableInventory(layout,fresh))),'shadow-table-receipt');
  return consumePreparation(layout,receipt,report.receipt.digest);
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  check(process.argv.length === 2,'shadow-no-path-arguments'); console.log(JSON.stringify(await runShadowEvidence(),null,2));
}
