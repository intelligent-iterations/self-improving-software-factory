import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitHub } from '../src/github.js';
import { setup, snapshot } from './fixtures.js';

test('publication creates a focused tree and PR through the real GitHub adapter', async () => {
  const s = setup();
  const calls: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.split('/repos/example/project')[1]!;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ method: init!.method!, path, body });
    if (path === '/git/trees') return Response.json({ sha: 'd'.repeat(40) });
    if (path === '/pulls' && init?.method === 'GET') return Response.json([]);
    if (path.startsWith('/git/ref/heads/')) return new Response(null, { status: 404 });
    if (path === '/git/commits') return Response.json({ sha: 'c'.repeat(40) });
    if (path === '/git/refs') return Response.json({ ref: body.ref });
    if (path === '/pulls') return Response.json({ number: 7, html_url: 'https://github.com/example/project/pull/7' });
    throw Error('Unexpected request ' + path);
  };
  try {
    const api = new GitHub(s.config, fetcher, () => 'fixture-github-key');
    const result = await api.publish({ ...snapshot, modes: { 'src/cart.mjs': '100755' } }, { 'src/cart.mjs': 'fixed' }, 'factory/one', 'Fix totals', 'Closes #42.');
    assert.equal(result.number, 7);
    assert.deepEqual(calls[0]!.body.tree, [{ path: 'src/cart.mjs', mode: '100755', type: 'blob', content: 'fixed' }]);
    assert.ok(calls.every(c => c.body.force === undefined));
    assert.match(String(calls.at(-1)!.body.body), /Factory proposal: factory\/one/);
  } finally { s.cleanup(); }
});
test('an existing marked PR is rejected if its head differs from the verified tree', async () => {
  const s = setup();
  const fetcher: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/git/trees')) return Response.json({ sha: 'd'.repeat(40) });
    if (path.endsWith('/pulls')) return Response.json([{ number: 7, state: 'open', body: 'Factory proposal: factory/one', base: { ref: s.config.baseBranch }, head: { sha: 'c'.repeat(40) } }]);
    if (path.includes('/git/commits/')) return Response.json({ tree: { sha: 'e'.repeat(40) }, parents: [{ sha: snapshot.commit }], message: 'Factory proposal: factory/one' });
    throw Error('Unexpected write or request ' + String(init?.method));
  };
  try { await assert.rejects(new GitHub(s.config, fetcher, () => 'fixture-key').publish(snapshot, { 'src/cart.mjs': 'fixed' }, 'factory/one', 'Fix totals', 'Body'), /does not match/); }
  finally { s.cleanup(); }
});
test('review collection retains human corrections, bot context and reactions with source identities', async () => {
  const s = setup();
  const fetcher: typeof fetch = async url => {
    const path = new URL(String(url)).pathname;
    return Response.json(path.endsWith('/reviews') ? [{ id: 10, body: 'Prefer integration coverage for this path.', state: 'CHANGES_REQUESTED',
      user: { login: 'maintainer', type: 'User' }, html_url: 'https://github.com/example/project/pull/7#review-10', reactions: { '+1': 2 }, commit_id: 'c'.repeat(40) }] : []);
  };
  try {
    const feedback = await new GitHub(s.config, fetcher, () => 'fixture-key').feedback(7);
    assert.equal(feedback[0]!.actor, 'human'); assert.equal(feedback[0]!.reactions['+1'], 2);
    assert.equal(feedback[0]!.id, 'review-10'); assert.equal(feedback[0]!.commit, 'c'.repeat(40));
  } finally { s.cleanup(); }
});
