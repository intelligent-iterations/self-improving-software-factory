import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { serveEvidence } from '../src/evidence.js';
import { setup } from './fixtures.js';

test('private evidence service supports video ranges and cannot serve credentials or symlink targets', async () => {
  const s = setup(), collector = s.store.artifactCollector('browser-proof');
  const content = Buffer.from('captured browser evidence');
  collector.append('browser.mp4', 0, content.toString('base64'), true, createHash('sha256').update(content).digest('hex'));
  const service = await serveEvidence(s.store, '127.0.0.1', 0);
  const origin = 'http://127.0.0.1:' + (service.server.address() as { port: number }).port;
  try {
    const response = await fetch(origin + '/artifacts/browser-proof/browser.mp4', { headers: { range: 'bytes=0-7' } });
    assert.equal(response.status, 206); assert.equal(await response.text(), content.subarray(0, 8).toString());
    assert.equal((await fetch(origin + '/runs/secret.json')).status, 404);
    symlinkSync(s.config.fleet!.credentialFile, join(s.store.root, 'artifacts/browser-proof/screenshot-1.png'));
    assert.equal((await fetch(origin + '/artifacts/browser-proof/screenshot-1.png')).status, 404);
  } finally { await service.close(); collector.close(); s.cleanup(); }
});
