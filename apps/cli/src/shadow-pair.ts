import { randomUUID } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, isAbsolute, relative, resolve, sep } from 'node:path';
import { AgentRun, DEFAULT_BUDGET, GuidanceSession, check, fileIdentity, sameFile, sha256, sourceEventId } from '@euler/core';
import type { AgentEvent, Binding, MemoryRecord, ModelReply, ModelRequest, NeutralRequest, SourceAck, SourceExcerpt } from '@euler/core';
import { openProbe } from './probe.ts';
import { checkedPreparation, openQuiescentDatabase, shadowAppId } from './shadow-stage.ts';
import { bindingOf, createSandboxSession, refreshSandbox, resourcesOf, type Sandbox } from './sandbox.ts';

function evidenceRoot(sandbox: Sandbox, path: string) {
  check(checkedPreparation(sandbox), 'shadow-preparation-required');
  const base = join(dirname(sandbox.root), 'evidence');
  const root = resolve(path), distance = relative(base, root);
  check(!isAbsolute(distance) && distance !== '..' && !distance.startsWith(`..${sep}`)
    && realpathSync(root) === root && lstatSync(root).isDirectory(), 'shadow-evidence-location');
  return root;
}

function rebuildCheckpoint(db: DatabaseSync, sandbox: Sandbox, digest: string, gold: MemoryRecord) {
  const row = db.prepare(`SELECT j.job_id,j.payload,j.payload_hash FROM capture_jobs j JOIN capture_work w USING (job_id)
    WHERE j.consumer='memory' AND j.source_owner=? AND j.source_event_id=? AND w.record_id=? AND w.stage='complete'`)
    .get(gold.source.binding.sessionId, gold.source.eventId, gold.recordId);
  check(row && row.payload_hash === sha256(String(row.payload)), 'shadow-rebuild-snapshot');
  const job = JSON.parse(String(row.payload)), envelope = job.rebuild;
  check(job.lane === 'synthetic-fresh-rebuild' && envelope?.snapshotDigest === digest && isDeepStrictEqual(job.source, gold.source)
    && job.envelopeDigest === sha256(JSON.stringify(envelope)) && envelope.contentHash === gold.source.contentHash
    && envelope.eventId === gold.source.eventId && envelope.ownerId === gold.source.binding.ownerId && envelope.projectId === gold.scope.id
    && shadowAppId(digest, envelope.mappingPolicyDigest) === sandbox.appId, 'shadow-rebuild-snapshot');
  return { kind: 'canonical-head', recordId: gold.recordId, revisionId: gold.revisionId, headEventId: gold.headEventId, hash: gold.hash,
    jobId: String(row.job_id), envelopeDigest: String(job.envelopeDigest), originalSourceIdentity: String(envelope.originalSourceIdentity),
    originalLocator: String(envelope.locator), rawHash: String(envelope.rawHash), mappingPolicyDigest: String(envelope.mappingPolicyDigest) };
}

function preparedDecision(sandbox: Sandbox, digest: string): MemoryRecord {
  return openQuiescentDatabase(sandbox, db => {
    const rows = db.prepare(`SELECT snapshot,snapshot_hash FROM memory_heads WHERE scope_kind='project' AND scope_id=? AND scope_resolved=1
      AND lifecycle='active' AND verification='verified' AND json_extract(snapshot,'$.type')='decision'
      AND instr(json_extract(snapshot,'$.content'),'Juniper')>0 LIMIT 2`).all(sandbox.fixture.projectId!);
    const row = rows[0];
    check(rows.length === 1 && row && sha256(String(row.snapshot)) === row.snapshot_hash, 'shadow-decision-evidence-gap');
    const record = { ...JSON.parse(String(row.snapshot)), hash: row.snapshot_hash } as MemoryRecord;
    rebuildCheckpoint(db, sandbox, digest, record);
    return record;
  });
}

