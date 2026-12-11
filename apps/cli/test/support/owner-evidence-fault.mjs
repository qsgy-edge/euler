// Fault injection confined to the evidence runner and its direct CLI children.
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
const runner = process.argv[1]?.replaceAll('\\', '/').endsWith('/scripts/evidence-owner-memory.ts');
const cli = process.argv[1]?.replaceAll('\\', '/').endsWith('/apps/cli/src/main.ts');
const body = '数据库使用 Postgres';
const fault = process.env.T12_FAULT;
if (runner && ['stdout', 'spawn', 'receipt'].includes(fault)) {
  const output = process.env.T12_FAULT_ARTIFACTS;
  if (!output || !path.isAbsolute(output)) throw new Error('T12 fault artifact root must be absolute');
  const join = path.join;
  // Keep the runner's declared cwd accurate; only its per-run output moves.
  path.join = (...parts) => parts.length === 2 && parts[0] === 'artifacts' && /^t12-\d+$/.test(parts[1])
    ? join(output, parts[1]) : join(...parts);
  process.env.T12_FAULT_PARENT = String(process.pid);
  if (fault === 'spawn') {
    const spawn = cp.spawn;
    cp.spawn = (exe, args, options) => spawn(exe, args, { ...options, cwd: process.env.T12_ABSENT_CWD });
  }
  const focusedArgs = ['--test', 'apps/cli/test/owner-memory.test.ts', 'apps/cli/test/owner-memory-cli.test.ts'];
  const spawnSync = cp.spawnSync;
  cp.spawnSync = (exe, args, ...rest) => {
    if (exe === process.execPath && Array.isArray(args) && args.length === focusedArgs.length &&
        focusedArgs.every((arg, index) => args[index] === arg)) {
      // The runner uses this same argv in its process receipt.
      args.splice(0, args.length, '-e', "console.log('owner-evidence-focused-fixture');");
    }
    return spawnSync(exe, args, ...rest);
  };
  syncBuiltinESMExports();
  if (fault === 'receipt') {
    const stringify = JSON.stringify;
    JSON.stringify = function(value, ...args) {
      if (value?.schema === 't12-owner-memory-evidence@1') {
        value.rawValidation = { status: 'fail', error: 'injected raw assertion body: ' + body };
        value.assertions.push({ name: 'injected', passed: false, error: body });
      }
      return stringify(value, ...args);
    };
  }
}
// Receipt rejection needs retained raw output and the final writer, not successful intervening scenarios.
if (cli && String(process.ppid) === process.env.T12_FAULT_PARENT && ['stdout', 'receipt'].includes(fault)) {
  const write = process.stdout.write.bind(process.stdout);
  let injected = false;
  process.stdout.write = function(chunk, ...args) {
    if (!injected && String(chunk).includes('remember-ready')) {
      injected = true;
      write('invalid-CLI-output ' + body + '\n');
    }
    return write(chunk, ...args);
  };
}
