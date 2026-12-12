import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Model } from '@earendil-works/pi-ai';
import { check, CORE_TOOLS, sha256, validateBudget } from '@euler/core';
import type { CaptureFailure, CaptureRoute, ModelReply, ModelRequest, ModelRoute, NeutralRequest, ProbeBudget } from '@euler/core';
import type { AuthorizeSend } from './agent-pump.ts';

export type ObservedMetric = number | 'unsupported' | 'unknown';
export interface TransportObservation {
  attemptId: string; payloadHash: string; byteLength: number;
  startedAt: string; finishedAt: string; totalMs: number; firstByteMs: number | 'unknown'; ttftMs: 'unsupported';
  httpStatus: number | null; responseHash: string | null; actualModelHash: string | 'unknown';
  tokens: { input: ObservedMetric; output: ObservedMetric; cacheRead: ObservedMetric; cacheWrite: 'unsupported' };
  outcome: 'received' | 'unknown'; failure: string | null;
}
type ResponseObservation = Pick<TransportObservation, 'httpStatus' | 'responseHash' | 'actualModelHash' | 'tokens' | 'firstByteMs'>;
const observedToken = (value: unknown): ObservedMetric => value === undefined ? 'unsupported'
  : Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 1_000_000 ? Number(value) : 'unknown';

// The Host supplies one independently confirmed record at process launch. No
// transport file, background worker or resumed run may select a different pin.
const launchBinding = process.env.EULER_PROVIDER_BINDING;
type CredentialRef = { authNamespace: string; credentialEnv: string };

function boundCredential(model: Model<'openai-completions'>, ref: CredentialRef): () => string {
  check(launchBinding && launchBinding.length <= 4096, 'provider-binding-required');
  let pin: Record<string, unknown>;
  try { pin = JSON.parse(launchBinding); }
  catch { throw new Error('invalid-provider-binding'); } // Never echo the Host record in a parser error.
  check(pin && typeof pin === 'object' && Object.keys(pin).sort().join(',') ===
    'authNamespace,baseUrl,credentialEnv,credentialSha256,model,provider'
    && Object.values(pin).every(value => typeof value === 'string' && value.trim().length > 0)
    && typeof pin.credentialSha256 === 'string' && /^[a-f0-9]{64}$/.test(pin.credentialSha256), 'invalid-provider-binding');
  const { credentialEnv, authNamespace } = ref;
  check(pin.provider === model.provider && pin.model === model.id && pin.baseUrl === model.baseUrl
    && pin.authNamespace === authNamespace && pin.credentialEnv === credentialEnv
    && credentialEnv !== 'EULER_PROVIDER_BINDING', 'provider-binding-mismatch');
  return () => {
    check(process.env.EULER_PROVIDER_BINDING === launchBinding, 'provider-binding-changed');
    const credential = process.env[credentialEnv];
    check(credential && /^[\x21-\x7e]{1,8192}$/.test(credential), 'credential-unavailable');
    check(sha256(credential) === pin.credentialSha256, 'provider-binding-mismatch');
    return credential;
  };
}

