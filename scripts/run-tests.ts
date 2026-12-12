import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { availableParallelism, constants } from 'node:os';
import { posix, win32 } from 'node:path';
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
  'shadow-faults.test.ts',
  'cutover.test.ts',
]);
// Windows aggressively recycles exited PIDs under multi-worker child churn,
// which can collide with process.kill(pid, 0) liveness checks in maintenance and reconciliation.
const WINDOWS_PID_SENSITIVE_TESTS = new Set([
  'backup-info.test.ts',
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

function concurrency(value: string | undefined, parallelism: number): number {
  if (value === undefined) return Math.max(1, Math.min(4, parallelism));
  const count = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(count) || count < 1) {
    throw new Error('EULER_TEST_CONCURRENCY must be a positive integer');
  }
  return count;
}

const valueFlags = new Set([
  '--test-name-pattern', '--test-skip-pattern', '--test-reporter', '--test-reporter-destination',
  '--test-shard', '--test-timeout', '--test-rerun-failures', '--test-global-setup', '--test-isolation',
  '--experimental-test-isolation', '--test-random-seed', '--test-coverage-branches', '--test-coverage-functions',
  '--test-coverage-lines', '--test-coverage-include', '--test-coverage-exclude',
  '--import', '--require', '-r', '--loader', '--experimental-loader', '--conditions', '-C', '--env-file', '--env-file-if-exists',
  '--watch-path', '--watch-kill-signal',
]);

function splitArgs(args: readonly string[]) {
  const flags: string[] = [];
  const paths: string[] = [];
  let separator = false;
  let singleProcess = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (separator || !arg.startsWith('-')) paths.push(arg);
    else if (arg === '--') separator = true;
    else {
      const equals = arg.indexOf('=');
      const name = (equals === -1 ? arg : arg.slice(0, equals)).replaceAll('_', '-');
      if (name === '--test-concurrency') return null;
      if (name === '--watch' || name === '--watch-path' || name === '--test-rerun-failures' || name === '--test-shard') {
        singleProcess = true;
      }
      flags.push(arg);
      let value: string | undefined = equals === -1 ? undefined : arg.slice(equals + 1);
      if (equals === -1 && valueFlags.has(name)) {
        value = args[++index];
        if (value === undefined) throw new Error(`${arg} requires a value`);
        flags.push(value);
      }
      if (name === '--test-reporter-destination' && value !== 'stdout' && value !== 'stderr') {
        singleProcess = true;
      }
    }
  }
  return { flags, paths, separator, singleProcess };
}

interface TestPlanInputs {
  files: readonly string[];
  cwd: string;
  platform: NodeJS.Platform;
  parallelism: number;
  concurrency?: string | undefined;
  group?: string | undefined;
}

export function planTestRun(args: readonly string[], input: TestPlanInputs) {
  const parsed = splitArgs(args);
  if (!parsed) return { mode: 'passthrough' as const, args };

  const workers = concurrency(input.concurrency, input.parallelism);
  const group = input.group ?? 'all';
  if (group !== 'all' && group !== 'primary' && group !== 'windows-pid') {
    throw new Error('EULER_TEST_GROUP must be all, primary, or windows-pid');
  }
  const { flags, paths, separator } = parsed;
  if (group !== 'all' && paths.length > 0) throw new Error('EULER_TEST_GROUP cannot select a group with explicit test files');

  const discovered = input.files;
  const configuredSerial = [...SERIAL_TESTS, ...WINDOWS_PID_SENSITIVE_TESTS];
  const missing = configuredSerial.filter(file => !discovered.includes(file));
  if (missing.length > 0) throw new Error(`SERIAL_TESTS files not found: ${missing.join(', ')}`);
  const windows = input.platform === 'win32';
  const serialTests = windows ? new Set(configuredSerial) : SERIAL_TESTS;
  const path = windows ? win32 : posix;
  const key = (file: string) => windows ? file.toLowerCase() : file;
  const known = new Map(discovered.map(file => [key(path.resolve(input.cwd, testDirectory, file)), file]));
  const explicit = paths.map(file => known.get(key(path.resolve(input.cwd, file))));

  function phase(label: 'parallel' | 'serial', workers: number, files: string[]) {
    return { label, workers, files, args: [`--test-concurrency=${workers}`, ...flags, ...(separator ? ['--'] : []), ...files] };
  }

  // Node resolves other selectors (including globs) itself. They may match a serial-only file.
  if (explicit.some(file => file === undefined)) {
    return { mode: 'grouped' as const, phases: [phase('serial', 1, paths)], fileCount: paths.length, countUnit: 'selectors' };
  }

  let files: string[];
  if (paths.length > 0) files = [...new Set(explicit.filter(file => file !== undefined))];
  else files = [...discovered].sort().filter(file => {
    if (group === 'primary') return !WINDOWS_PID_SENSITIVE_TESTS.has(file);
    if (group === 'windows-pid') return WINDOWS_PID_SENSITIVE_TESTS.has(file);
    return true;
  });
  const repoPaths = (files: string[]) => files.map(file => `${testDirectory}/${file}`);
  const parallelFiles = files.filter(file => !serialTests.has(file));
  const serialFiles = files.filter(file => serialTests.has(file));
  // Watch mode, file-backed reports/state, and sharding require one Node process so phases do not clobber each other.
  const phases = workers === 1 || group === 'windows-pid'
    ? [phase('serial', 1, repoPaths(files))]
    : parsed.singleProcess
      ? [serialFiles.length > 0 ? phase('serial', 1, repoPaths(files)) : phase('parallel', workers, repoPaths(files))]
      : [
          phase('parallel', workers, repoPaths(parallelFiles)),
          phase('serial', 1, repoPaths(serialFiles)),
        ];
  return { mode: 'grouped' as const, phases: phases.filter(phase => phase.files.length > 0), fileCount: files.length, countUnit: 'files' };
}

let child: ChildProcess | undefined;
let interrupted: NodeJS.Signals | null = null;

function onSignal(signal: NodeJS.Signals): void {
  interrupted ??= signal;
  child?.kill(signal);
}

function run(args: readonly string[]): Promise<{ code: number; signal: NodeJS.Signals | null }> {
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
  const plan = planTestRun(process.argv.slice(2), {
    get files() {
      return readdirSync(testDirectory, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith('.test.ts')).map(entry => entry.name);
    },
    cwd: process.cwd(), platform: process.platform, parallelism: availableParallelism(),
    concurrency: process.env.EULER_TEST_CONCURRENCY, group: process.env.EULER_TEST_GROUP,
  });
  if (plan.mode === 'passthrough') return (await run(plan.args)).code;
  const start = performance.now();
  const summary: string[] = [];
  let exitCode = 0;
  for (const phase of plan.phases) {
    const phaseStart = performance.now();
    const result = await run(phase.args);
    summary.push(`${phase.label}: ${phase.files.length} ${plan.countUnit}, concurrency=${phase.workers}, ${secondsSince(phaseStart)}`);
    if (exitCode === 0) exitCode = result.code;
    if (interrupted || result.signal) break;
  }
  console.log(`[run-tests] ${summary.join('; ')}; total: ${plan.fileCount} ${plan.countUnit}, ${secondsSince(start)}`);
  return exitCode;
}

if (import.meta.main) {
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
}
