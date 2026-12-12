import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loopbackProvider } from './support/loopback-provider.ts';
import type { TestContext } from 'node:test';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { AGENT_BUDGET } from '../src/agent-cli.ts';
import { startCli, sendCommand } from '../src/process-driver.ts';
import { openSandbox, resourcesOf } from '../src/sandbox.ts';
import { inspectProjectRuleRanges, sha256 } from '@euler/core';
import type { PurgeCarrierSelection, PurgeManifest } from '@euler/core';

const rule = '通报落款使用「签收灯：青砚」。', other = '日期必须使用 ISO 8601。';
async function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-rule-'))), projectId = randomUUID();
  const bootstrap = startCli(['session-create', '--owner', randomUUID(), '--host', randomUUID()]);
  assert.equal((await bootstrap.exit).code, 0);
  const sandbox = String(bootstrap.observations.find(o => o.event === 'session-created')!.root);
  const children: ReturnType<typeof startCli>[] = [];
  t.after(async () => {
    for (const cli of children) if (cli.child.exitCode === null && cli.child.signalCode === null) cli.child.kill();
    await Promise.all(children.map(cli => cli.exit));
    rmSync(root, { recursive: true, force: true }); rmSync(sandbox, { recursive: true, force: true });
  });
  const start = (args: string[], env?: NodeJS.ProcessEnv) => {
    const configured = args.includes('--transport-config');
    const cli = startCli(args, configured ? 150000 : 15000, undefined, configured ? {
      ...process.env, ...env, T13_PREREQUISITE_FIXTURE: 'accept', T13_PREREQUISITE_TARGETS: 'session',
      NODE_OPTIONS: `${env?.NODE_OPTIONS ?? process.env.NODE_OPTIONS ?? ''} --import=${new URL('./support/capture-prerequisite-fixture.mjs', import.meta.url).href}`,
    } : env);
    children.push(cli);
    return cli;
  };
  const cli = start(['session', '--sandbox', sandbox]); await cli.waitFor('session-ready');
  return { cli, start, sandbox, file: join(root, 'AGENTS.md'), root, projectId, bind: '/bind ' + JSON.stringify({ projectId, root }) };
}

