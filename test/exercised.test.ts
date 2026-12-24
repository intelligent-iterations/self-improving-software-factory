import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exercised } from '../src/factory.js';

test('the pull request says what the verifier really ran, and says so when that was nothing', () => {
  assert.equal(exercised({ exercised: [{ command: 'node cli.mjs\n--help', observed: 'printed `usage`' }], limitations: ['No Docker here'] }),
    '- `node cli.mjs --help`: printed  usage\n- Not checked: No Docker here');
  for (const value of [{}, { exercised: [] }, { exercised: 'yes' }, { exercised: [null, { command: '' }] }])
    assert.match(exercised(value), /Nothing beyond the configured checks/);
});