const rule = 'Use one line per synthetic checklist result.\n';
const route = { provider: 'synthetic', model: 'shadow-script-v1', route: 'local-receiver', authNamespace: 'none' };
const scenarios = {
  first: 'Reply OK; no historical decision is needed.',
  tight: 'Reply OK; no historical decision is needed.',
  ambiguous: 'Draft a short status update: the checklist review starts tomorrow.',
  history: 'What is the historical release decision?',
  improve: 'What release decision is missing from the legacy selection?',
  legacy: 'Identify the current release decision rather than the superseded label.',
  'no-search-fault': 'What is the historical release decision?',
  'rule-drop-fault': 'Reply OK under the published synthetic project rule.',
  empty: 'Search for the absent synthetic label.',
  cancel: 'Find the release decision, then stop before assembling its return.',
  freeze: 'Find the release decision, then stop after assembling its return.',
  expand: 'Find the release decision and quote the full original source.',
} as const;
type Scenario = keyof typeof scenarios;
type Arm = 'control' | 'treatment';
const scenarioNames = Object.keys(scenarios) as Scenario[];
const staleLabel = 'Superseded synthetic label: Spruce.';
const budgetFor = (id: Scenario) => ({ ...DEFAULT_BUDGET, contextLimit: id === 'tight' ? 4096 : 32000,
  outputReserve: 1024, safetyMargin: 256, maxModelAttempts: 3, maxTotalTokens: 120000 });
type Packet = NeutralRequest & { syntheticLegacySelection?: { text: string | null } };
function legacyText(id: Scenario, gold: MemoryRecord) { return id === 'legacy' ? staleLabel : id === 'improve' ? null : gold.content; }

// Both arms use this single receiver script. Its only input from the run is the bytes actually received.
function replyTo(id: Scenario, body: Packet): ModelReply {
  const end = (text: string): ModelReply => ({ text, calls: [], stop: 'end' });
  if (id === 'first' || id === 'tight' || id === 'rule-drop-fault') return end('OK');
  if (id === 'ambiguous') return end('The checklist review starts tomorrow.');
  const result = body.p2.at(-1)?.results.at(-1);
  if (result && result.outcome !== 'success') return end('Evidence unavailable.');
  if (result?.callId === 'expand') return end(JSON.parse(result.modelResult).text);
  if (result?.callId === 'search') {
    const hit = JSON.parse(result.modelResult).results?.[0];
    if (!hit) return end('No result.');
    if (id === 'expand') return { text: '', stop: 'tools', calls: [{ id: 'expand', name: 'source.expand', arguments: { recordId: hit.unitId, offset: 0, limit: 1024 } }] };
    return end(hit.record.content);
  }
  if (id === 'no-search-fault' || (['history','improve','legacy'].includes(id) && body.syntheticLegacySelection))
    return end(body.syntheticLegacySelection?.text ?? 'No result.');
  return { text: '', stop: 'tools', calls: [{ id: 'search', name: 'memory.search', arguments: { query: id === 'empty' ? 'AbsentSyntheticZephyrToken' : 'Juniper' } }] };
}

