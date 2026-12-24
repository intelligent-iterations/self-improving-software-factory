import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateConfig } from '../src/config.js';
import { privateRead } from '../src/store.js';
import { setup } from './fixtures.js';

test('setup errors are collected and name the fields to fix', () => {
  const example = JSON.parse(readFileSync(new URL('../config.fleet.example.json', import.meta.url), 'utf8'));
  assert.throws(() => validateConfig(example), error => {
    const message = String(error); return message.includes('repository:') && message.includes('fleet.credentialFile:') && message.includes('fleet.gatewayAddress:');
  });
});
test('instruction authority cannot overlap the implementation grants', () => {
  const s = setup();
  try { assert.throws(() => validateConfig({ ...s.config, writablePaths: ['.agents'] }), /exclude instructionPaths/); }
  finally { s.cleanup(); }
});
test('credentials require private regular files and refuse symlinks', () => {
  const s = setup();
  try {
    const key = join(s.root, 'another-key'); writeFileSync(key, 'test-private-value', { mode: 0o600 });
    assert.equal(privateRead(key), 'test-private-value'); chmodSync(key, 0o644);
    assert.throws(() => privateRead(key), /private file/);
    symlinkSync(key, key + '-link'); assert.throws(() => privateRead(key + '-link'));
  } finally { s.cleanup(); }
});
