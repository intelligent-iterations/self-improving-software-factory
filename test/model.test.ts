import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { codexSubscription, openModel } from '../src/model.js';
import { setup, withKey } from './fixtures.js';

test('subscription gateway keeps account credentials outside request bodies and applies request/byte limits', async () => {
  const s = setup();
  try {
    const auth = join(s.root, 'auth.json');
    writeFileSync(auth, JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'fixture-access-value', account_id: 'fixture-account' } }), { mode: 0o600 });
    let calls = 0;
    const fetcher: typeof fetch = async (url, init) => {
      calls++; assert.equal(String(url), 'https://chatgpt.com/backend-api/codex/responses');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-access-value');
      assert.doesNotMatch(String(init?.body), /fixture-access-value|fixture-account|max_output_tokens/);
      const response = { status: 'completed', output: [], usage: { input_tokens: 100, output_tokens: 10 } };
      // The live subscription transport can omit Content-Type; the protocol
      // still requires a valid completed SSE response.
      return new Response(new TextEncoder().encode('data: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n'));
    };
    const session = codexSubscription({ ...s.config.model, auth: 'codex', codexAuthFile: auth, maxRequestsPerStage: 1 }, AbortSignal.timeout(10000), fetcher);
    const request = { model: s.config.model.name, instructions: 'Return a result', input: [{ role: 'user', content: 'hello' }], stream: true, store: false };
    await session.respond(request);
    await assert.rejects(session.respond(request), /request limit/);
    assert.equal(calls, 1); assert.equal(session.snapshot().billingMode, 'chatgpt_subscription'); assert.equal(session.snapshot().usageComplete, true);
    assert.doesNotMatch(JSON.stringify(session.snapshot()), /fixture-access-value|fixture-account/);
  } finally { s.cleanup(); }
});
test('subscription mode refuses a requested output-token guarantee instead of silently dropping it', async () => {
  const s = setup();
  try {
    const auth = join(s.root, 'auth.json');
    writeFileSync(auth, JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'fixture-access-value', account_id: 'fixture-account' } }), { mode: 0o600 });
    const session = codexSubscription({ ...s.config.model, auth: 'codex', codexAuthFile: auth }, AbortSignal.timeout(10000), async () => { throw Error('No upstream call is allowed'); });
    await assert.rejects(session.respond({ model: s.config.model.name, input: [], stream: true, max_output_tokens: 100 }), /cannot guarantee/);
  } finally { s.cleanup(); }
});
test('API gateway rejects separately billed provider tools before contacting the provider', () => withKey(async () => {
  const s = setup(); let calls = 0;
  try {
    const session = openModel(s.config.model, AbortSignal.timeout(10000), async () => { calls++; throw Error('No upstream call is allowed'); });
    await assert.rejects(session.respond({ model: s.config.model.name, input: [], tools: [{ type: 'web_search' }] }), /worker-local function tools/);
    assert.equal(calls, 0);
  } finally { s.cleanup(); }
}));