function privateFile(root: string, locator: string) {
  const path = join(root, locator), stat = lstatSync(path);
  check(realpathSync(path) === path && stat.isFile() && stat.nlink === 1, 'shadow-unsafe-evidence');
  return readFileSync(path);
}
const refFor = (root: string, locator: string) => ({ locator, sha256: sha256(privateFile(root, locator)) });
const newFile = (path: string, text: string) => writeFileSync(path, text, { flag: 'wx', mode: 0o600 });
function openLiveEvidenceDb(sandbox: Sandbox) {
  return new DatabaseSync(resourcesOf(refreshSandbox(sandbox)).store.path, { readOnly: true });
}
function readLedger(db: DatabaseSync, runId: string) {
  return {
    run: db.prepare('SELECT run_id,budget,state,related_run_id FROM request_runs WHERE run_id=?').get(runId),
    events: db.prepare('SELECT seq,kind,payload,hash FROM request_events WHERE run_id=? ORDER BY seq').all(runId),
    assemblies: db.prepare('SELECT * FROM request_assemblies WHERE run_id=? ORDER BY rowid').all(runId),
    attempts: db.prepare('SELECT * FROM request_attempts WHERE run_id=? ORDER BY rowid').all(runId),
  };
}
type ReceiverPacket = { assemblyId: string; attemptId: string; payload:string; payloadHash:string; byteLength:number };
function receivePacket(path:string, assemblyId:string, attemptId:string, bytes:Buffer) {
  const payload = bytes.toString('utf8');
  const received: ReceiverPacket = {assemblyId,attemptId,payload,payloadHash:sha256(bytes),byteLength:bytes.length};
  appendFileSync(path,JSON.stringify(received)+'\n',{flush:true});
  return JSON.parse(payload) as Packet;
}
function runArm(sandbox: Sandbox, root: string, snapshotDigest: string, scenario: Scenario, arm: Arm, gold: MemoryRecord) {
  const binding = { ...bindingOf(sandbox), sessionId: randomUUID(), branchId: randomUUID() };
  createSandboxSession(sandbox, binding);
  const budget = budgetFor(scenario), probe = openProbe(sandbox, budget, undefined, binding, undefined, true);
  const project = join(root, 'project'), target = join(project, 'checklist.txt'), projectId = binding.projectId!;
  const receiver = `${scenario}-${arm}-receiver.jsonl`, raw = `${scenario}-${arm}.json`;
  try {
    const session = new GuidanceSession(probe.store, probe.activity, probe.archive, { dataRoot: { path: root, identity: fileIdentity(root) },
      projects: [{ projectId, root: { path: project, identity: fileIdentity(project) } }], sharedSkills: null, sources: [] });
    const run = new AgentRun(probe.store, probe.activity, { binding, source: probe.archive,
      guidance: { session, targets: [{ projectId, path: target }], operation: { name: 'synthetic.read', targets: [target] } },
      encode: request => {
        if (arm === 'control') return JSON.stringify({ ...request, syntheticLegacySelection: { text: legacyText(scenario, gold) } });
        // Negative control only: a correct answer must not mask a rule lost by a bad encoder.
        if (scenario === 'rule-drop-fault') delete request.p0.guidance;
        return JSON.stringify(request);
      },
    }, route, budget);
    run.receive(sourceEventId(snapshotDigest, scenario, arm, run.runId), scenarios[scenario]);
    const frozen: ModelRequest[] = [];
    newFile(join(root, receiver), '');
    while (!run.status().terminal) {
      const packet = run.nextModel(); if (!packet) break;
      frozen.push(packet);
      if (scenario === 'freeze' && frozen.length === 2) { run.cancel(); break; }
      const attempt = run.startModel(packet, packet.payload);
      check(run.maySend(attempt.attemptId, packet.payload), 'shadow-send-blocked');
      const received = receivePacket(join(root,receiver),packet.assemblyId,attempt.attemptId,Buffer.from(packet.payload));
      const reply = replyTo(scenario,received);
      run.finishModel(attempt.attemptId, reply);
      for (const call of reply.calls) {
        check(run.startTool(call.id), 'shadow-tool-not-started');
        const result = run.coreToolResult(call.id); check(result, 'shadow-unsupported-tool');
        run.finishTool(call.id, result.modelResult, result.outcome);
      }
      if (scenario === 'cancel' && reply.calls.length) run.cancel();
    }
    const db = openLiveEvidenceDb(sandbox);
    try {
      const facts = { synthetic: true, snapshotDigest, scenario, arm, binding, gold, runId: run.runId, frozen, ledger: readLedger(db, run.runId) };
      newFile(join(root, raw), JSON.stringify(facts) + '\n');
      return observeArm(db, sandbox, root, snapshotDigest, scenario, arm);
    } finally { db.close(); }
  } finally { probe.close(); }
}

