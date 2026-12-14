import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openProbe } from '../src/probe.ts';
import { createSandbox, resourcesOf } from '../src/sandbox.ts';

for (const busy of [false, true]) test(`the synthetic handoff CLI emits only the approved background (worker busy: ${busy})`, () => {
  const sandbox = createSandbox();
  const other = busy ? openProbe(sandbox) : null;
  try {
    if (other) {
      const db = new DatabaseSync(resourcesOf(sandbox).store.path);
      try {
        db.function('euler_store_writer', () => 1);
        db.prepare("UPDATE owner_activities SET projection_token='other',projection_until=? WHERE id=?")
          .run(Date.now() + 30000, other.activity.id);
      } finally { db.close(); }
    }
    const output = execFileSync(process.execPath, ['apps/cli/src/main.ts', 'handoff', '--sandbox', sandbox.root, '--scenario', 'synthetic'],
      { encoding: 'utf8', timeout: 20000 }).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(output.some(item => item.reason === 'projection-lease-busy'), busy);
    const result = output.find(item => item.event === 'handoff-result');
    assert.equal(result.sends, 0);
    assert.match(result.markdown, /背景：测试日志缺少环境字段/);
    assert.match(result.markdown, /非目标：改变运行策略/);
    assert.match(result.markdown, /验收：合成日志包含环境字段/);
    assert.match(result.markdown, /报告版本：1/);
    assert.doesNotMatch(result.markdown, /未交付的其他项目背景/);
    assert.equal(result.export.status, 'durable');
  } finally { other?.close(); rmSync(sandbox.root, { recursive: true, force: true }); }
});