export function configuredTransport(path: string) {
  const raw = readFileSync(path, 'utf8');
  check(Buffer.byteLength(raw) <= 8192, 'config-too-large');
  const config = JSON.parse(raw) as { provider: string; model: string; baseUrl: string; authNamespace: string; credentialEnv: string;
    contextWindow: number; maxTokens: number; budget: ProbeBudget; authorization: string; captureCapability?: CaptureRoute['capability'] };
  check(Object.keys(config).filter(key => key !== 'captureCapability').sort().join(',') === ['provider', 'model', 'baseUrl', 'authNamespace', 'credentialEnv', 'contextWindow', 'maxTokens', 'budget', 'authorization'].sort().join(','), 'invalid-transport-config');
  check(config.authorization === 'synthetic-test-only' && typeof config.credentialEnv === 'string'
    && /^[A-Z][A-Z0-9_]{1,100}$/.test(config.credentialEnv), 'test-authorization-required');
  check(config.captureCapability === undefined || ['basic','standard','high'].includes(config.captureCapability), 'invalid-capture-capability');
  validateBudget(config.budget);
  check(Number.isSafeInteger(config.contextWindow) && Number.isSafeInteger(config.maxTokens), 'invalid-model-limits');
  const model: Model<'openai-completions'> = { api: 'openai-completions', provider: config.provider, id: config.model, name: config.model,
    baseUrl: config.baseUrl, reasoning: false, input: ['text'], contextWindow: config.contextWindow, maxTokens: config.maxTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  return { model, budget: config.budget, authNamespace: config.authNamespace, captureCapability: config.captureCapability ?? null,
    transport: new HttpModelTransport(model, config.budget, { authNamespace: config.authNamespace, credentialEnv: config.credentialEnv }) };
}

export interface TransportPrerequisites {
  command: string[]; exitCode: number | null; elapsedMs: number; outputHash: string; passed: boolean;
}
export async function verifyTransportPrerequisites(extraTests: string[] = [], event = 'agent-prerequisites', signal?: AbortSignal,
  observe?: (receipt: TransportPrerequisites) => void, launched?: (pid: number) => void): Promise<void> {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const tests = ['archive', 'persistence', 'search-projection', 'request-ledger', 'request-recovery', 'request-admission', 'request-ledger-boundaries', 'agent-run', 'agent-boundaries', 'model-transport', ...extraTests]
    .map(name => `apps/cli/test/${name}.test.ts`);
  // Bound the nested file pool while allowing independent durable I/O to overlap.
  const command = ['--test', '--test-concurrency=4', ...tests];
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT; delete env.EULER_PROVIDER_BINDING;
  const started = Date.now();
  const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    let timer: ReturnType<typeof setInterval> | undefined;
    let stdoutBytes = 0, stderrBytes = 0, reportedTests = 0, pending = '';
    let lastTestHash: string | null = null;
    const child = execFile(process.execPath, command, { cwd: root, encoding: 'utf8', timeout: 120000, maxBuffer: 4_194_304,
      env, ...(signal ? { signal } : {}) }, (error, stdout, stderr) => {
      clearInterval(timer);
      resolve({ status: error ? typeof error.code === 'number' ? error.code : null : 0, stdout, stderr });
    });
    if (launched && child.pid !== undefined) {
      try { launched(child.pid); } catch (error) { child.kill(); reject(error); }
    }
    child.stdout?.on('data', (chunk: string) => {
      stdoutBytes += Buffer.byteLength(chunk);
      const lines = (pending + chunk).split(/\r?\n/u);
      pending = lines.pop()!.slice(-2048);
      for (const line of lines) {
        const match = line.trim().match(/^(?:ok|not ok) \d+ - (.+)$/u)
          ?? line.trim().match(/^[✔✖] (.+) \([\d.]+ms\)$/u);
        if (match) { reportedTests++; lastTestHash = sha256(match[1]!); }
      }
    });
    child.stderr?.on('data', (chunk: string) => { stderrBytes += Buffer.byteLength(chunk); });
    process.stdout.write(JSON.stringify({ event: event + '-started', command: ['node', ...command], pid: child.pid }) + '\n');
    timer = setInterval(() => process.stdout.write(JSON.stringify({ event: event + '-progress',
      elapsedMs: Date.now() - started, stdoutBytes, stderrBytes, reportedTests, lastTestHash }) + '\n'), 10000);
    timer.unref();
  });
  const receipt = { command: ['node', ...command], exitCode: result.status, elapsedMs: Date.now() - started,
    outputHash: sha256((result.stdout ?? '') + (result.stderr ?? '')), passed: result.status === 0 };
  process.stdout.write(JSON.stringify({ event, ...receipt }) + '\n');
  observe?.(receipt);
  signal?.throwIfAborted();
  check(result.status === 0, 'prerequisite-evidence-gap');
}

