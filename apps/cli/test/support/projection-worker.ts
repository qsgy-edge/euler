import { writeSync } from 'node:fs';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { openProbe } from '../../src/probe.ts';
import { openSandbox } from '../../src/sandbox.ts';

const [root, lane, point] = process.argv.slice(2);
const { store, activity } = openProbe(openSandbox(root!), undefined, undefined, undefined, undefined, true);
function crash(): never {
  writeSync(1, JSON.stringify({ lane, point, pid: process.pid, activity: activity.id }) + '\n');
  process.kill(process.pid, 'SIGKILL');
  throw new Error('process-was-not-killed');
}

// Kill the real worker after the durable claim or after individual writes, before batch commit.
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
  exec.call(this, sql);
  if (point === 'claim' && sql === 'COMMIT') crash();
};
const run = StatementSync.prototype.run;
StatementSync.prototype.run = function (this: StatementSync, ...args: unknown[]) {
  const result = Reflect.apply(run, this, args);
  if (point === 'upsert' && this.sourceSQL.startsWith('INSERT INTO search_fts(')) crash();
  if (point === 'watermark' && /^(INSERT INTO search_projection_jobs|UPDATE source_projection_jobs)/.test(this.sourceSQL)) crash();
  return result;
};
if (lane === 'memory') store.drainSearchProjection(activity);
else store.drainSourceProjection(activity);
throw new Error('projection-kill-point-missed');
