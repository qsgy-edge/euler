import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { sha256 } from '@euler/core';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const preload = new URL('./support/owner-evidence-fault.mjs', import.meta.url).href;
for (const fault of ['stdout', 'spawn', 'receipt']) {
  test(`evidence runner retains real failure evidence and does not leak bodies: ${fault}`, () => {
    const scratch = mkdtempSync(join(tmpdir(), 'euler-t12-fault-'));
    let verified = false;
    try {
      const artifacts = join(scratch, 'artifacts');
      const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${preload}`,
        T12_FAULT: fault, T12_FAULT_ARTIFACTS: artifacts, T12_ABSENT_CWD: join(scratch, `absent-${randomUUID()}`) };
      // This is a new top-level runner, not a recursively nested node:test worker.
      delete env.NODE_TEST_CONTEXT;
      const result = spawnSync(process.execPath, [join(repo, 'scripts/evidence-owner-memory.ts')], {
        cwd: repo, encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024,
        env,
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 1, result.stderr);
      const consoleResult = JSON.parse(result.stdout.trim());
      const path = resolve(repo, consoleResult.path);
      assert.equal(dirname(dirname(path)), artifacts);
      const directory = dirname(path);
      const bytes = readFileSync(path, 'utf8');
      assert.equal(bytes.includes('数据库使用 Postgres'), false);
      assert.equal(result.stdout.includes('数据库使用 Postgres'), false);
      const receipt = JSON.parse(bytes);
      assert.equal(receipt.status, 'fail');
      assert.ok(existsSync(join(directory, 'raw/main/probe.sqlite')));
      let processReceipt = receipt;
      if (fault === 'receipt') {
        assert.equal(receipt.reason, 'receipt-body-rejected');
        const rejected = readFileSync(join(directory, receipt.raw.path));
        assert.equal(sha256(rejected), receipt.raw.sha256);
        assert.ok(rejected.toString().includes('数据库使用 Postgres'));
        processReceipt = JSON.parse(rejected.toString());
      } else {
        assert.equal(receipt.receiptError, null);
        const child = receipt.processes.find((item: { label: string }) => item.label === 'main');
        assert.ok(child);
        for (const stream of [child.stdout, child.stderr]) {
          assert.equal(sha256(readFileSync(join(directory, stream.path))), stream.sha256);
        }
        if (fault === 'stdout') {
          assert.equal(child.signal, 'SIGKILL');
          assert.ok(readFileSync(join(directory, child.stdout.path), 'utf8').includes('invalid-CLI-output'));
        } else {
          const diagnostic = /^scenario-failed: (errors\/\d+-scenario-failed\.txt) sha256=([a-f0-9]{64})$/.exec(receipt.scenarioError);
          assert.ok(diagnostic);
          const raw = readFileSync(join(directory, diagnostic[1]!));
          assert.equal(sha256(raw), diagnostic[2]);
          assert.match(raw.toString(), /\bspawn\b[^\r\n]*\bENOENT\b/);
        }
        for (const effect of receipt.controlledSideEffects) {
          assert.equal(existsSync(effect.path), effect.disposition === 'retain');
        }
      }
      const focused = processReceipt.processes.find((item: { label: string }) => item.label === 'focused-tests');
      assert.ok(focused);
      assert.equal(focused.command, process.execPath);
      assert.deepEqual(focused.args, ['-e', "console.log('owner-evidence-focused-fixture');"]);
      assert.equal(focused.code, 0);
      assert.equal(focused.signal, null);
      assert.equal(focused.stdout.path, 'focused-test.txt');
      assert.equal(focused.stderr.path, 'focused-stderr.txt');
      const stdout = readFileSync(join(directory, focused.stdout.path));
      assert.equal(processReceipt.focusedPass, true, stdout.toString());
      assert.equal(stdout.toString().trim(), 'owner-evidence-focused-fixture');
      assert.equal(sha256(stdout), focused.stdout.sha256);
      assert.equal(sha256(readFileSync(join(directory, focused.stderr.path))), focused.stderr.sha256);
      verified = true;
    } catch (error) {
      console.error(`Retained owner-evidence failure artifacts (${fault}): ${scratch}`);
      throw error;
    } finally {
      if (verified) rmSync(scratch, { recursive: true, force: true });
    }
  });
}