async function modelRoute(t: TestContext, root: string, respond: (body: string) => object) {
  const server = createServer(async (req, res) => { let body = ''; for await (const chunk of req) body += chunk;
  res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [respond(body)] })); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });
  const route = join(root, 'route.json'); writeFileSync(route, JSON.stringify({ provider: 'fixture', model: 'rule-reader', baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    authNamespace: 'test', credentialEnv: 'EULER_RULE_TEST', authorization: 'synthetic-test-only', contextWindow: AGENT_BUDGET.contextLimit, maxTokens: AGENT_BUDGET.outputReserve, budget: AGENT_BUDGET }));
  return route;
}
const localEnv = (route: string) => ({ ...process.env, ...loopbackProvider(route, 'local-fixture') });
const done = { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' };

test('a started rule cleanup accepts partial erasure only within the frozen ranges', () => {
  const prefix = 'Independent rule\r\n', bytes = Buffer.from(prefix + rule + '\r\n'), id = randomUUID();
  const range = { offset: Buffer.byteLength(prefix), bytes: Buffer.byteLength(rule) };
  const erased = Buffer.from(bytes); erased.fill(32, range.offset, range.offset + range.bytes);
  const selection: PurgeCarrierSelection = { role: 'project-output', file: { path: '/project/AGENTS.md', identity: { dev: '1', ino: '2' } },
    hash: sha256(bytes), bytes: bytes.length, entries: [{ id, hash: sha256(id + ':' + sha256(rule)) }],
    ruleCleanup: { ranges: [range], afterHash: sha256(erased) } };
  assert.deepEqual(inspectProjectRuleRanges(selection, bytes), erased);
  const partial = Buffer.from(bytes); partial.fill(32, range.offset, range.offset + Math.floor(range.bytes / 2));
  assert.throws(() => inspectProjectRuleRanges(selection, partial), /purge-project-output-changed/);
  assert.deepEqual(inspectProjectRuleRanges(selection, partial, true), erased);
  partial[0] = 120;
  assert.throws(() => inspectProjectRuleRanges(selection, partial, true), /purge-project-output-changed/);
});

test('setting a rule neither grants a file root nor turns natural conversation into a write', async t => {
  const { cli, bind } = await setup(t);
  assert.equal((await sendCommand(cli, '设为项目规则：' + rule, 'session-command-rejected')).reason, 'project-rule-root-required');
  assert.equal((await sendCommand(cli, '以后都这样。', 'session-command-rejected')).reason, 'explicit-route-model-auth-budget-required');
  if (process.platform !== 'win32') {
    await sendCommand(cli, bind, 'session-bound');
    assert.equal((await sendCommand(cli, '设为项目规则：' + rule, 'session-command-rejected')).reason, 'project-rule-file-unavailable');
  }
  cli.command('/exit'); assert.equal((await cli.exit).code, 0);
});

test('owner rule preview, rejection, publication and selective privacy purge use the actual project file', { skip: process.platform !== 'win32' }, async t => {
  const { cli, start, sandbox, file, bind, root } = await setup(t);
  await sendCommand(cli, bind, 'session-bound');
  const mem = await sendCommand(cli, '记住偏好：' + rule, 'remember-result'); assert.equal(mem.status, 'activated');
  assert.ok(!existsSync(file));
  const second = await sendCommand(cli, '记住偏好：' + other, 'remember-result'); assert.equal(second.status, 'activated');
  let offer = await sendCommand(cli, '设为项目规则：' + other, 'file-approval');
  assert.equal(offer.path, file); assert.ok(!existsSync(file)); assert.equal(offer.content, other + '\n');
  assert.equal((await sendCommand(cli, String(offer.rejectCommand), 'project-rule-result')).saved, false); assert.ok(!existsSync(file));
  offer = await sendCommand(cli, '设为项目规则：' + rule, 'file-approval');
  assert.equal((await sendCommand(cli, String(offer.command), 'project-rule-result')).saved, true);
  offer = await sendCommand(cli, '设为项目规则：' + other, 'file-approval');
  assert.equal(offer.content, rule + '\n' + other + '\n'); assert.equal(readFileSync(file, 'utf8'), rule + '\n');
  assert.equal((await sendCommand(cli, String(offer.command), 'project-rule-result')).saved, true);
  assert.equal(readFileSync(file, 'utf8'), offer.content); assert.equal((await sendCommand(cli, '/status', 'session-status')).networkCount, 0);
  assert.equal((await sendCommand(cli, '设为项目规则：' + rule, 'session-command-rejected')).reason, 'project-rule-already-present');
  cli.command('/exit'); assert.equal((await cli.exit).code, 0);
  const original = readFileSync(file, 'utf8'); writeFileSync(file, original + rule + '\n');
  const purge = start(['purge', '--sandbox', sandbox, '--record', String(mem.recordId)]);
  try {
    const rejected = await purge.waitFor('purge-rejected'); assert.match(String(rejected.reason), /project-rule-owner-review-required/);
    assert.equal(readFileSync(file, 'utf8'), original + rule + '\n');
  } finally { writeFileSync(file, original + '另一条手写规则。\n'); }
  const preview = await sendCommand(purge, 'acquire', 'purge-preview');
  const selected = (preview.manifest as PurgeManifest).carriers.find(c => c.file.path === file)!;
  assert.equal(selected.ruleCleanup?.ranges.length, 1);
  assert.equal((await sendCommand(purge, String(preview.phrase), 'purge-result')).status, 'logical-commit');
  assert.equal((await sendCommand(purge, 'cleanup', 'purge-result')).status, 'controlled-complete');
  assert.equal((await purge.exit).code, 0);
  const db = new DatabaseSync(resourcesOf(openSandbox(sandbox)).store.path, { readOnly: true });
  try {
    const surviving = db.prepare('SELECT binding_json,memory_refs FROM project_rule_publications').all();
    assert.equal(surviving.length, 1);
    assert.deepEqual(JSON.parse(String(surviving[0]!.memory_refs)), [second.recordId]);
    const { publicationReceipt } = JSON.parse(String(surviving[0]!.binding_json));
    assert.deepEqual(Object.keys(publicationReceipt).sort(), ['completedEventId', 'preparedEventId']);
    const events = db.prepare('SELECT run_id,payload,kind FROM request_events WHERE event_id IN (?,?) ORDER BY seq')
      .all(publicationReceipt.preparedEventId, publicationReceipt.completedEventId);
    assert.equal(events.length, 2); assert.equal(events[0]!.run_id, events[1]!.run_id);
    assert.ok(events.every(e => e.kind === 'agent/event@v1' && e.payload === null));
  } finally { db.close(); }
  const retained = readFileSync(file, 'utf8'); assert.equal(retained, ' '.repeat(Buffer.byteLength(rule)) + '\n' + other + '\n另一条手写规则。\n');
  for (const name of readdirSync(sandbox)) assert.ok(!readFileSync(join(sandbox, name)).includes(Buffer.from(rule)), name);
  const create = start(['session-create', '--sandbox', sandbox]); assert.equal((await create.exit).code, 0);
  const session = (create.observations.find(o => o.event === 'session-created')!.binding as { sessionId: string }).sessionId;
  const bodies: string[] = [], route = await modelRoute(t, root, body => { bodies.push(body); return done; });
  const reader = start(['session', '--sandbox', sandbox, '--session', session, '--transport-config', route], localEnv(route));
  await reader.waitFor('session-ready'); await sendCommand(reader, bind, 'session-bound');
  assert.equal((await sendCommand(reader, '写维护通报。', 'session-result')).terminal, 'completed');
  const body = JSON.parse(bodies[0]!); const guidance = body.messages.find((m: { role: string; content: string }) => m.role === 'system' && m.content.includes('local-guidance'));
  assert.ok(JSON.parse(guidance.content).blocks.some((b: {text:string}) => b.text === retained)); assert.ok(!bodies[0]!.includes(rule));
  reader.command('/exit'); assert.equal((await reader.exit).code, 0);
  const later = start(['purge', '--sandbox', sandbox, '--record', String(second.recordId)]);
  const next = await later.waitFor('purge-preview');
  assert.equal((next.manifest as PurgeManifest).carriers.find(c => c.file.path === file)?.ruleCleanup?.ranges.length, 1);
  await sendCommand(later, String(next.phrase), 'purge-result');
  assert.equal((await sendCommand(later, 'cleanup', 'purge-result')).status, 'controlled-complete');
  assert.equal((await later.exit).code, 0); assert.ok(readFileSync(file, 'utf8').endsWith('另一条手写规则。\n'));
  assert.ok(!readFileSync(file, 'utf8').includes(other));
});

for (const fault of ['before', 'partial', 'complete']) test(`interrupted rule erasure resumes after ${fault} write without changing unrelated bytes`, { skip: process.platform !== 'win32' }, async t => {
  const { cli, start, sandbox, file, bind } = await setup(t);
  writeFileSync(file, other + '\r\n'); await sendCommand(cli, bind, 'session-bound');
  const mem = await sendCommand(cli, '记住偏好：' + rule, 'remember-result');
  const offer = await sendCommand(cli, '设为项目规则：' + rule, 'file-approval');
  assert.equal((await sendCommand(cli, String(offer.command), 'project-rule-result')).saved, true);
  cli.command('/exit'); assert.equal((await cli.exit).code, 0);
  const before = readFileSync(file);
  const worker = (fault: string) => {
    const child = spawnSync(process.execPath, ['apps/cli/test/support/project-rule-purge-worker.ts', sandbox, String(mem.recordId), fault], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr); return child.stdout;
  };
  worker(fault);
  assert.deepEqual(readFileSync(file).subarray(0, Buffer.byteLength(other + '\r\n')), before.subarray(0, Buffer.byteLength(other + '\r\n')));
  if (fault === 'partial') {
    const partial = readFileSync(file), changed = Buffer.from(partial); changed[0] = 120; writeFileSync(file, changed);
    assert.equal(JSON.parse(worker('acquire')).acquired, false, 'unrelated bytes cannot change after the checkpoint');
    assert.deepEqual(readFileSync(file), changed); writeFileSync(file, partial);
  }
  assert.equal(JSON.parse(worker('acquire')).acquired, true, 'interrupted rule bytes must not permanently block maintenance');
  const resume = start(['purge', '--sandbox', sandbox]); await resume.waitFor('purge-result');
  assert.equal((await sendCommand(resume, 'cleanup', 'purge-result')).status, 'controlled-complete');
  assert.equal((await resume.exit).code, 0);
  assert.equal(readFileSync(file, 'utf8'), other + '\r\n' + ' '.repeat(Buffer.byteLength(rule)) + '\r\n');
});

for (const redact of [false, true, 'late-gap'] as const) test(`a rejected independent file proposal predating the rule retains its presentation (redacted=${redact})`, { skip: process.platform !== 'win32' }, async t => {
  const { cli, start, sandbox, file, bind, root } = await setup(t);
  writeFileSync(file, '# Manual\n');
  const proposed = '# Manual\n' + rule + '\n';
  let ordinal = 0;
  const route = await modelRoute(t, root, body => {
    const tools = (JSON.parse(body).messages as { role: string; content: string }[]).filter(message => message.role === 'tool');
    if (tools.length && !tools.at(-1)!.content.includes('file-guidance-refresh-required')) return done;
    return { message: { role: 'assistant', content: null, tool_calls: [{ id: `propose-${++ordinal}`, type: 'function',
      function: { name: 'file_write', arguments: JSON.stringify({ path: 'AGENTS.md', content: proposed }) } }] }, finish_reason: 'tool_calls' };
  });
  const created = start(['session-create', '--sandbox', sandbox]); assert.equal((await created.exit).code, 0);
  const session = (created.observations.find(o => o.event === 'session-created')!.binding as { sessionId: string }).sessionId;
  const writer = start(['session', '--sandbox', sandbox, '--session', session, '--transport-config', route], localEnv(route));
  await writer.waitFor('session-ready'); await sendCommand(writer, bind, 'session-bound');
  const proposal = await sendCommand(writer, 'Propose the local instruction.', 'file-approval');
  assert.equal(proposal.content, proposed); assert.deepEqual(proposal.ruleMemoryIds, []);
  const queued = redact ? await sendCommand(writer, '/queue Check the yellow slip later.', 'session-input') : undefined;
  const declined = await sendCommand(writer, String(proposal.rejectCommand), 'session-result');
  assert.equal(readFileSync(file, 'utf8'), '# Manual\n'); writer.command('/exit'); await writer.exit;
  const eraseQueued = async () => {
    const cap = spawnSync(process.execPath, ['apps/cli/test/purge-policy-run-isolation.test.ts', 'capture-queued',
      sandbox, session, (queued!.source as { eventId: string }).eventId, ...(redact === 'late-gap' ? [String(declined.runId)] : [])], { encoding: 'utf8' });
    assert.equal(cap.status, 0, cap.stderr + cap.stdout);
    const first = start(['purge', '--sandbox', sandbox, '--record', JSON.parse(cap.stdout).recordId]);
    const plan = await first.waitFor('purge-preview');
    assert.ok(!(plan.manifest as PurgeManifest).carriers.some(c => c.entries.some(e => e.id === proposal.token)));
    await sendCommand(first, String(plan.phrase), 'purge-result');
    assert.equal((await sendCommand(first, 'cleanup', 'purge-result')).status, 'controlled-complete'); await first.exit;
  };
  if (redact === true) { cli.command('/exit'); await cli.exit; await eraseQueued(); }
  const publisher = redact === true ? start(['session', '--sandbox', sandbox]) : cli;
  if (redact === true) await publisher.waitFor('session-ready');
  await sendCommand(publisher, bind, 'session-bound');
  const mem = await sendCommand(publisher, '记住偏好：' + rule, 'remember-result');
  const offer = await sendCommand(publisher, '设为项目规则：' + rule, 'file-approval');
  assert.equal((await sendCommand(publisher, String(offer.command), 'project-rule-result')).saved, true);
  publisher.command('/exit'); await publisher.exit;
  if (redact === 'late-gap') await eraseQueued();
  const purge = start(['purge', '--sandbox', sandbox, '--record', String(mem.recordId)]);
  const preview = await purge.waitFor('purge-preview');
  assert.ok(!(preview.manifest as PurgeManifest).carriers.filter(c => c.role === 'source').some(c => c.entries.some(e => e.id === proposal.token)));
  await sendCommand(purge, String(preview.phrase), 'purge-result');
  assert.equal((await sendCommand(purge, 'cleanup', 'purge-result')).status, 'controlled-complete'); await purge.exit;
  assert.ok(!readFileSync(file, 'utf8').includes(rule));
  const reopened = start(['session', '--sandbox', sandbox, '--session', session]); await reopened.waitFor('session-ready');
  const status = await sendCommand(reopened, '/status', 'session-status');
  if (!redact) assert.ok((status.runs as { runId: string }[]).some(r => r.runId === declined.runId));
  const db = new DatabaseSync(resourcesOf(openSandbox(sandbox)).store.path, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT redacted FROM request_runs WHERE run_id=?').get(String(declined.runId))?.redacted, Number(Boolean(redact)));
    const witness = db.prepare('SELECT payload FROM source_appends WHERE source_owner=? AND source_event_id=?').get(session, String(proposal.token));
    const ack = JSON.parse(String(witness?.payload));
    assert.ok(readFileSync(join(sandbox, 'session-' + session + '.jsonl'), 'utf8').split('\n').some(line => sha256(line) === ack.hash));
  } finally { db.close(); }
  reopened.command('/exit'); await reopened.exit;
});

test('a second purge preserves a different project’s same-line snapshot after its producing ledger was redacted', { skip: process.platform !== 'win32' }, async t => {
  const { cli, start, sandbox, bind } = await setup(t);
  await sendCommand(cli, bind, 'session-bound');
  const mem = await sendCommand(cli, '记住偏好：' + rule, 'remember-result');
  const offer = await sendCommand(cli, '设为项目规则：' + rule, 'file-approval');
  assert.equal((await sendCommand(cli, String(offer.command), 'project-rule-result')).saved, true);
  cli.command('/exit'); assert.equal((await cli.exit).code, 0);
  const manualRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'euler-manual-')));
  t.after(() => rmSync(manualRoot, { recursive: true, force: true }));
  writeFileSync(join(manualRoot, 'AGENTS.md'), rule + '\n');
  const seeded = spawnSync(process.execPath, ['apps/cli/test/purge-policy-run-isolation.test.ts', 'seed', sandbox, 'guidance', manualRoot], { encoding: 'utf8' });
  assert.equal(seeded.status, 0, seeded.stdout + seeded.stderr);
  const { target, source, independent } = JSON.parse(seeded.stdout);
  const retained = independent.ledger.assemblies[1].sources[1];
  assert.equal(independent.assembly.snapshot.guidance[0].text, rule + '\n');
  const db = new DatabaseSync(resourcesOf(openSandbox(sandbox)).store.path, { readOnly: true });
  try {
    for (const recordId of [target.recordId, mem.recordId]) {
      const purge = start(['purge', '--sandbox', sandbox, '--record', String(recordId)]);
      const plan = await purge.waitFor('purge-preview');
      const entries = (plan.manifest as PurgeManifest).carriers.filter(c => c.role === 'source').flatMap(c => c.entries);
      assert.equal(entries.some(e => e.id === source.eventId), recordId === target.recordId);
      assert.ok(!entries.some(e => e.id === retained.eventId));
      await sendCommand(purge, String(plan.phrase), 'purge-result');
      assert.equal((await sendCommand(purge, 'cleanup', 'purge-result')).status, 'controlled-complete');
      assert.equal((await purge.exit).code, 0);
      assert.equal(db.prepare('SELECT redacted FROM request_runs WHERE run_id=?').get(independent.ledger.run.runId)?.redacted, 1);
      const witness = db.prepare('SELECT payload FROM source_appends WHERE source_owner=? AND source_event_id=?').get(retained.binding.sessionId, retained.eventId);
      assert.deepEqual(JSON.parse(String(witness?.payload)), retained);
      assert.ok(readFileSync(join(sandbox, 'session-' + retained.binding.sessionId + '.jsonl'), 'utf8').split('\n').some(line => sha256(line) === retained.hash));
    }
  } finally { db.close(); }
});