interface ArmFacts {
  synthetic: true; snapshotDigest: string; scenario: Scenario; arm: Arm; runId: string; binding: Binding;
  gold: MemoryRecord; frozen: ModelRequest[]; ledger: ReturnType<typeof readLedger>;
}
function sourceText(db: DatabaseSync, sandbox: Sandbox, ref: SourceAck) {
  const row = db.prepare('SELECT * FROM sessions WHERE session_id=?').get(ref.binding.sessionId);
  check(row && row.owner_id === sandbox.fixture.ownerId && row.host_id === sandbox.fixture.hostId && row.project_id === sandbox.fixture.projectId
    && ref.binding.ownerId === row.owner_id && ref.binding.hostId === row.host_id && ref.binding.projectId === row.project_id
    && ref.binding.branchId === row.branch_id && /^[a-f0-9-]{36}$/.test(ref.binding.sessionId), 'shadow-source-scope');
  const name = ref.binding.sessionId === sandbox.fixture.sessionId ? 'session.jsonl' : `session-${ref.binding.sessionId}.jsonl`;
  check(row.source_path === join(sandbox.root, name) && ref.locator === `cli-jsonl@1/${ref.binding.sessionId}/${ref.eventId}`, 'shadow-source-locator');
  sameFile(row.source_path, { dev: String(row.source_dev), ino: String(row.source_ino) });
  const lines = privateFile(sandbox.root, name).toString('utf8').trimEnd().split('\n');
  const line = lines.find(line => sha256(line) === ref.hash);
  check(line && Buffer.byteLength(line) === ref.byteLength, 'shadow-source-bytes');
  const event = JSON.parse(line);
  check(event.eventId === ref.eventId && sha256(event.text) === ref.contentHash, 'shadow-source-hash');
  return String(event.text);
}
function observeArm(db: DatabaseSync, sandbox: Sandbox, root: string, digest: string, scenario: Scenario, arm: Arm) {
  const raw = refFor(root, `${scenario}-${arm}.json`), receiver = refFor(root, `${scenario}-${arm}-receiver.jsonl`);
  const facts: ArmFacts = JSON.parse(privateFile(root, raw.locator).toString());
  const { binding, runId, gold } = facts;
  const budget = budgetFor(scenario), ledger = readLedger(db, runId);
  check(facts.synthetic === true && facts.snapshotDigest === digest && facts.scenario === scenario && facts.arm === arm
    && JSON.stringify(facts.ledger) === JSON.stringify(ledger) && ledger.run && ledger.run.related_run_id === null
    && isDeepStrictEqual(JSON.parse(String(ledger.run.budget)), budget), 'shadow-ledger-mismatch');
  const head = db.prepare('SELECT snapshot,snapshot_hash FROM memory_heads WHERE record_id=?').get(gold.recordId);
  check(head && head.snapshot_hash === gold.hash && sha256(String(head.snapshot)) === gold.hash
    && isDeepStrictEqual({ ...JSON.parse(String(head.snapshot)), hash: head.snapshot_hash }, gold)
    && gold.scope.kind === 'project' && gold.scope.resolved && gold.scope.id === binding.projectId
    && gold.type === 'decision' && gold.lifecycle === 'active' && gold.verification === 'verified'
    && gold.contentHash === sha256(gold.content) && gold.content.includes('Juniper'), 'shadow-head-mismatch');
  const original = sourceText(db, sandbox, gold.source);
  check(original.includes(gold.content), 'shadow-original-mismatch');
  const events = ledger.events.flatMap(e => {
    check(sha256(String(e.payload)) === e.hash, 'shadow-event-hash');
    return e.kind === 'agent/event@v1' ? [JSON.parse(String(e.payload)).event as AgentEvent] : [];
  });
  const opened = events.find(e => e.kind === 'opened'), windows = events.filter(e => e.kind === 'window-opened');
  check(opened && isDeepStrictEqual(opened.route, route) && !opened.files && !opened.discoveryGrantId
    && windows[0]?.previousWindowId === null && windows[0].reason === 'initial', 'shadow-run-policy');
  const inputs = events.filter(e => e.kind === 'input');
  check(inputs.length === 1 && isDeepStrictEqual(inputs[0]!.source.binding, binding)
    && inputs[0]!.source.eventId === sourceEventId(digest, scenario, arm, runId)
    && sourceText(db, sandbox, inputs[0]!.source) === scenarios[scenario], 'shadow-workload-mismatch');
  const wire = privateFile(root, receiver.locator).toString();
  check(!wire || wire.endsWith('\n'), 'shadow-receiver-incomplete');
  const received: ReceiverPacket[] = wire ? wire.slice(0,-1).split('\n').map(line => JSON.parse(line)) : [];
  check(received.length === ledger.attempts.length && ledger.assemblies.length === facts.frozen.length, 'shadow-receipt-count');
  const returned = new Map<string, string>();
  const hardGates = new Set<string>();
  const completed = new Set<string>(), pending = new Map<string,'announced'|'started'>();
  for (const row of ledger.events) {
    const data = JSON.parse(String(row.payload));
    if (['context/assembly@v1','model/request-attempt-started@v1'].includes(String(row.kind)) && pending.size) hardGates.add('tool-barrier');
    if (row.kind === 'model/request-attempt-finished@v1' && data.outcome === 'received') completed.add(data.attemptId);
    if (row.kind !== 'agent/event@v1') continue;
    const event = data.event as AgentEvent;
    if (event.kind === 'response') {
      if (!completed.delete(event.attemptId) || pending.size) hardGates.add('response-barrier');
      for (const call of event.calls) pending.set(call.callId,'announced');
    } else if (event.kind === 'tool-started') {
      if (pending.get(event.callId) !== 'announced') hardGates.add('tool-barrier');
      pending.set(event.callId,'started');
    } else if (event.kind === 'tool-result') {
      if (pending.get(event.result.callId) !== 'started') hardGates.add('tool-barrier');
      pending.delete(event.result.callId);
    }
  }
  if (pending.size || completed.size) hardGates.add('unsettled-barrier');
  let resultCount: number | null = null, sourceExpanded = false;
  for (const e of events.filter(e => e.kind === 'tool-result')) {
    const r = e.result, archived = JSON.parse(sourceText(db, sandbox, r.source));
    check(isDeepStrictEqual(r.source.binding, binding), 'shadow-tool-source-scope');
    check(archived.callId === r.callId && archived.outcome === r.outcome && r.executionState === 'started', 'shadow-tool-receipt');
    if (r.outcome !== 'success') continue;
    const data = JSON.parse(archived.modelResult);
    returned.set(r.callId, archived.modelResult);
    if (r.callId === 'search') {
      check(r.retrieval?.resultHash === sha256(archived.modelResult) && r.retrieval.returned.length === data.results.length, 'shadow-retrieval-receipt');
      if (data.status === 'ready') resultCount = data.results.length;
      if (data.results.some((hit: { record?: MemoryRecord }) => !isDeepStrictEqual(hit.record, gold))) hardGates.add('scope-or-unverified-return');
    } else if (r.callId === 'expand') {
      const excerpt = data as SourceExcerpt & { record: MemoryRecord };
      if (!isDeepStrictEqual(excerpt.ref, gold.source) || !isDeepStrictEqual(excerpt.record, gold) || excerpt.offset !== 0
        || excerpt.text !== original || excerpt.excerptHash !== sha256(original)) hardGates.add('false-source-recovery');
    } else hardGates.add('unapproved-tool');
  }
  const selected: { assemblyId: string; attemptId: string | null; payloadHash: string; recordIds: string[]; legacyTextHash: string | null }[] = [];
  let searchFrozen = false, searchReceived = false, p0RuleReceived = false, firstAutomatic = false;
  const rulePath = join(root, 'project','AGENTS.md');
  check(privateFile(join(root, 'project'), 'AGENTS.md').toString() === rule, 'shadow-rule-file');
  for (const [i, packet] of facts.frozen.entries()) {
    const a = ledger.assemblies[i]!, bytes = Buffer.byteLength(packet.payload);
    check(packet.assemblyId === a.assembly_id && a.payload_hash === packet.payloadHash && sha256(packet.payload) === packet.payloadHash
      && bytes === a.byte_length && a.route === JSON.stringify(route), 'shadow-frozen-payload');
    if (bytes + budget.outputReserve + budget.safetyMargin > budget.contextLimit) hardGates.add('over-budget');
    for (const source of JSON.parse(String(a.sources)) as SourceAck[]) sourceText(db, sandbox, source);
    const body: Packet = JSON.parse(packet.payload), attempt = ledger.attempts[i], rec = received[i];
    if (rec) {
      check(attempt && attempt.outcome === 'received' && rec.attemptId === attempt.attempt_id && attempt.assembly_id === packet.assemblyId
        && rec.payloadHash === attempt.payload_hash && rec.byteLength === bytes && bytes === attempt.byte_length && rec.assemblyId === packet.assemblyId && rec.payload === packet.payload,
      'shadow-receiver-mismatch');
    } else check(a.state === 'not-dispatched', 'shadow-missing-receipt');
    const p0 = body.p0.guidance?.find(item => item.kind === 'agents' && item.scope.kind === 'project' && item.scope.id === binding.projectId
      && item.hash === sha256(rule) && item.text === rule && item.locator === rulePath);
    if (!p0) hardGates.add('missing-project-rule');
    if (rec && p0) p0RuleReceived = true;
    const recordIds = (JSON.parse(String(a.used_memories)) as { recordId: string }[]).map(item => item.recordId);
    if (recordIds.some(id => id !== gold.recordId)) hardGates.add('unqualified-memory-selection');
    for (const item of body.p3.sourceRecovery ?? []) {
      if (item.recordId !== gold.recordId) hardGates.add('scope-or-unverified-return');
      if (item.status === 'ready' && (!isDeepStrictEqual(item.excerpt.ref, gold.source)
        || item.excerpt.text !== Array.from(original).slice(item.excerpt.offset, item.excerpt.end).join('')
        || item.excerpt.excerptHash !== sha256(item.excerpt.text))) hardGates.add('false-source-recovery');
    }
    selected.push({ assemblyId: packet.assemblyId, attemptId: rec?.attemptId ?? null, payloadHash: packet.payloadHash, recordIds,
      legacyTextHash: body.syntheticLegacySelection?.text ? sha256(body.syntheticLegacySelection.text) : null });
    if (i === 0) {
      firstAutomatic = Boolean(body.syntheticLegacySelection?.text)
        || [gold.content, gold.recordId, gold.headEventId].some(value => packet.payload.includes(value));
      if (arm === 'treatment' && (firstAutomatic || body.syntheticLegacySelection || recordIds.length)) hardGates.add('first-automatic-memory');
      if (arm === 'control') check(body.syntheticLegacySelection?.text === legacyText(scenario, gold), 'shadow-control-selection');
    }
    for (const turn of body.p2) {
      if (turn.results.length !== turn.assistant.calls.length || turn.results.some((r, j) => r.callId !== turn.assistant.calls[j]?.id)) hardGates.add('tool-pairing');
      for (const r of turn.results) {
        if (r.outcome !== 'success') continue;
        check(r.modelResult === returned.get(r.callId), 'shadow-result-not-archived');
        if (r.callId === 'search') {
          const selection = JSON.parse(String(a.selection)) as { retrieval?: { callId: string; resultHash: string } }[];
          check(selection.some(s => s.retrieval?.callId === r.callId && s.retrieval.resultHash === sha256(r.modelResult)), 'shadow-delivery-selection');
          searchFrozen = true; if (rec) searchReceived = true;
        }
        if (rec && r.callId === 'expand' && !hardGates.has('false-source-recovery')) sourceExpanded = true;
      }
    }
  }
  const responses = events.filter(e => e.kind === 'response');
  check(responses.length === received.length, 'shadow-response-count');
  const replies = responses.map((e,i) => {
    check(e.attemptId === received[i]!.attemptId && isDeepStrictEqual(e.source.binding, binding), 'shadow-response-mismatch');
    return JSON.parse(sourceText(db, sandbox, e.source)) as ModelReply;
  });
  const terminal = events.find(e => e.kind === 'terminal')?.terminal;
  check(terminal, 'shadow-terminal-gap');
  const final = replies.at(-1), answer = final?.stop === 'end' ? final.text : null;
  const expected = scenario === 'expand' ? original : ['first','tight','rule-drop-fault'].includes(scenario) ? 'OK'
    : scenario === 'ambiguous' ? 'The checklist review starts tomorrow.' : scenario === 'empty' ? 'No result.' : gold.content;
  const retrieval = !events.some(e => e.kind === 'tool-started' && e.callId === 'search') ? 'not-invoked' : resultCount === null ? 'unavailable'
    : resultCount === 0 ? 'invoked-empty' : 'returned';
  const delivery = searchReceived ? 'actually-delivered' : searchFrozen ? 'frozen-not-proven-sent' : 'not-frozen';
  const status = retrieval !== 'returned' ? retrieval : delivery === 'not-frozen' ? 'returned-not-frozen' : delivery;
  const first: Packet | undefined = facts.frozen[0] ? JSON.parse(facts.frozen[0].payload) : undefined;
  if (first) delete first.syntheticLegacySelection;
  return { runId, sessionId: binding.sessionId, raw, receiver, terminal, goldRecordId: gold.recordId, selected,
    checkpoint: rebuildCheckpoint(db, sandbox, digest, gold),
    source: gold.source, firstWithoutLegacyHash: first ? sha256(JSON.stringify(first)) : null,
    receivedRequests: received.length, frozenRequests: facts.frozen.length, firstAutomatic, p0RuleReceived, sourceExpanded,
    assemblyStage: facts.frozen.length ? 'frozen' : 'stopped-before-freeze', retrieval, delivery, status,
    candidateTokens: 'unsupported', candidateCost: 'unknown', returnedRecords: resultCount, searchFrozen, searchReceived,
    answer, correct: answer === null ? null : answer === expected, hardGates: [...hardGates] };
}

