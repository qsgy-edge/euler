import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { AgentRun, DEFAULT_BUDGET, requireProject } from '@euler/core';
import { bindingOf, createSandboxSession, openSandbox } from '../../src/sandbox.ts';
import { openProbe } from '../../src/probe.ts';

const [root, sourceJson, mode] = process.argv.slice(2);
const sandbox = openSandbox(root!);
const binding = { ...bindingOf(sandbox), sessionId: randomUUID(), branchId: randomUUID() };
createSandboxSession(sandbox, binding);
const probe = openProbe(sandbox, undefined, undefined, binding, undefined, true);
try {
  const related = probe.archive.append(randomUUID(), JSON.stringify({ source: JSON.parse(sourceJson!) }), 'tool');
  const unrelated = probe.archive.append(randomUUID(), 'T22a independent later-session note.');
  const source = probe.store.sessionSource(binding);
  if (mode === 'uncertain') {
    // A valid legacy envelope without a durable per-entry source append witness.
    appendFileSync(source.path, JSON.stringify({ schema: 'cli-input@1', eventId: randomUUID(), role: 'user', text: 'Earlier local entry.' }) + '\n');
  }
  let restricted, grantId;
  if (mode === 'restricted') {
    const goal = 'Inspect the authorized synthetic archive.', input = probe.archive.append(randomUUID(), goal);
    const intent = probe.store.transitionIntent(probe.activity, null, input, { status: 'active', step: 'analysis' }, goal);
    const projectIds = [requireProject(binding)];
    const consent = probe.archive.append(randomUUID(), JSON.stringify({ schema: 'memory-discovery-approval@1',
      intentId: intent.intentId, goalEventId: input.eventId, projectIds, targets: {}, maxResults: 8, maxBytes: 131072 }));
    ({ grantId } = probe.store.authorizeMemoryDiscovery(probe.activity, consent, projectIds, 8));
    const run = new AgentRun(probe.store, probe.activity, { binding, source: probe.archive, discoveryGrantId: grantId },
      { provider: 'fixture', model: 'recovery', route: 'fixture', authNamespace: 'synthetic' }, { ...DEFAULT_BUDGET, contextLimit: 24000, maxTotalTokens: 96000 });
    run.receive(randomUUID(), 'Inspect the archive.');
    const request = run.nextModel()!, sent = run.startModel(request, request.payload);
    run.maySend(sent.attemptId, request.payload);
    run.finishModel(sent.attemptId, { text: 'Synthetic restricted output.', calls: [], stop: 'end' });
    restricted = run.status().responses[0]!.source;
  }
  let bound;
  if (mode === 'bind') {
    const projectId = randomUUID(), cmd = '/bind ' + JSON.stringify({ projectId, root: null });
    probe.store.confirmSessionProject(probe.activity, probe.archive.append(randomUUID(), cmd), projectId, null);
    const writer = openProbe(sandbox, undefined, undefined, binding, undefined, true);
    try { bound = writer.archive.append(randomUUID(), 'Local note after binding.'); } finally { writer.close(); }
  }
  console.log(JSON.stringify({ binding, related, unrelated, source, restricted, grantId, bound }));
} finally { probe.close(); }
