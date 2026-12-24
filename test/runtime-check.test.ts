import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runtimeProblems } from '../src/cli.js';

test('the runtime check names every missing tool and how to fix it', () => {
  assert.deepEqual(runtimeProblems({ cli: true, daemon: true, tofu: true }), []);
  const nothing = runtimeProblems({ cli: false, daemon: false, tofu: false }).join('\n');
  assert.match(nothing, /Install Docker/); assert.match(nothing, /Install OpenTofu/); assert.doesNotMatch(nothing, /docker\.sock/);
  assert.match(runtimeProblems({ cli: true, daemon: false, tofu: true }).join(), /standard socket.*sudo ln -sf/s);
});
