import { execFileSync } from 'node:child_process';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { parseArgs } from 'node:util';

interface ShardReceipt {
  shard: string;
  os: string;
  commit: string;
  tree: string;
  status: string;
  artifactFiles: number;
}

function options<K extends string>(args: string[], names: readonly K[]): Record<K, string> {
  const { values } = parseArgs({ args, options: Object.fromEntries(names.map(name => [name, { type: 'string' }])) });
  return Object.fromEntries(names.map(name => {
    const value = values[name];
    if (typeof value !== 'string' || !value) throw new Error(`missing --${name}`);
    return [name, value];
  })) as Record<K, string>;
}

function component(value: string): string {
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(value)) throw new Error(`invalid OS or shard name: ${value}`);
  return value;
}

function headTree(): string {
  return execFileSync('git', ['--no-optional-locks', 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readShardReceipt(file: string): ShardReceipt {
  const value = readJson(file);
  if (!isObject(value)) throw new Error('expected a shard receipt object');
  const { shard, os, commit, tree, status, artifactFiles } = value;
  if (typeof shard !== 'string' || typeof os !== 'string' || typeof commit !== 'string' || typeof tree !== 'string' ||
      typeof status !== 'string' || typeof artifactFiles !== 'number' || !Number.isSafeInteger(artifactFiles) || artifactFiles < 0) {
    throw new Error('invalid shard receipt fields');
  }
  return { shard, os, commit, tree, status, artifactFiles };
}

function artifactPaths(root: string): string[] {
  if (!existsSync(root)) return [];
  if (!lstatSync(root).isDirectory()) throw new Error(`not an artifact directory: ${root}`);
  return readdirSync(root, { recursive: true, withFileTypes: true }).flatMap(entry => {
    if (entry.isDirectory()) return [];
    const path = relative(root, join(entry.parentPath, entry.name));
    if (!entry.isFile()) throw new Error(`not a regular artifact file: ${path}`);
    return [path];
  }).sort();
}

function copyArtifact(source: string, target: string): void {
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target, constants.COPYFILE_EXCL);
}

function stage(args: string[]): void {
  const { shard, os, commit, status, artifacts, out } = options(args, ['shard', 'os', 'commit', 'status', 'artifacts', 'out']);
  const tree = headTree();
  const paths = artifactPaths(artifacts);
  for (const path of paths) copyArtifact(join(artifacts, path), join(out, 'artifacts', path));
  writeJson(join(out, 'shard.json'), { shard: component(shard), os: component(os), commit, tree, status, artifactFiles: paths.length });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function merge(args: string[]): void {
  const opts = options(args, ['os', 'commit', 'shards', 'input', 'output', 'result']);
  const os = component(opts.os);
  const { commit, input, output } = opts;
  const tree = headTree();
  const expectedShards = opts.shards.split(',').map(component);
  if (new Set(expectedShards).size !== expectedShards.length) throw new Error('duplicate shard names');
  const errors: string[] = [];
  const shards: Record<string, ShardReceipt | null> = Object.create(null);
  let mergedFiles = 0;

  for (const shard of expectedShards) {
    const directory = join(input, `stage-${os}-${shard}`);
    const receiptFile = join(directory, 'shard.json');
    let receipt: ShardReceipt | null = null;
    if (!existsSync(receiptFile)) errors.push(`missing-shard: ${shard} (no shard.json)`);
    else {
      try { receipt = readShardReceipt(receiptFile); }
      catch (error) { errors.push(`invalid-shard: ${shard}: ${message(error)}`); }
    }
    shards[shard] = receipt;
    if (receipt) {
      const identity = { shard, os, commit, tree };
      for (const field of ['shard', 'os', 'commit', 'tree'] as const) {
        if (receipt[field] !== identity[field]) {
          errors.push(`shard-mismatch: ${shard} ${field} expected ${identity[field]}, got ${receipt[field]}`);
        }
      }
      if (receipt.status !== 'success') errors.push(`shard-status: ${shard} ${receipt.status}`);
    }

    // Keep partial diagnostics even if this shard failed, is incomplete, or has an invalid receipt.
    const artifacts = join(directory, 'artifacts');
    let paths: string[];
    try { paths = artifactPaths(artifacts); }
    catch (error) { errors.push(`artifact-list-failed: ${shard}: ${message(error)}`); continue; }
    if (receipt && paths.length !== receipt.artifactFiles) {
      errors.push(`artifact-count-mismatch: ${shard} expected ${receipt.artifactFiles}, got ${paths.length}`);
    }
    if (receipt?.status === 'success' && paths.length === 0) errors.push(`empty-shard: ${shard}`);
    for (const path of paths) {
      try {
        copyArtifact(join(artifacts, path), join(output, path));
        mergedFiles++;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST' || code === 'ENOTDIR' || code === 'EISDIR') errors.push(`artifact-path-conflict: ${path} (${shard})`);
        else errors.push(`artifact-copy-failed: ${shard} ${path}: ${message(error)}`);
      }
    }
  }

  if (mergedFiles === 0) errors.push('no-artifacts-merged');
  writeJson(opts.result, { ok: errors.length === 0, os, commit, tree, mergedFiles, shards, errors });
  console.log(`CI artifacts ${os}: merged ${mergedFiles} files from ${expectedShards.length} expected shards; ${errors.length} errors`);
}

function verify(args: string[]): void {
  const opts = options(args, ['result']);
  const result = readJson(opts.result);
  if (!isObject(result) || !Array.isArray(result.errors) || result.errors.some(error => typeof error !== 'string')) {
    throw new Error('invalid merge result');
  }
  if (result.ok !== true || result.errors.length > 0) {
    for (const error of result.errors) console.error(error);
    if (result.errors.length === 0) console.error('merge result did not report success');
    process.exitCode = 1;
    return;
  }
  console.log('CI artifacts verified');
}

try {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case 'stage': stage(args); break;
    case 'merge': merge(args); break;
    case 'verify': verify(args); break;
    default: throw new Error('expected stage, merge, or verify');
  }
} catch (error) {
  console.error(`ci-artifacts: ${message(error)}`);
  process.exitCode = 1;
}
