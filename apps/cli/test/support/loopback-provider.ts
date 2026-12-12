import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sha256 } from '@euler/core';

// Only for test-owned, dynamically allocated receivers and literal synthetic keys.
export function loopbackProvider(path: string, credential: string) {
  const { provider, model, baseUrl, authNamespace, credentialEnv } = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(new URL(baseUrl).hostname, '127.0.0.1');
  return { [credentialEnv]: credential, EULER_PROVIDER_BINDING: JSON.stringify({
    provider, model, baseUrl, authNamespace, credentialEnv, credentialSha256: sha256(credential),
  }) };
}
