import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { validateConfig, validateRuntimeConfig } from '../src/config.js';
import { changeSet, safePath, type Changes } from '../src/contracts.js';
import { changed } from '../src/factory.js';
import { GitHub } from '../src/github.js';
import { applyChanges, Repository } from '../src/repository.js';
import { CODEX_FILES } from '../src/codex-cli.js';
import { ContainerStages } from '../src/runner.js';
import { Store, digest } from '../src/store.js';
import { dockerFixture } from './docker-fixtures.js';
import { gitRepository, withKey } from './fixtures.js';

const read = (name: string) => JSON.parse(readFileSync(new URL('../' + name, import.meta.url), 'utf8'));
const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 0xff]);
function cache(url: string) {
  const root = mkdtempSync(join(tmpdir(), 'factory-repository-test-'));
  return { root, repository: new Repository(join(root, 'repository.git'), url, () => ''), out: (name: string) => { const path = join(root, name); mkdirSync(path); return path; },
    cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
test('a stage gets the whole repository: thousands of files, any type, any name', async () => {
  const many = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`packages/p${i % 50}/file-${i}.ts`, `export const v${i} = ${i};\n`]));
  const origin = gitRepository({ ...many, 'big.json': 'x'.repeat(3_000_000), 'logo.png': image, 'app/[id]/my page (new).tsx': 'ok', 'run.sh': '#!/bin/sh\n',
    '.env': 'SECRET=1', '.env.example': 'SECRET=', 'certs/server.key': 'private' }, { 'latest': 'packages/p1' });
  const s = cache(origin.directory);
  try {
    const all = s.out('all'); await s.repository.checkout(origin.commit, all, ['.']);
    assert.equal(readFileSync(join(all, 'packages/p49/file-2999.ts'), 'utf8'), 'export const v2999 = 2999;\n');
    assert.equal(statSync(join(all, 'big.json')).size, 3_000_000); assert.deepEqual(readFileSync(join(all, 'logo.png')), image);
    assert.ok(existsSync(join(all, 'app/[id]/my page (new).tsx'))); assert.ok(statSync(join(all, 'run.sh')).mode & 0o100);
    assert.ok(lstatSync(join(all, 'latest')).isSymbolicLink()); assert.equal(readlinkSync(join(all, 'latest')), 'packages/p1');
    assert.ok(existsSync(join(all, '.env.example'))); assert.ok(!existsSync(join(all, '.env'))); assert.ok(!existsSync(join(all, 'certs/server.key')));
    const part = s.out('part'); await s.repository.checkout(origin.commit, part, ['packages/p1']);
    assert.ok(existsSync(join(part, 'packages/p1'))); assert.ok(!existsSync(join(part, 'packages/p2')));
  } finally { s.cleanup(); }
});
test('the diff a reviewer sees covers edits, new files, binaries and deletions', async () => {
  const origin = gitRepository({ 'src/a.js': 'one\n', 'src/old.js': 'gone\n', 'src/tool.sh': 'echo 1\n' }), s = cache(origin.directory);
  try {
    const { diff } = await s.repository.propose(origin.commit, { 'src/a.js': 'two\n', 'src/old.js': null, 'src/new.js': 'new\n', 'src/logo.png': { base64: image.toString('base64') } });
    for (const part of [/-one\n\+two/, /deleted file mode 100644/, /new file mode 100644/, /Binary files .*logo\.png/]) assert.match(diff, part);
    assert.deepEqual(await s.repository.modes(origin.commit, ['src/tool.sh', 'src/none.js']), { 'src/tool.sh': '100755' });
    assert.match((await s.repository.propose(origin.commit, { 'src/a.js': 'y\n'.repeat(200000) })).diff, /is cut here\. Read the changed files/);
  } finally { s.cleanup(); }
});
test('an agent can delete, add and replace files of any type, and later stages see exactly that', () => withKey(async () => {
  const origin = gitRepository({ 'src/a.txt': 'one', 'src/old.txt': 'old', 'src/logo.png': image, 'keep.txt': 'keep' }), s = cache(origin.directory);
  try {
    const config = validateRuntimeConfig({ ...read('audit.example.json'), stateDirectory: join(s.root, 'state') });
    const changes: Changes = { 'src/a.txt': 'two', 'src/old.txt': null, 'src/new.bin': { base64: image.toString('base64') } };
    const target = dockerFixture(() => ({ passed: true, summary: 'ok', limitations: [] }));
    const code = `const fs=require('fs'),h=f=>fs.readFileSync(f);process.exit(h('src/a.txt')+''==='two'&&!fs.existsSync('src/old.txt')&&h('src/new.bin').equals(h('src/logo.png'))&&fs.existsSync('keep.txt')?0:1)`;
    const record = await new ContainerStages(config, new Store(config.stateDirectory), { ...target.dependencies, checkout: (commit, directory) => s.repository.checkout(commit, directory, ['.']) })
      .execute({ runId: 'changes', stage: 'verification', instructions: 'x', instructionsDigest: digest('x'), configurationDigest: digest('c'), context: {},
        commit: origin.commit, files: changes, writablePaths: [], checks: [{ command: process.execPath, args: ['-e', code], timeoutSeconds: 20 }] }, AbortSignal.timeout(30000));
    assert.deepEqual(record.output.checks.map(check => [check.exitCode, check.runBy]), [[0, undefined], [0, 'coordinator']]);
    assert.deepEqual(record.output.changes, {});
  } finally { s.cleanup(); }
}));
test('changes cannot leave the writable paths, hold credentials or write through a link', () => {
  assert.deepEqual(changed({ 'src/a.js': null }, ['src']), { 'src/a.js': null });
  assert.throws(() => changed({ 'package.json': null }, ['src']), /unauthorized path/);
  for (const path of ['../x', '/etc/passwd', 'src/../../x', '.git/config', 'src/.GIT/hooks/x', '.env', 'src/.env.local', 'a.pem', 'a\\b', 'a\nb', '__proto__', '']) assert.ok(!safePath(path), path);
  for (const path of ['app/[id]/page.tsx', 'my file.md', 'docs/été.md', 'c++/a+b.h', '.env.example']) assert.ok(safePath(path), path);
  assert.throws(() => changeSet({ 'src/a': { base64: '***' } }), /Unsupported content/); assert.throws(() => changeSet({ 'src/a': 5 }), /Unsupported content/);
  const root = mkdtempSync(join(tmpdir(), 'factory-link-test-'));
  try {
    mkdirSync(join(root, 'w')); mkdirSync(join(root, 'outside')); symlinkSync(join(root, 'outside'), join(root, 'w/src'));
    for (const content of ['pwned', null]) assert.throws(() => applyChanges(join(root, 'w'), { 'src/x': content }), /through a link/);
    assert.ok(!existsSync(join(root, 'outside/x')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('a pull request can delete files and carry binaries', async () => {
  const config = validateConfig({ ...read('config.example.json'), repository: 'example/project' }), sent: Record<string, any> = {};
  const api = new GitHub(config, async (url, init) => {
    const path = new URL(String(url)).pathname.split('/repos/example/project')[1]!; if (init?.body) sent[path] = JSON.parse(String(init.body));
    if (path === '/git/blobs') return Response.json({ sha: 'e'.repeat(40) });
    if (path === '/git/trees') return Response.json({ sha: 'd'.repeat(40) });
    if (path === '/pulls' && init?.method === 'GET') return Response.json([]);
    if (path.startsWith('/git/ref/heads/')) return new Response(null, { status: 404 });
    if (path === '/git/commits') return Response.json({ sha: 'c'.repeat(40) });
    return Response.json(path === '/pulls' ? { number: 7, html_url: 'https://github.com/example/project/pull/7' } : { ref: 'x' });
  }, () => 'fixture');
  const base = { commit: 'a'.repeat(40), tree: 'b'.repeat(40), files: {} }, changes: Changes = { 'src/old.js': null, 'src/logo.png': { base64: image.toString('base64') } };
  await assert.rejects(api.publish({ ...base, reviewedTree: 'f'.repeat(40) }, changes, 'factory/one', 'Tidy', 'Body'), /different tree/); assert.equal(sent['/git/commits'], undefined);
  await api.publish({ ...base, reviewedTree: 'd'.repeat(40) }, changes, 'factory/one', 'Tidy', 'Body');
  assert.deepEqual(sent['/git/trees'].tree, [{ path: 'src/old.js', mode: '100644', type: 'blob', sha: null }, { path: 'src/logo.png', mode: '100644', type: 'blob', sha: 'e'.repeat(40) }]);
  assert.deepEqual(sent['/git/blobs'], { content: image.toString('base64'), encoding: 'base64' });
});

test('every published change is visible to the reviewer', async () => {
  const origin = gitRepository({ 'src/app.js': 'broken\n', 'src/certs/a.pem': 'x', 'src/dir/a.js': '1\n', 'src/dir/b.js': '1\n' }), s = cache(origin.directory);
  const propose = (changes: Changes) => s.repository.propose(origin.commit, changes);
  try {
    for (const path of ['src/git~1/config', 'src/.g\u200cit/config']) await assert.rejects(propose({ [path]: 'x' }), /cannot represent|failed/, path);
    for (const path of ['src/certs', 'src/none.js']) await assert.rejects(propose({ [path]: null }), /not a file in the base/);
    for (const path of ['src/App.js', 'SRC/new.js', 'src/app.j\u017f']) await assert.rejects(propose({ [path]: 'good\n' }), /only in case/);
    assert.match((await propose({ 'src/App.js': 'good\n', 'src/app.js': null })).diff, /good/);
    assert.doesNotMatch((await propose({ 'src/dir/a.js': '1\n', 'src/dir/b.js': '2\n' })).diff, /dir\/a\.js/);
    const many = Object.fromEntries(Array.from({ length: 601 }, (_, i) => [`src/n${i}.js`, 'x'.repeat(400)]));
    assert.match((await propose(many)).diff, /and 101 more files/);
    assert.match((await propose({ 'src/evil.js': { base64: Buffer.from('//\0\nsteal()\n').toString('base64') } })).diff, /\+steal\(\)/);
    assert.match((await propose({ 'src/logo.png': { base64: image.toString('base64') } })).diff, /Binary files, not shown: src\/logo\.png/);
    const { diff, tree } = await propose({ 'src/dir/a.js': null, 'src/dir/b.js': null, 'src/dir': 'now a file\n' });
    assert.match(diff, /now a file/); assert.match(tree, /^[a-f0-9]{40}$/);
    const out = s.out('swap'); await s.repository.checkout(origin.commit, out, ['.']);
    applyChanges(out, { 'src/dir': 'now a file\n', 'src/dir/a.js': null, 'src/dir/b.js': null }); assert.equal(readFileSync(join(out, 'src/dir'), 'utf8'), 'now a file\n');
  } finally { s.cleanup(); }
});
test('repository attributes cannot rewrite the checkout', async () => {
  const origin = gitRepository({ 'a.txt': 'one\ntwo $Id$\n' }), s = cache(origin.directory);
  const hostile = gitRepository({ '.gitattributes': '* text eol=crlf ident\n', 'a.txt': 'one\ntwo $Id$\n', '.ENV': 'SECRET', 'server.PEM': 'k' }), h = cache(hostile.directory);
  try {
    const out = h.out('w'); await h.repository.checkout(hostile.commit, out, ['.']);
    assert.equal(readFileSync(join(out, 'a.txt'), 'utf8'), 'one\ntwo $Id$\n'); assert.ok(!existsSync(join(out, '.ENV'))); assert.ok(!existsSync(join(out, 'server.PEM')));
  } finally { s.cleanup(); h.cleanup(); }
});
test('a repository link named like the Codex folder cannot overwrite a host file', () => withKey(async () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-codex-link-test-')), victim = join(root, 'victim'), codex = join(root, 'codex');
  try {
    mkdirSync(victim); for (const file of CODEX_FILES) { mkdirSync(dirname(join(codex, file)), { recursive: true }); writeFileSync(join(codex, file), 'codex'); }
    const config = validateRuntimeConfig({ ...read('audit.example.json'), agent: 'codex', stateDirectory: join(root, 'state') }), target = dockerFixture(() => ({}));
    await assert.rejects(new ContainerStages(config, new Store(config.stateDirectory), { ...target.dependencies, codexDirectory: codex,
      checkout: async (_commit, directory) => { symlinkSync(victim, join(directory, '.factory-codex')); } })
      .execute({ runId: 'link', stage: 'review', instructions: 'x', instructionsDigest: digest('x'), configurationDigest: digest('c'), context: {}, commit: 'a'.repeat(40), files: {}, writablePaths: [], checks: [] }, AbortSignal.timeout(20000)));
    assert.deepEqual(readdirSync(victim), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
}));
