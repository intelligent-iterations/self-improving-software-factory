import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safePath, changeSet } from '../src/contracts.ts';

test('credential environment filenames are rejected at any depth', () => {
  for (const path of ['.env', '.env.local', '.env.production', 'src/.env.development', 'src/.env.local/token.txt']) {
    assert.equal(safePath(path), false, `must reject ${path}`);
    assert.throws(() => changeSet({ [path]: 'harmless regression sentinel' }), /Unsafe path/);
  }
});
test('ordinary source and environment-related source names remain valid', () => {
  for (const path of ['src/config.ts', 'src/environment.ts', 'test/path-security.test.mjs', 'config.example.json', 'AGENTS.md']) {
    assert.equal(safePath(path), true, `must allow ${path}`);
    assert.deepEqual(changeSet({ [path]: 'ordinary source' }), { [path]: 'ordinary source' });
  }
});
test('existing traversal, repository and key exclusions remain enforced', () => {
  for (const path of ['../outside', '/absolute', 'src/../outside', '.git/config', 'src/key.pem', 'private.key']) {
    assert.equal(safePath(path), false, `must reject ${path}`);
  }
});
