import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import type { TestContext } from 'node:test';

const script = fileURLToPath(new URL('../../../scripts/ci-artifacts.ts', import.meta.url));
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const git = (...args: string[]) => execFileSync('git', ['--no-optional-locks', 'rev-parse', ...args], { cwd: repo, encoding: 'utf8' }).trim();
const commit = git('HEAD');
const tree = git('HEAD^{tree}');
const gitDir = git('--absolute-git-dir');
const os = 'windows-latest';
const shards = 'tests,evidence-cleanup,evidence-core';
const binary = Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0x80]);

function fixture(t: TestContext) {
  const scratch = mkdtempSync(join(tmpdir(), 'euler-ci-artifacts-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const input = join(scratch, 'download');
  const output = join(scratch, 'merged');
  const resultFile = join(scratch, 'result.json');
  const stageDir = (shard: string) => join(input, `stage-${os}-${shard}`);
  const receiptFile = (shard: string) => join(stageDir(shard), 'shard.json');
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: scratch, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: repo },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    return result;
  };
  return {
    output,
    stage(shard: string, files: Record<string, string | Buffer>, status = 'success') {
      const source = join(scratch, 'raw', shard);
      for (const [path, contents] of Object.entries(files)) {
        const file = join(source, path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, contents);
      }
      const result = run('stage', '--shard', shard, '--os', os, '--commit', commit, '--status', status,
        '--artifacts', source, '--out', stageDir(shard));
      assert.equal(result.status, 0, result.stderr);
      const receipt = JSON.parse(readFileSync(receiptFile(shard), 'utf8'));
      assert.deepEqual(receipt, { shard, os, commit, tree, status, artifactFiles: Object.keys(files).length });
      for (const [path, contents] of Object.entries(files)) {
        assert.deepEqual(readFileSync(join(source, path)), Buffer.from(contents));
      }
    },
    receiptFile,
    merge() {
      const result = run('merge', '--os', os, '--commit', commit, '--shards', shards,
        '--input', input, '--output', output, '--result', resultFile);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(readFileSync(resultFile, 'utf8'));
    },
    verify() { return run('verify', '--result', resultFile); },
  };
}

test('three successful shards preserve relative paths and exact file bytes', t => {
  const f = fixture(t);
  f.stage('tests', { 'verification.log': 'first\r\nsecond\n' });
  f.stage('evidence-cleanup', { 'backup/relations/raw.sqlite': binary });
  f.stage('evidence-core', { 'capture/.nested/.diagnostic': '证据' });
  const result = f.merge();
  assert.equal(result.ok, true);
  assert.equal(result.os, os);
  assert.equal(result.commit, commit);
  assert.equal(result.tree, tree);
  assert.equal(result.mergedFiles, 3);
  assert.deepEqual(Object.keys(result.shards), shards.split(','));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(readdirSync(f.output).sort(), ['backup', 'capture', 'verification.log']);
  assert.equal(readFileSync(join(f.output, 'verification.log'), 'utf8'), 'first\r\nsecond\n');
  assert.deepEqual(readFileSync(join(f.output, 'backup/relations/raw.sqlite')), binary);
  assert.equal(readFileSync(join(f.output, 'capture/.nested/.diagnostic'), 'utf8'), '证据');
  const verified = f.verify();
  assert.equal(verified.status, 0, verified.stderr);
});

test('a failed shard still contributes diagnostics but blocks verify', t => {
  const f = fixture(t);
  f.stage('tests', { 'verification.log': 'ok' });
  f.stage('evidence-cleanup', { 'cleanup/failure.log': 'partial work' }, 'failure');
  f.stage('evidence-core', { 'capture/receipt.json': '{}' });
  assert.equal(f.merge().ok, false);
  assert.equal(readFileSync(join(f.output, 'cleanup/failure.log'), 'utf8'), 'partial work');
  const verified = f.verify();
  assert.equal(verified.status, 1);
  assert.match(verified.stderr, /shard-status: evidence-cleanup failure/);
});