test('a post-snapshot publication is observed by a new reader after restore and selected on purge', { skip: process.platform !== 'win32' }, async t => {
  const { cli, start, sandbox, file, root, bind } = await setup(t);
  await sendCommand(cli, bind, 'session-bound');
  const mem = await sendCommand(cli, '记住偏好：' + rule, 'remember-result');
  cli.command('/exit'); assert.equal((await cli.exit).code, 0);
  const saved = start(['backup', '--sandbox', sandbox]); assert.equal((await saved.exit).code, 0);
  const snapshot = saved.observations.find(o => o.event === 'backup-result')!.snapshot as { id: string };
  const publisher = start(['session', '--sandbox', sandbox]); await publisher.waitFor('session-ready');
  const offer = await sendCommand(publisher, '设为项目规则：' + rule, 'file-approval');
  assert.equal((await sendCommand(publisher, String(offer.command), 'project-rule-result')).saved, true);
  publisher.command('/exit'); assert.equal((await publisher.exit).code, 0);
  const recovered = start(['restore-snapshot', '--sandbox', sandbox, '--snapshot', snapshot.id]);
  assert.equal((await recovered.exit).code, 0, JSON.stringify(recovered.observations));
  const created = start(['session-create', '--sandbox', sandbox]); assert.equal((await created.exit).code, 0);
  const session = (created.observations.find(o => o.event === 'session-created')!.binding as { sessionId: string }).sessionId;
  renameSync(file, join(root, 'agents.md'));
  const route = await modelRoute(t, root, () => done);
  const reader = start(['session', '--sandbox', sandbox, '--session', session, '--transport-config', route], localEnv(route));
  await reader.waitFor('session-ready'); await sendCommand(reader, bind, 'session-bound');
  assert.equal((await sendCommand(reader, 'Read the restored local instructions.', 'session-result')).terminal, 'completed');
  const archive = readFileSync(join(sandbox, 'session-' + session + '.jsonl'), 'utf8');
  assert.ok(archive.trimEnd().split('\n').some(line => {
    const body = JSON.parse(line).text;
    return body?.startsWith('{"schema":"instruction-snapshot@1",') && JSON.parse(body).observedPublications?.length === 1;
  }));
  renameSync(join(root, 'agents.md'), file);
  const append = await sendCommand(reader, '设为项目规则：' + other, 'file-approval');
  assert.equal((await sendCommand(reader, String(append.command), 'project-rule-result')).saved, true);
  reader.command('/exit'); assert.equal((await reader.exit).code, 0);
  const db = new DatabaseSync(resourcesOf(openSandbox(sandbox)).store.path, { readOnly: true });
  let sourceId: string;
  try {
    const path = String(db.prepare('SELECT source_path FROM sessions WHERE session_id=?').get(session)!.source_path);
    const frozen = readFileSync(path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
      .find(row => row.text?.startsWith('{"schema":"instruction-snapshot@1",') && JSON.parse(row.text).observedPublications?.length === 1);
    assert.ok(frozen); sourceId = frozen.eventId;
  } finally { db.close(); }
  const purge = start(['purge', '--sandbox', sandbox, '--record', String(mem.recordId)]);
  const preview = await purge.waitFor('purge-preview');
  assert.ok((preview.manifest as PurgeManifest).carriers.some(c => c.role === 'source' && c.entries.some(e => e.id === sourceId)));
  await sendCommand(purge, String(preview.phrase), 'purge-result');
  assert.equal((await sendCommand(purge, 'cleanup', 'purge-result')).status, 'controlled-complete');
  assert.equal((await purge.exit).code, 0); assert.ok(!readFileSync(file, 'utf8').includes(rule));
});

test('restoring a managed AGENTS file does not republish a displaced registration on unrelated purge', { skip: process.platform !== 'win32' }, async t => {
  const { cli, start, sandbox, file, bind } = await setup(t);
  writeFileSync(file, rule + '\n');
  await sendCommand(cli, bind, 'session-bound');
  const keep = await sendCommand(cli, '设为项目规则：' + other, 'file-approval');
  await sendCommand(cli, String(keep.command), 'project-rule-result');
  const original = readFileSync(file);
  const target = await sendCommand(cli, '记住偏好：' + rule, 'remember-result');
  const unrelated = await sendCommand(cli, '记住偏好：检查回执编号。', 'remember-result');
  cli.command('/exit'); await cli.exit;
  const saved = start(['backup', '--sandbox', sandbox]); assert.equal((await saved.exit).code, 0);
  const snapshot = saved.observations.find(o => o.event === 'backup-result')!.snapshot as { id: string };
  writeFileSync(file, other + '\n');
  const writer = start(['session', '--sandbox', sandbox]); await writer.waitFor('session-ready');
  const offer = await sendCommand(writer, '设为项目规则：' + rule, 'file-approval');
  assert.equal((await sendCommand(writer, String(offer.command), 'project-rule-result')).saved, true);
  writer.command('/exit'); await writer.exit;
  const restored = start(['restore-snapshot', '--sandbox', sandbox, '--snapshot', snapshot.id]);
  assert.equal((await restored.exit).code, 0, JSON.stringify(restored.observations)); assert.deepEqual(readFileSync(file), original);
  for (const record of [unrelated, target]) {
    const purge = start(['purge', '--sandbox', sandbox, '--record', String(record.recordId)]);
    const plan = await purge.waitFor('purge-preview');
    assert.ok(!(plan.manifest as PurgeManifest).carriers.some(c => c.file.path === file));
    await sendCommand(purge, String(plan.phrase), 'purge-result');
    assert.equal((await sendCommand(purge, 'cleanup', 'purge-result')).status, 'controlled-complete'); await purge.exit;
    assert.deepEqual(readFileSync(file), original);
    const db = new DatabaseSync(resourcesOf(openSandbox(sandbox)).store.path, { readOnly: true });
    try { assert.equal(db.prepare('SELECT count(*) AS n FROM project_rule_publications').get()!.n, 1); }
    finally { db.close(); }
  }
});

for (const restore of [false, true]) test(`a snapshot of a handwritten rule predating publication keeps its archive and ledger (restore=${restore})`, { skip: process.platform !== 'win32' }, async t => {
  const { cli, start, sandbox, file, root, bind } = await setup(t);
  writeFileSync(file, 'Original manual rule:\n' + rule + '\n');
  const route = await modelRoute(t, root, () => done);
  const created = start(['session-create', '--sandbox', sandbox]); assert.equal((await created.exit).code, 0);
  const session = (created.observations.find(o => o.event === 'session-created')!.binding as { sessionId: string }).sessionId;
  const reader = start(['session', '--sandbox', sandbox, '--session', session, '--transport-config', route], localEnv(route));
  await reader.waitFor('session-ready'); await sendCommand(reader, bind, 'session-bound');
  const result = await sendCommand(reader, 'Read the existing local instructions.', 'session-result');
  assert.equal(result.terminal, 'completed');
  reader.command('/exit'); assert.equal((await reader.exit).code, 0);
  // Change the same physical file in place; identical path and inode cannot date the earlier snapshot.
  writeFileSync(file, 'Revised instructions:\n');
  await sendCommand(cli, bind, 'session-bound');
  const mem = await sendCommand(cli, '记住偏好：' + rule, 'remember-result');
  let publisher = cli, snapshotId: string | undefined;
  if (restore) {
    cli.command('/exit'); await cli.exit;
    const backup = start(['backup', '--sandbox', sandbox]); assert.equal((await backup.exit).code, 0);
    snapshotId = (backup.observations.find(o => o.event === 'backup-result')!.snapshot as { id: string }).id;
    publisher = start(['session', '--sandbox', sandbox]); await publisher.waitFor('session-ready');
  }
  const offer = await sendCommand(publisher, '设为项目规则：' + rule, 'file-approval');
  assert.equal((await sendCommand(publisher, String(offer.command), 'project-rule-result')).saved, true);
  publisher.command('/exit'); assert.equal((await publisher.exit).code, 0);
  if (snapshotId) {
    const interrupted = spawnSync(process.execPath, ['apps/cli/test/support/backup-worker.ts', sandbox, 'restore-crash', 'database'], { encoding: 'utf8' });
    assert.match(interrupted.stdout, /"point":"database"/u);
    const restored = start(['restore-snapshot', '--sandbox', sandbox, '--snapshot', snapshotId]);
    assert.equal((await restored.exit).code, 0, JSON.stringify(restored.observations));
  }
  const purge = start(['purge', '--sandbox', sandbox, '--record', String(mem.recordId)]);
  const preview = await purge.waitFor('purge-preview');
  await sendCommand(purge, String(preview.phrase), 'purge-result');
  assert.equal((await sendCommand(purge, 'cleanup', 'purge-result')).status, 'controlled-complete');
  assert.equal((await purge.exit).code, 0);
  const db = new DatabaseSync(resourcesOf(openSandbox(sandbox)).store.path, { readOnly: true });
  try { assert.equal(db.prepare('SELECT redacted FROM request_runs WHERE run_id=?').get(String(result.runId))?.redacted, 0); }
  finally { db.close(); }
  assert.ok(readdirSync(sandbox).filter(name => name.endsWith('.jsonl')).some(name => readFileSync(join(sandbox, name), 'utf8').includes('Original manual rule:')));
  assert.ok(!readFileSync(file, 'utf8').includes(rule));
});

test('an ordinary model-proposed addition retains the unrelated pre-existing AGENTS bytes through purge', { skip: process.platform !== 'win32' }, async t => {
  const { cli, start, sandbox, file, root, bind } = await setup(t);
  const derived = '青砚已签收，通报请使用这条新落款。';
  const original = '\uFEFF# Local\r\n\r\n' + other, content = original + '\r\n' + derived + '\r\n';
  writeFileSync(file, original); await sendCommand(cli, bind, 'session-bound');
  const mem = await sendCommand(cli, '记住偏好：' + rule, 'remember-result'); assert.equal(mem.status, 'activated');
  cli.command('/exit'); await cli.exit;
  let requests = 0, readOnly = false, observed = '';
  const route = await modelRoute(t, root, body => {
    if (readOnly) { observed = body; return done; }
    requests++; const tools = (JSON.parse(body).messages as { role: string; content: string }[]).filter(m => m.role === 'tool');
    const last = tools.at(-1)?.content;
    if (last && !last.includes(String(mem.recordId)) && !last.includes('file-guidance-refresh-required')) return done;
    const fn = !last ? { name: 'memory_search', arguments: JSON.stringify({ query: '青砚' }) }
      : { name: 'file_write', arguments: JSON.stringify({ path: 'AGENTS.md', content }) };
    return { message: { role: 'assistant', content: null, tool_calls: [{ id: 'rule-' + requests, type: 'function', function: fn }] }, finish_reason: 'tool_calls' };
  });
  const writer = start(['session', '--sandbox', sandbox, '--transport-config', route], localEnv(route)); await writer.waitFor('session-ready');
  const preview = await sendCommand(writer, '以后按以前的青砚落款写通报。', 'file-approval'); assert.equal(preview.content, content);
  assert.deepEqual(preview.ruleMemoryIds, [mem.recordId]);
  const written = await sendCommand(writer, String(preview.command), 'session-result'); assert.equal(written.terminal, 'completed');
  assert.equal(readFileSync(file, 'utf8'), content); writer.command('/exit'); await writer.exit;
  const next = start(['session-create', '--sandbox', sandbox]); await next.exit;
  const session = (next.observations.find(o => o.event === 'session-created')!.binding as { sessionId: string }).sessionId;
  readOnly = true;
  const reader = start(['session', '--sandbox', sandbox, '--session', session, '--transport-config', route], localEnv(route));
  await reader.waitFor('session-ready'); await sendCommand(reader, bind, 'session-bound');
  await sendCommand(reader, '写通报。', 'session-result'); assert.ok(observed.includes(derived));
  reader.command('/exit'); await reader.exit;
  const purge = start(['purge', '--sandbox', sandbox, '--record', String(mem.recordId)]), plan = await purge.waitFor('purge-preview');
  assert.equal((plan.manifest as PurgeManifest).carriers.find(c => c.file.path === file)?.ruleCleanup?.ranges.length, 1);
  await sendCommand(purge, String(plan.phrase), 'purge-result'); assert.equal((await sendCommand(purge, 'cleanup', 'purge-result')).status, 'controlled-complete');
  await purge.exit; assert.equal(readFileSync(file, 'utf8'), original + '\r\n' + ' '.repeat(Buffer.byteLength(derived)) + '\r\n');
  for (const name of readdirSync(sandbox)) assert.ok(!readFileSync(join(sandbox, name)).includes(Buffer.from(derived)), name);
});
