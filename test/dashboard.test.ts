import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { dashboard } from '../src/dashboard.js';
import { setup, withKey, runFixture } from './fixtures.js';

test('dashboard JavaScript parses and untrusted task text cannot break out of its JSON script', () => withKey(async () => {
  const s = setup();
  try {
    await runFixture(s); const run = s.store.runs()[0]!;
    run.task.title = '</script><script>untrusted()</script>'; s.store.saveRun(run);
    const html = readFileSync(dashboard(s.store), 'utf8');
    assert.doesNotMatch(html, /<script>untrusted/);
    const script = html.split('<script>')[1]!.split('</script>')[0]!;
    assert.doesNotThrow(() => new Script(script));
  } finally { s.cleanup(); }
}));
