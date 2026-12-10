import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { availableParallelism, constants } from 'node:os';
import { performance } from 'node:perf_hooks';

const testDirectory = 'apps/cli/test';
const SERIAL_TESTS = new Set([
  // These cases run real nested transport preflights.
  'capture-cooperative.test.ts',
  'context-http.test.ts',
  'historian-http.test.ts',
  'interactive-session.test.ts',
  // These cases write evidence under the repo or use the OS app-data root.
  'archive-crash.test.ts',
  'capture-source-recovery.test.ts',
  'request-crash.test.ts',
  'file-cli.test.ts',
  'file-crash.test.ts',
  'persistence.test.ts',
]);
// Windows aggressively recycles exited PIDs under multi-worker child churn,
// which can collide with process.kill(pid, 0) liveness checks in maintenance and reconciliation.
const WINDOWS_PID_SENSITIVE_TESTS = new Set([
  'backup-inventory.test.ts',
  'backup-migration.test.ts',
  'backup-project-output.test.ts',
  'historian-boundaries.test.ts',
  'maintenance.test.ts',
  'memory-source-lifecycle.test.ts',
  'process-ownership.test.ts',
  'project-rule.test.ts',
  'purge-closure.test.ts',
  'purge-complete.test.ts',
  'purge-copies.test.ts',
  'purge-faults.test.ts',
  'purge-owner-policy.test.ts',
  'purge-policy-run-isolation.test.ts',
  'purge-project.test.ts',
  'purge-run-isolation.test.ts',
  'purge-source-boundary.test.ts',
  'purge-source-late.test.ts',
  'purge-source-recovery.test.ts',
  'purge-source.test.ts',
  'purge.test.ts',
  'request-recovery.test.ts',
  'retrieval-delivery.test.ts',
  'scope-resolution.test.ts',
]);

function concurrency(): number {
  const value = process.env.EULER_TEST_CONCURRENCY;
  if (value === undefined) return Math.max(1, Math.min(4, availableParallelism()));
  const count = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(count) || count < 1) {
    throw new Error('EULER_TEST_CONCURRENCY must be a positive integer');
  }
  return count;
}

let child: ChildProcess | undefined;
let interrupted: NodeJS.Signals | null = null;

function onSignal(signal: NodeJS.Signals): void {
  interrupted ??= signal;
  child?.kill(signal);
}

function run(args: string[]): Promise<{ code: number; signal: NodeJS.Signals | null }> {
  return new Promise(resolve => {
    const runner = spawn(process.execPath, ['--test', ...args], { stdio: 'inherit' });
    child = runner;
    runner.on('error', error => console.error(`run-tests: ${error.message}`));
    runner.once('close', (code, signal) => {
      child = undefined;
      resolve({ code: signal ? 128 + constants.signals[signal] : (code ?? 1), signal });
    });
  });
}

const secondsSince = (start: number): string => `${((performance.now() - start) / 1000).toFixed(2)}s`;

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.length > 0) return (await run(args)).code;

  const workers = concurrency();
  const files = readdirSync(testDirectory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.ts'))
    .map(entry => entry.name).sort();
  const configuredSerial = [...SERIAL_TESTS, ...WINDOWS_PID_SENSITIVE_TESTS];
  const missing = configuredSerial.filter(file => !files.includes(file));
  if (missing.length > 0) throw new Error(`SERIAL_TESTS files not found: ${missing.join(', ')}`);

  const serialTests = process.platform === 'win32'
    ? new Set(configuredSerial)
    : SERIAL_TESTS;
  const phases = workers === 1
    ? [{ label: 'serial', workers, files }]
    : [
        { label: 'parallel', workers, files: files.filter(file => !serialTests.has(file)) },
        { label: 'serial', workers: 1, files: files.filter(file => serialTests.has(file)) },
      ];
  const start = performance.now();
  const summary: string[] = [];
  let exitCode = 0;
  for (const phase of phases) {
    if (phase.files.length === 0) continue;
    const phaseStart = performance.now();
    const result = await run([`--test-concurrency=${phase.workers}`, ...phase.files.map(file => `${testDirectory}/${file}`)]);
    summary.push(`${phase.label}: ${phase.files.length} files, concurrency=${phase.workers}, ${secondsSince(phaseStart)}`);
    if (exitCode === 0) exitCode = result.code;
    if (interrupted || result.signal) break;
  }
  console.log(`[run-tests] ${summary.join('; ')}; total: ${files.length} files, ${secondsSince(start)}`);
  return exitCode;
}

process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);
try {
  const code = await main();
  process.exitCode = interrupted ? 128 + constants.signals[interrupted] : code;
} catch (error) {
  console.error(`run-tests: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
}