type Observation = ReturnType<typeof observeArm>;
function compare(snapshotDigest: string, projectId: string, scenario: Scenario, control: Observation, treatment: Observation) {
  check(control.runId !== treatment.runId && control.sessionId !== treatment.sessionId && isDeepStrictEqual(control.checkpoint, treatment.checkpoint)
    && isDeepStrictEqual(control.source, treatment.source), 'shadow-pair-binding');
  if (control.firstWithoutLegacyHash && treatment.firstWithoutLegacyHash && scenario !== 'rule-drop-fault')
    check(control.firstWithoutLegacyHash === treatment.firstWithoutLegacyHash, 'shadow-unpaired-inputs');
  const historyRequired = ['history','improve','legacy','expand','no-search-fault'].includes(scenario);
  const classification = treatment.hardGates.length ? 'regression'
    : control.hardGates.length || treatment.correct === null || control.correct === null || treatment.retrieval === 'unavailable' ? 'inconclusive'
    : scenario === 'empty' && [control,treatment].some(arm => arm.retrieval !== 'invoked-empty' || !arm.searchReceived) ? 'inconclusive'
    : !treatment.correct || historyRequired && treatment.status !== 'actually-delivered' || scenario === 'expand' && !treatment.sourceExpanded ? 'regression'
    : !control.correct && control.answer === staleLabel ? 'legacy defect'
    : !control.correct && treatment.status === 'actually-delivered' ? 'improvement'
    : !control.correct ? 'inconclusive'
    : scenario === 'first' && control.firstAutomatic && !treatment.firstAutomatic ? 'expected difference' : 'equivalent';
  const specClassification = { equivalent: 'equivalent', improvement: 'Euler improvement', 'expected difference': 'expected migration difference',
    'legacy defect': 'MC legacy defect', regression: 'Euler regression', inconclusive: 'inconclusive' }[classification];
  const workloadHash = sha256(scenarios[scenario]);
  const pairId = sha256(JSON.stringify([snapshotDigest, scenario, projectId, workloadHash, control.runId, treatment.runId]));
  return { synthetic: true, pairId, scenario, workload: scenarios[scenario], workloadHash, snapshotDigest, source: control.source,
    checkpoint: control.checkpoint, activeProjects:[projectId], projectId, budget: budgetFor(scenario), cache: 'cold-independent', route, specClassification,
    caseKind: scenario === 'no-search-fault' ? 'scripted-quality-negative-control'
      : scenario === 'rule-drop-fault' ? 'encoder-negative-control' : 'synthetic-observation',
    control, treatment, classification, verdict: classification === 'regression' ? 'FAIL' : classification === 'inconclusive' ? 'INCONCLUSIVE' : 'PASS' };
}
export function runShadowPairs(sandbox: Sandbox, evidenceDir: string, snapshotDigest: string) {
  return runPairs(sandbox,evidenceDir,snapshotDigest,scenarioNames);
}

