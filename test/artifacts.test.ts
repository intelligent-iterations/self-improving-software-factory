import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setup } from './fixtures.js';

test('artifact collection preserves bounded ordered bytes and verifies the final digest', () => {
  const s = setup(), collector = s.store.artifactCollector('browser-proof');
  try {
    const data = Buffer.from('real retained artifact bytes');
    const hash = createHash('sha256').update(data).digest('hex');
    collector.append('browser.mp4', 0, data.subarray(0, 10).toString('base64'), false, '');
    assert.throws(() => collector.append('browser.mp4', 0, data.toString('base64'), false, ''), /order/);
    const item = collector.append('browser.mp4', 10, data.subarray(10).toString('base64'), true, hash)!;
    assert.deepEqual(readFileSync(join(s.store.root, item.relativeFile)), data);
    assert.equal(statSync(join(s.store.root, item.relativeFile)).mode & 0o077, 0);
    assert.throws(() => collector.append('../escape', 0, data.toString('base64'), true, hash), /Invalid artifact/);
    assert.equal(collector.completed().length, 1);
  } finally { collector.close(); s.cleanup(); }
});
test('an incorrect artifact digest never creates a completed evidence file', () => {
  const s = setup(), collector = s.store.artifactCollector('bad-proof');
  try {
    assert.throws(() => collector.append('screenshot-1.png', 0, Buffer.from('bytes').toString('base64'), true, '0'.repeat(64)), /digest mismatch/);
    assert.equal(collector.completed().length, 0);
  } finally { collector.close(); s.cleanup(); }
});