test('a missing shard blocks verify after merging the available shards', t => {
  const f = fixture(t);
  f.stage('tests', { 'verification.log': 'ok' });
  f.stage('evidence-core', { 'capture/receipt.json': '{}' });
  assert.equal(f.merge().mergedFiles, 2);
  assert.equal(readFileSync(join(f.output, 'capture/receipt.json'), 'utf8'), '{}');
  const verified = f.verify();
  assert.equal(verified.status, 1);
  assert.match(verified.stderr, /missing-shard: evidence-cleanup/);
});

test('a collision preserves the first file and does not drop other diagnostics', t => {
  const f = fixture(t);
  f.stage('tests', { 'same.log': 'original' });
  f.stage('evidence-cleanup', { 'same.log': 'collision', 'cleanup/receipt.json': '{}' });
  f.stage('evidence-core', { 'capture/receipt.json': '{}' });
  assert.equal(f.merge().mergedFiles, 3);
  assert.equal(readFileSync(join(f.output, 'same.log'), 'utf8'), 'original');
  assert.equal(readFileSync(join(f.output, 'cleanup/receipt.json'), 'utf8'), '{}');
  const verified = f.verify();
  assert.equal(verified.status, 1);
  assert.match(verified.stderr, /artifact-path-conflict: same\.log \(evidence-cleanup\)/);
});

test('verify prints all OS, commit and tree mismatches', t => {
  const f = fixture(t);
  f.stage('tests', { 'verification.log': 'ok' });
  f.stage('evidence-cleanup', { 'cleanup/receipt.json': '{}' });
  f.stage('evidence-core', { 'capture/receipt.json': '{}' });
  const file = f.receiptFile('evidence-core');
  const receipt = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...receipt, os: 'ubuntu-latest', commit: 'different-commit', tree: 'different-tree' }));
  assert.equal(f.merge().ok, false);
  const verified = f.verify();
  assert.equal(verified.status, 1);
  for (const field of ['os', 'commit', 'tree']) assert.ok(verified.stderr.includes(`shard-mismatch: evidence-core ${field} expected`));
});

test('malformed receipts do not discard diagnostics or mask missing files', t => {
  const f = fixture(t);
  f.stage('tests', { 'verification.log': 'partial' });
  f.stage('evidence-cleanup', { 'cleanup/receipt.json': '{}' });
  f.stage('evidence-core', { 'capture/receipt.json': '{}' });
  writeFileSync(f.receiptFile('tests'), '{');
  rmSync(join(dirname(f.receiptFile('evidence-core')), 'artifacts/capture/receipt.json'));
  assert.equal(f.merge().mergedFiles, 2);
  assert.equal(readFileSync(join(f.output, 'verification.log'), 'utf8'), 'partial');
  const verified = f.verify();
  assert.equal(verified.status, 1);
  assert.match(verified.stderr, /invalid-shard: tests/);
  assert.match(verified.stderr, /artifact-count-mismatch: evidence-core expected 1, got 0/);
});

test('a successful receipt without files cannot hide behind other shards', t => {
  const f = fixture(t);
  f.stage('tests', { 'verification.log': 'ok' });
  f.stage('evidence-cleanup', {});
  f.stage('evidence-core', { 'capture/receipt.json': '{}' });
  assert.equal(f.merge().mergedFiles, 2);
  const verified = f.verify();
  assert.equal(verified.status, 1);
  assert.match(verified.stderr, /empty-shard: evidence-cleanup/);
});

test('a metadata-only merge cannot pass verify', t => {
  const f = fixture(t);
  for (const shard of shards.split(',')) f.stage(shard, {});
  assert.equal(f.merge().mergedFiles, 0);
  const verified = f.verify();
  assert.equal(verified.status, 1);
  assert.match(verified.stderr, /no-artifacts-merged/);
});
