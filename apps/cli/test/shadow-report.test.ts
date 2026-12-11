import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createShadowLayout,prepareShadow } from '../src/shadow-stage.ts';
import { createShadowSources,freezeShadowSources } from '../src/shadow-source.ts';
import { rebuildShadow } from '../src/shadow-rebuild.ts';
import { runShadowPairs } from '../src/shadow-pair.ts';
import { tableInventory } from '../../../scripts/shadow-receipt.ts';

test('paired foreground observations cannot enqueue their own replies into the T26 rebuild selection', async () => {
  const layout = createShadowLayout();
  try {
    createShadowSources(layout.source); const source = freezeShadowSources(layout.source);
    const sandbox = prepareShadow(layout,source.snapshotDigest,source.mappingPolicyDigest); await rebuildShadow(layout,source);
    const before = tableInventory(layout,source);
    const dir = join(layout.evidence,'pairs'); mkdirSync(dir);
    runShadowPairs(sandbox,dir,source.snapshotDigest);
    const after = tableInventory(layout,source);
    for (const table of ['capture_jobs','memory_events','activation_batches']) assert.deepEqual(after[table],before[table],table);
  } finally { rmSync(layout.root,{recursive:true,force:true}); }
});