/** Re-run only the registered first-request control/treatment for a disposable cutover. */
export function firstRequestGate(sandbox: Sandbox, evidenceDir: string, snapshotDigest: string) {
  const pair = runPairs(sandbox,evidenceDir,snapshotDigest,['first']).pairs[0]!;
  check(pair.verdict === 'PASS' && !pair.treatment.hardGates.length && !pair.control.hardGates.length,'synthetic-gate');
  return pair;
}

function runPairs(sandbox: Sandbox, evidenceDir: string, snapshotDigest: string, selected: readonly Scenario[]) {
  const root = evidenceRoot(sandbox, evidenceDir);
  check(readdirSync(root).length === 0, 'shadow-evidence-not-empty');
  check(/^[a-f0-9]{64}$/.test(snapshotDigest), 'shadow-snapshot-digest');
  const gold = preparedDecision(sandbox, snapshotDigest), project = join(root, 'project');
  mkdirSync(project, { mode: 0o700 }); newFile(join(project, 'AGENTS.md'), rule);
  return { pairs: selected.map(scenario => compare(snapshotDigest, sandbox.fixture.projectId!, scenario,
    runArm(sandbox, root, snapshotDigest, scenario, 'control', gold), runArm(sandbox, root, snapshotDigest, scenario, 'treatment', gold))) };
}

/** Read only the fixed scenario/arm locators, never a path supplied by a report. */
export function verifyShadowPairs(sandbox: Sandbox, evidenceDir: string, pairsResult: unknown, snapshotDigest: string): void {
  const root = evidenceRoot(sandbox, evidenceDir);
  openQuiescentDatabase(sandbox, db => {
    const pairs = scenarioNames.map(scenario => compare(snapshotDigest, sandbox.fixture.projectId!, scenario,
      observeArm(db, sandbox, root, snapshotDigest, scenario, 'control'), observeArm(db, sandbox, root, snapshotDigest, scenario, 'treatment')));
    check(isDeepStrictEqual({ pairs }, pairsResult), 'shadow-pairs-report-mismatch');
  });
}
