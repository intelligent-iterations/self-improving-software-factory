import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { copySource } from '../scripts/copy-source.mjs';

test('standalone source copy excludes nested environment files, keys, state and symlinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-copy-test-'));
  const source = join(root, 'source'), destination = join(root, 'destination');
  const blocked = ['.env', '.env.local', 'src/.env.production', 'private.key', 'src/private.pem', 'cert.pfx', 'cert.p12',
    '.git/config', 'personal.config.json', 'config.json', 'task.json', '.factory/evidence.json', '.factory-personal/evidence.json'];
  try {
    for (const path of [...blocked, 'src/environment.ts', 'config.example.json', 'scripts/copy-source.mjs']) {
      mkdirSync(dirname(join(source, path)), { recursive: true }); writeFileSync(join(source, path), 'harmless sentinel');
    }
    writeFileSync(join(root, 'outside'), 'private canary'); symlinkSync(join(root, 'outside'), join(source, 'linked-source'));
    copySource(source, destination);
    for (const path of [...blocked, 'linked-source']) assert.equal(existsSync(join(destination, path)), false, path);
    assert.equal(readFileSync(join(destination, 'src/environment.ts'), 'utf8'), 'harmless sentinel');
    assert.ok(existsSync(join(destination, 'config.example.json')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
