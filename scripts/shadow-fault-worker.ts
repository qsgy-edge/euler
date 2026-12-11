import { readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { killPoint } from '../apps/cli/src/kill-point.ts';
import { rebuildShadow } from '../apps/cli/src/shadow-rebuild.ts';
import { freezeShadowSources } from '../apps/cli/src/shadow-source.ts';
import { inspectShadowLayout, prepareShadow, writeShadowEvidence, type ShadowLayout } from '../apps/cli/src/shadow-stage.ts';

// Only the parent creates and owns the disposable layout. Stop synchronously after the durable operation.
const layout: ShadowLayout = JSON.parse(readFileSync(0, 'utf8'));
if (dirname(layout.root) !== realpathSync(tmpdir())) throw new Error('shadow-fault-temporary-layout-required');
inspectShadowLayout(layout);
const checkpoint = (stage: string) => {
  if (stage === process.argv[2]) killPoint('shadow-checkpoint', stage, 60_000);
};
const snapshot = freezeShadowSources(layout.source);
writeShadowEvidence(layout, 'snapshot.json', snapshot);
checkpoint('snapshot');
prepareShadow(layout, snapshot.snapshotDigest, snapshot.mappingPolicyDigest);
const rebuilt = await rebuildShadow(layout, snapshot, checkpoint);
writeShadowEvidence(layout, 'report.json', rebuilt);
checkpoint('report');