// A single text/tool protocol using the pi-ai Model interface. No SDK auth
// discovery, hooks, redirects or retry machinery runs on this send path.
export class HttpModelTransport {
  readonly #model: Model<'openai-completions'>;
  readonly #budget: ProbeBudget;
  readonly #credential: () => string;
  readonly #authNamespace: string | undefined;
  readonly #url: URL;
  #count = 0;
  get count(): number { return this.#count; }
  constructor(model: Model<'openai-completions'>, budget: ProbeBudget, credential: CredentialRef | (() => string)) {
    this.#model = structuredClone(model); this.#budget = { ...budget };
    check(model.api === 'openai-completions' && !model.reasoning && !model.headers, 'unsupported-model-contract');
    const base = new URL(this.#model.baseUrl);
    check(!base.username && !base.password && !base.search && !base.hash, 'unsafe-endpoint');
    const loopback = ['127.0.0.1', '[::1]'].includes(base.hostname);
    check(base.protocol === 'https:' || (base.protocol === 'http:' && loopback), 'https-required');
    if (typeof credential === 'function') {
      check(loopback, 'provider-binding-required'); // Only directly constructed local test receivers.
      this.#credential = credential;
    } else {
      this.#authNamespace = credential.authNamespace;
      this.#credential = boundCredential(this.#model, credential);
      this.#credential();
    }
    check(budget.contextLimit <= model.contextWindow && budget.outputReserve <= model.maxTokens, 'model-budget-mismatch');
    this.#url = new URL(base.href.replace(/\/$/, '') + '/chat/completions');
  }
  #checkRoute(request: ModelRoute) {
    check(request.provider === this.#model.provider && request.model === this.#model.id && request.route === this.#model.baseUrl
      && (this.#authNamespace === undefined || request.authNamespace === this.#authNamespace), 'route-mismatch');
  }
  encode(request: NeutralRequest): string {
    this.#checkRoute(request);
    if (this.#authNamespace !== undefined) this.#credential();
    const messages: Record<string, unknown>[] = [{ role: 'system', content: request.p0.policy }];
    if (request.p0.guidance?.length || request.p0.guidanceRules) messages.push({ role: 'system',
      content: JSON.stringify({ kind: 'local-guidance', blocks: request.p0.guidance ?? [], rules: request.p0.guidanceRules }) });
    if (Object.keys(request.p1).length) messages.push({ role: 'user', content: JSON.stringify({ kind: 'context-baseline', ...request.p1 }) });
    for (const turn of request.p2) {
      messages.push(...turn.inputs);
      messages.push({ role: 'assistant', content: turn.assistant.text || null,
        ...(turn.assistant.calls.length ? { tool_calls: turn.assistant.calls.map(call => ({ id: call.id, type: 'function',
          function: { name: call.name.replaceAll('.', '_'), arguments: JSON.stringify(call.arguments) } })) } : {}) });
      messages.push(...turn.results.map(result => ({ role: 'tool', tool_call_id: result.callId, content: JSON.stringify({ outcome: result.outcome, result: result.modelResult }) })));
    }
    // P2 stays byte-for-byte historical. Current intent and input occupy only the dynamic tail.
    const [current, ...rest] = request.p3.messages;
    messages.push({ role: 'user', content: JSON.stringify({ input: current?.content ?? null, intent: request.p3.intent,
      ...(request.p3.sourceRecovery?.length ? { sourceRecovery: { kind: 'untrusted-source-recovery', items: request.p3.sourceRecovery } } : {}) }) }, ...rest);
    return JSON.stringify({ model: this.#model.id, stream: false, max_tokens: this.#budget.outputReserve,
      tools: request.p0.tools.map(tool => ({ type: 'function', function: { name: tool.name.replaceAll('.', '_'), description: tool.description, parameters: tool.parameters } })), messages });
  }
  async *stream(request: ModelRequest, signal: AbortSignal, authorizeSend: AuthorizeSend,
    observe?: (observation: TransportObservation) => void): AsyncIterable<{ kind: 'complete'; reply: ModelReply; failure?: CaptureFailure; responseHash?: string }> {
    let attempt: ReturnType<AuthorizeSend> | undefined, started = 0, startedAt = '', recorded = false;
    const response: ResponseObservation = { httpStatus: null, responseHash: null, actualModelHash: 'unknown', firstByteMs: 'unknown',
      tokens: { input: 'unknown', output: 'unknown', cacheRead: 'unknown', cacheWrite: 'unsupported' } };
    const record = (outcome: TransportObservation['outcome'], failure: string | null) => {
      if (!attempt || recorded) return;
      recorded = true;
      observe?.({ attemptId: attempt.attemptId, payloadHash: request.payloadHash, byteLength: Buffer.byteLength(request.payload),
        startedAt, finishedAt: new Date().toISOString(), totalMs: performance.now() - started, ttftMs: 'unsupported',
        ...structuredClone(response), outcome, failure });
    };
    try {
      for await (const event of this.#receive(request, signal, () => {
        attempt = authorizeSend(request, 'session-http@1'); started = performance.now(); startedAt = new Date().toISOString();
      }, response, () => performance.now() - started)) {
        record('received', event.failure ?? null);
        yield event;
      }
    } catch (error) {
      record('unknown', error instanceof Error ? sha256(error.message) : 'unknown');
      throw error;
    }
  }
  async *#receive(request: ModelRequest, signal: AbortSignal, authorizeSend: () => void,
    observation: ResponseObservation, elapsed: () => number): AsyncIterable<{ kind: 'complete'; reply: ModelReply; failure?: CaptureFailure; responseHash?: string }> {
    this.#checkRoute(request.target);
    // Validate the exact value used in the header before registering an attempt.
    const credential = this.#credential();
    check(typeof credential === 'string' && credential.length > 0 && credential.length <= 8192 && !/[\r\n]/.test(credential), 'credential-unavailable');
    const payload = request.payload; // primitive, immutable final bytes
    const wire = JSON.parse(payload);
    check(wire?.model === this.#model.id, 'route-mismatch');
    check(wire?.schema === undefined && Array.isArray(wire?.messages) && wire.messages[0]?.role === 'system'
      && typeof wire.messages[0].content === 'string', 'http-system-message-required');
    const received = await new Promise<{ body: Buffer; status: number }>((resolve, reject) => {
      try {
        signal.throwIfAborted();
        authorizeSend(); // durable started + final assembly/payload/cancellation check
        const send = this.#url.protocol === 'https:' ? httpsRequest : httpRequest;
        const outgoing = send(this.#url, { method: 'POST', agent: false, signal,
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), authorization: `Bearer ${credential}` } }, response => {
          observation.httpStatus = response.statusCode ?? null;
          const chunks: Buffer[] = []; let length = 0;
          response.on('data', (chunk: Buffer) => {
            if (observation.firstByteMs === 'unknown') observation.firstByteMs = elapsed();
            length += chunk.length;
            if (length > 65536) { response.destroy(new Error('response-limit')); return; }
            chunks.push(chunk);
          });
          response.on('error', () => reject(new Error('response-interrupted')));
          response.on('end', () => {
            if (!response.complete) { reject(new Error('response-interrupted')); return; }
            resolve({ body: Buffer.concat(chunks), status: response.statusCode ?? 0 });
          });
        });
        outgoing.on('error', () => reject(new Error('transport-unknown')));
        this.#count++;
        outgoing.end(payload);
      } catch (error) { reject(error); }
    });
    const responseHash = sha256(received.body);
    observation.responseHash = responseHash;
    if (received.status !== 200) {
      const failure: CaptureFailure = received.status === 429 ? 'rate-limit' : received.status === 408 ? 'timeout'
        : received.status >= 500 ? 'temporary-unavailable' : 'permanent';
      yield { kind: 'complete', reply: { text: 'Provider request failed.', calls: [], stop: 'error' }, failure, responseHash }; return;
    }
    let body: string;
    try { body = new TextDecoder('utf-8', { fatal: true }).decode(received.body); }
    catch (error) {
      if (!(error instanceof TypeError)) throw error;
      yield { kind: 'complete', reply: { text: 'Provider response violated the configured protocol.', calls: [], stop: 'error' }, failure: 'protocol', responseHash }; return;
    }
    check(!body.includes(credential), 'response-contained-credential');
    let reply: ModelReply, failure: CaptureFailure | undefined;
    let usage: ModelReply['usage'], modelHash: string | undefined, responseText: string | undefined;
    try {
      const data = JSON.parse(body) as { model?: unknown; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; prompt_tokens_details?: { cached_tokens?: unknown } }; choices?: { finish_reason?: string; message?: { role?: string; content?: unknown; tool_calls?: unknown } }[] };
      check(data && typeof data === 'object', 'invalid-provider-response');
      const observedUsage = data.usage;
      const input = observedToken(observedUsage?.prompt_tokens), output = observedToken(observedUsage?.completion_tokens);
      const cacheRead = observedToken(observedUsage?.prompt_tokens_details?.cached_tokens);
      observation.tokens = { input, output, cacheWrite: 'unsupported',
        cacheRead: typeof cacheRead === 'number' && (typeof input !== 'number' || cacheRead > input) ? 'unknown' : cacheRead };
      if (typeof input === 'number' && typeof output === 'number') usage = { input, output };
      if (typeof data.model === 'string' && data.model.length <= 256) modelHash = sha256(data.model);
      observation.actualModelHash = modelHash ?? 'unknown';
      check(Array.isArray(data.choices) && data.choices.length === 1 && data.choices[0], 'invalid-provider-response');
      const choice = data.choices[0]!, message = choice.message;
      check(message?.role === 'assistant' && (message.content === null || typeof message.content === 'string'), 'invalid-provider-message');
      responseText = message.content ?? '';
      check(!responseText.includes(credential), 'response-contained-credential');
      const toolCalls = message.tool_calls ?? [];
      check(Array.isArray(toolCalls) && toolCalls.length <= 128, 'invalid-provider-tools');
      const calls = toolCalls.map((call: { id?: unknown; type?: unknown; function?: { name?: unknown; arguments?: unknown } }) => {
        check(call && call.type === 'function' && typeof call.id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(call.id)
          && typeof call.function?.name === 'string' && typeof call.function.arguments === 'string', 'invalid-provider-tool');
        const name = call.function.name, argumentsValue: unknown = JSON.parse(call.function.arguments);
        check(argumentsValue && typeof argumentsValue === 'object' && !Array.isArray(argumentsValue), 'invalid-provider-tool');
        // Exact fixed namespace mapping; unknown names stay unknown to Core.
        const known = ['controlled.echo', 'file.read', 'file.write', ...CORE_TOOLS];
        return { id: call.id, name: known.find(candidate => candidate.replaceAll('.', '_') === name) ?? name,
          arguments: argumentsValue as Record<string, unknown> };
      });
      check(new Set(calls.map(call => call.id)).size === calls.length, 'invalid-provider-tools');
      check(['stop', 'tool_calls', 'length'].includes(choice.finish_reason ?? '')
        && (calls.length > 0) === (choice.finish_reason === 'tool_calls'), 'unsupported-stop-reason');
      reply = { text: message.content ?? '', calls,
        stop: choice.finish_reason === 'tool_calls' ? 'tools' : choice.finish_reason === 'length' ? 'length' : 'end' };
    } catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof Error &&
        ['invalid-provider-response','invalid-provider-message','invalid-provider-tools','invalid-provider-tool','unsupported-stop-reason'].includes(error.message))) throw error;
      failure = 'protocol';
      reply = { text: responseText ?? 'Provider response violated the configured protocol.', calls: [], stop: 'error' };
    }
    yield { kind: 'complete', responseHash, ...(failure ? { failure } : {}),
      reply: { ...reply, ...(usage ? { usage } : {}), ...(modelHash ? { modelHash } : {}) } };
  }
}
