import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import test from 'node:test';
import { planTestRun } from '../../../scripts/run-tests.ts';

const files = readdirSync(new URL('./', import.meta.url), { withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith('.test.ts')).map(entry => entry.name);
const file = (name: string) => `apps/cli/test/${name}.test.ts`;
const budget = file('core-budget');
const maintenance = file('maintenance');
const preflight = file('interactive-session');
const input = { files, cwd: 'C:\\repo', platform: 'win32', parallelism: 12 } as const;

test('Linux and macOS keep the cross-platform serial group and cap default workers', () => {
  for (const platform of ['linux', 'darwin'] as const) {
    const plan = planTestRun([], { ...input, platform, cwd: '/repo' });
    assert.equal(plan.mode, 'grouped');
    const [parallel, serial] = plan.phases;
    assert.equal(parallel?.workers, 4);
    assert.ok(parallel?.files.includes(maintenance));
    assert.ok(parallel.files.includes(file('backup-info')));
    assert.equal(serial?.workers, 1);
    assert.equal(serial.files.length, 12);
    assert.ok(serial.files.includes(file('cutover')));
    assert.ok(serial.files.includes(file('shadow-faults')));
    assert.ok(serial.files.includes(preflight));
    const covered = plan.phases.flatMap(phase => phase.files).sort();
    assert.deepEqual(covered, files.map(file => `apps/cli/test/${file}`).sort());
    for (const phase of plan.phases) assert.deepEqual(phase.files, [...phase.files].sort());
  }
});

test('Windows adds PID-sensitive files to the default serial group', () => {
  const plan = planTestRun([], { ...input, parallelism: 2, group: 'all' });
  assert.equal(plan.mode, 'grouped');
  const [parallel, serial] = plan.phases;
  assert.equal(parallel?.workers, 2);
  assert.ok(parallel.files.includes(budget));
  assert.equal(serial?.workers, 1);
  assert.ok(serial.files.includes(file('backup-info')));
  assert.equal(serial.files.length, 37);
  assert.ok(serial.files.includes(file('cutover')));
  assert.ok(serial.files.includes(maintenance));
  assert.ok(serial.files.includes(preflight));
});

test('Windows CI groups partition all discovered files exactly once', () => {
  const primary = planTestRun([], { ...input, group: 'primary' });
  const pid = planTestRun([], { ...input, group: 'windows-pid', concurrency: '8' });
  assert.equal(primary.mode, 'grouped');
  assert.equal(pid.mode, 'grouped');
  assert.equal(primary.phases.length, 2);
  assert.equal(primary.phases[1]?.files.length, 12);
  assert.ok(primary.phases[1].files.includes(file('cutover')));
  assert.equal(pid.phases.length, 1);
  assert.equal(pid.phases[0]?.workers, 1);
  const primaryFiles = primary.phases.flatMap(phase => phase.files);
  const pidFiles = pid.phases[0].files;
  assert.ok(pidFiles.includes(file('backup-info')));
  assert.equal(pidFiles.length, 25);
  assert.equal(primaryFiles.filter(file => pidFiles.includes(file)).length, 0);
  assert.deepEqual([...primaryFiles, ...pidFiles].sort(), files.map(file => `apps/cli/test/${file}`).sort());
});

test('explicit Windows paths retain serial safeguards and relative file identity', () => {
  const plan = planTestRun([budget, 'C:\\REPO\\apps\\cli\\test\\maintenance.test.ts', '.\\apps\\cli\\test\\interactive-session.test.ts'], input);
  assert.equal(plan.mode, 'grouped');
  assert.deepEqual(plan.phases.map(phase => phase.args), [
    ['--test-concurrency=4', budget], ['--test-concurrency=1', maintenance, preflight],
  ]);
});

test('explicit file selections respect the serial fallback', () => {
  const plan = planTestRun([maintenance, budget], { ...input, concurrency: '1' });
  assert.equal(plan.mode, 'grouped');
  assert.deepEqual(plan.phases.map(phase => phase.args), [['--test-concurrency=1', maintenance, budget]]);
});

test('an explicit concurrency flag opts out of scheduling', () => {
  for (const override of [['--test-concurrency=2'], ['--test-concurrency', '2'], ['--test_concurrency=2']]) {
    const args = [...override, maintenance, budget];
    assert.deepEqual(planTestRun(args, { ...input, concurrency: '0' }), { mode: 'passthrough', args });
  }
});

test('valued flags, including flag-like values, and -- are preserved across phases', () => {
  const flags = [
    '--test-name-pattern', '--test-concurrency=2', '--test-skip-pattern', 'case with spaces',
    '--test-reporter', 'tap', '--test-reporter-destination', 'stdout', '--test-timeout', '1000',
    '--test-global-setup', 'setup.mjs', '--test-isolation', 'process',
  ];
  const plan = planTestRun([...flags, '--', budget, maintenance], input);
  assert.equal(plan.mode, 'grouped');
  assert.deepEqual(plan.phases.map(phase => phase.args), [
    ['--test-concurrency=4', ...flags, '--', budget], ['--test-concurrency=1', ...flags, '--', maintenance],
  ]);
  const stderrPlan = planTestRun(['--test-reporter=tap', '--test-reporter-destination=stderr', budget, maintenance], input);
  assert.equal(stderrPlan.mode, 'grouped');
  assert.equal(stderrPlan.phases.length, 2);
  const literal = planTestRun(['--', '--test-concurrency=2'], input);
  assert.equal(literal.mode, 'grouped');
  assert.deepEqual(literal.phases.map(phase => phase.args), [['--test-concurrency=1', '--', '--test-concurrency=2']]);
});

test('file-backed test reports, rerun state, and sharding run in a single Node process', () => {
  for (const flags of [
    ['--test-reporter=tap', '--test-reporter-destination=report.tap'],
    ['--test-reporter', 'tap', '--test-reporter-destination', 'report.tap'],
    ['--test_reporter_destination=report.tap'],
    ['--test-rerun-failures=state.json'],
    ['--test-rerun-failures', 'state.json'],
    ['--test-shard=1/2'],
  ]) {
    const mixed = planTestRun([...flags, budget, maintenance], input);
    assert.equal(mixed.mode, 'grouped');
    assert.deepEqual(mixed.phases.map(phase => phase.args), [['--test-concurrency=1', ...flags, budget, maintenance]]);
    const parallelOnly = planTestRun([...flags, budget], input);
    assert.equal(parallelOnly.mode, 'grouped');
    assert.deepEqual(parallelOnly.phases.map(phase => phase.args), [['--test-concurrency=4', ...flags, budget]]);
  }
});

test('flags without file selections apply to discovered files in the selected group', () => {
  const nameFilter = ['--test_name_pattern', 'maintenance'];
  const plan = planTestRun(nameFilter, { ...input, group: 'windows-pid' });
  assert.equal(plan.mode, 'grouped');
  assert.equal(plan.fileCount, 25);
  assert.equal(plan.phases.length, 1);
  assert.deepEqual(plan.phases[0]?.args.slice(0, 3), ['--test-concurrency=1', ...nameFilter]);
  assert.ok(plan.phases[0]?.files.includes(maintenance));
});

test('watch mode runs in one serial process so both groups are watched', () => {
  const plan = planTestRun(['--watch', budget, maintenance], input);
  assert.equal(plan.mode, 'grouped');
  assert.deepEqual(plan.phases.map(phase => phase.args), [['--test-concurrency=1', '--watch', budget, maintenance]]);
});

test('unknown selectors such as globs cannot bypass serial protection', () => {
  const glob = 'apps/cli/test/purge*.test.ts';
  const plan = planTestRun([glob, budget], input);
  assert.equal(plan.mode, 'grouped');
  assert.deepEqual(plan.phases.map(phase => phase.args), [['--test-concurrency=1', glob, budget]]);
});

test('invalid configuration and stale serial lists are rejected', () => {
  for (const concurrency of ['', '0', '-1', '2.5', '1e1', '9007199254740992']) {
    assert.throws(() => planTestRun([budget], { ...input, concurrency }), /EULER_TEST_CONCURRENCY/);
  }
  assert.throws(() => planTestRun([], { ...input, group: 'unknown' }), /EULER_TEST_GROUP/);
  assert.throws(() => planTestRun([budget], { ...input, group: 'primary' }), /EULER_TEST_GROUP.*explicit/);
  assert.throws(() => planTestRun([], { ...input, files: files.filter(file => file !== 'maintenance.test.ts') }), /not found: maintenance\.test\.ts/);
  assert.throws(() => planTestRun([], { ...input, files: files.filter(file => file !== 'interactive-session.test.ts') }), /not found: interactive-session\.test\.ts/);
});
