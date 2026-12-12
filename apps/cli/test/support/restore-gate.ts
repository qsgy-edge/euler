import { writeSync } from 'node:fs';
import { ProbeStore, sha256 } from '@euler/core';

// Observe the real decision before a failed release can roll its observations back.
const release = ProbeStore.prototype.releaseMaintenance;
let releasing = false;
ProbeStore.prototype.releaseMaintenance = function (coordinator) {
  releasing = true;
  try { return release.call(this, coordinator); }
  finally { releasing = false; }
};

const acquire = ProbeStore.prototype.acquireMaintenance;
ProbeStore.prototype.acquireMaintenance = function (coordinator) {
  const result = acquire.call(this, coordinator);
  if (!result.acquired) {
    writeSync(2, JSON.stringify({ event: 'restore-gate-rejected', phase: releasing ? 'release' : 'entry', pid: process.pid,
      participants: result.observations.map(({ id, pid, state, observedAt }) => ({ id, pid, state, observedAt })),
      inspected: result.residuals.length,
      residuals: result.residuals.filter(item => item.state !== 'expected')
        .map(({ path, state, reason, observedAt }) => ({ pathHash: sha256(path), state, reason, observedAt })),
    }) + '\n');
  }
  return result;
};
