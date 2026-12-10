// Control the prerequisite process only in synthetic CLI lifecycle tests.
// capture-cooperative.test.ts exercises the full prerequisite suite over real HTTP.
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const entry = process.argv[1]?.replaceAll('\\', '/');
const provider = entry?.endsWith('/scripts/evidence-provider.ts');
const cli = entry?.endsWith('/apps/cli/src/main.ts');
const optedInTargets = process.env.T13_PREREQUISITE_TARGETS?.split(',').map(target => target.trim());
const baseArgs = ['--test', '--test-concurrency=4',
  ...['archive', 'persistence', 'search-projection', 'request-ledger', 'request-recovery', 'request-admission',
    'request-ledger-boundaries', 'agent-run', 'agent-boundaries', 'model-transport'].map(name => `apps/cli/test/${name}.test.ts`)];

function selectFixture(args) {
  const has = name => args.includes(`apps/cli/test/${name}.test.ts`);
  if (optedInTargets === undefined) {
    // Preserve the markers observed by existing callers that have not opted in.
    if (has('capture')) return 'capture';
    if (has('memory-correction')) return 'correction';
    if (has('context-window')) return 'context';
    return null;
  }
  if (!baseArgs.every((arg, index) => args[index] === arg)) return null;
  let target;
  if (provider) target = 'provider';
  else if (has('capture')) target = has('historian') ? 'historian-background' : 'capture';
  else if (has('historian') && has('context-window')) target = 'historian';
  else if (!has('historian') && has('context-window') && has('context-boundaries')) target = 'context';
  else if (has('memory-correction')) target = 'correction';
  else if (process.argv[2] === 'session' && args.length === baseArgs.length) target = 'session';
  return optedInTargets.includes(target) ? target : null;
}

if ((cli || provider) && ['accept', 'reject'].includes(process.env.T13_PREREQUISITE_FIXTURE)) {
  const execFile = cp.execFile;
  cp.execFile = (file, args, ...rest) => {
    const fixture = file === process.execPath && Array.isArray(args) && args[0] === '--test' ? selectFixture(args) : null;
    if (fixture) {
      const status = process.env.T13_PREREQUISITE_FIXTURE === 'reject' ? 1 : 0;
      // The Host records this exact fixture command, not a claim that the full suite ran here.
      args.splice(0, args.length, '-e', `console.log('${fixture}-prerequisite-fixture');process.exitCode=${status}`);
    }
    return execFile(file, args, ...rest);
  };
  syncBuiltinESMExports();
}
