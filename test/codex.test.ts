import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { validateRuntimeConfig } from '../src/config.js';
import { codexCli, CODEX_FILES, CODEX_VERSION } from '../src/codex-cli.js';
import { openModel } from '../src/model.js';
import { ContainerStages } from '../src/runner.js';
import { Store, digest } from '../src/store.js';
import { dockerFixture } from './docker-fixtures.js';
import { withKey } from './fixtures.js';
import type { StageInput } from '../src/contracts.js';

const real = process.env.FACTORY_REAL_CODEX === '1';
/** Stands in for the CLI so the normal suite needs no download. The real binary runs with npm run test:codex. */
const STAND_IN = `#!/usr/bin/env node
const fs = require('node:fs');
(async () => {
  const config = fs.readFileSync(process.env.CODEX_HOME + '/config.toml', 'utf8');
  const origin = config.match(/base_url = "(.*)\\/v1"/)[1], emit = value => console.log(JSON.stringify(value));
  let prompt = ''; for await (const chunk of process.stdin) prompt += chunk;
  if (Object.keys(process.env).some(name => /KEY|TOKEN|FACTORY/.test(name))) throw Error('Credential reached the agent');
  const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] }];
  for (let turn = 1; ; turn++) {
    const response = await fetch(origin + '/v1/responses', { method: 'POST', body: JSON.stringify({ model: config.match(/^model = "(.*)"/m)[1], input, stream: true, store: false, client_metadata: { private: 'x' } }) });
    if (!response.ok) { emit({ type: 'turn.failed', error: { message: 'HTTP ' + response.status } }); process.exit(1); }
    const output = JSON.parse((await response.text()).match(/data: (.*)/)[1]).response.output[0]; input.push(output);
    if (output.type === 'message') { emit({ type: 'item.completed', item: { id: 'i' + turn, type: 'agent_message', text: output.content[0].text } }); break; }
    const shell = output.input.match(/cmd: ("(?:[^"\\\\]|\\\\.)*")/);
    if (shell) {
      const command = JSON.parse(shell[1]), text = require('node:child_process').execFileSync('/bin/sh', ['-c', command]).toString();
      emit({ type: 'item.completed', item: { id: 'i' + turn, type: 'command_execution', command, aggregated_output: text, exit_code: 0, status: 'completed' } });
    } else {
      const reply = await (await fetch(origin + '/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_checks', arguments: {} } }) })).json();
      emit({ type: 'item.completed', item: { id: 'i' + turn, type: 'mcp_tool_call', server: 'factory', tool: 'run_checks', arguments: {}, result: reply.result, status: 'completed' } });
    }
    input.push({ type: 'custom_tool_call_output', call_id: output.call_id, output: 'done' });
  }
  emit({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
})().catch(error => { console.error(error.message); process.exit(1); });
`;
const shell = (command: string) => ({ type: 'custom_tool_call', id: 'x', call_id: 'c' + Math.random(), namespace: 'functions', name: 'exec', status: 'completed',
  input: `const r = await tools.exec_command({cmd: ${JSON.stringify(command)}}); text(r.output);` });
const runChecks = () => ({ type: 'custom_tool_call', id: 'x', call_id: 'c' + Math.random(), namespace: 'functions', name: 'exec', status: 'completed',
  input: 'const r = await tools.mcp__factory__run_checks({}); text(JSON.stringify(r));' });
const say = (text: string) => ({ type: 'message', id: 'm', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });

async function stage(turns: unknown[], change: Partial<StageInput> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'factory-codex-test-'));
  const example = JSON.parse(readFileSync(new URL('../audit.example.json', import.meta.url), 'utf8'));
  const config = validateRuntimeConfig({ ...example, agent: 'codex', stateDirectory: join(root, 'state') });
  let codexDirectory = join(root, 'codex');
  if (real) codexDirectory = await codexCli(process.env.FACTORY_CODEX_CACHE ?? join(tmpdir(), 'factory-codex-cache'), AbortSignal.timeout(300000));
  else for (const file of CODEX_FILES) {
    const path = join(codexDirectory, file); mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file === 'bin/codex' ? STAND_IN : JSON.stringify({ version: CODEX_VERSION })); chmodSync(path, 0o755);
  }
  const store = new Store(config.stateDirectory), requests: Array<Record<string, unknown>> = [];
  const target = dockerFixture(() => ({}));
  const modelFetch: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/input_tokens')) return Response.json({ object: 'response.input_tokens', input_tokens: 100 });
    requests.push(JSON.parse(String(init?.body)));
    const item = turns[requests.length - 1] ?? say('{"summary":"unexpected extra turn"}');
    const response = { id: 'r', object: 'response', status: 'completed', model: config.model.name, output: [item],
      usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
    // Codex acts on the item event; the stand-in reads the completed response. Order the frames for both.
    const completed = { type: 'response.completed', response };
    const frames = real ? [{ type: 'response.output_item.done', output_index: 0, item }, completed] : [completed];
    return new Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  };
  const input: StageInput = { runId: 'codex-fixture', stage: 'implementation', instructions: 'Factory "rules"\nline two', instructionsDigest: digest('i'),
    configurationDigest: digest(JSON.stringify(config)), context: { task: 'Add a file' },
    files: { 'src/a.mjs': 'export const a = 1;\n', 'src/old.mjs': '', 'package.json': '{"type":"module"}', 'test/a.test.mjs': 'import "../src/a.mjs";\n' },
    writablePaths: ['src'], checks: [{ command: process.execPath, args: ['--test'], timeoutSeconds: 30 }], ...change };
  const run = withKey(() => new ContainerStages(config, store, { dockerTarget: target.dependencies.dockerTarget, modelFetch, codexDirectory })
    .execute(input, AbortSignal.timeout(60000)));
  return { run, requests, target, store, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('Codex works with its own shell while the factory keeps authority over files and checks', async () => {
  const s = await stage([
    shell('echo "export const b = 2;" > src/b.mjs; echo "export const a = 3;" > src/a.mjs; echo broken > package.json; rm test/a.test.mjs src/old.mjs; echo stray > stray.txt'),
    runChecks(), say('{"summary":"Added b"}')]);
  try {
    const record = await s.run, { output } = record;
    assert.equal(output.value.summary, 'Added b');
    assert.deepEqual(output.changes, { 'src/a.mjs': 'export const a = 3;\n', 'src/b.mjs': 'export const b = 2;\n', 'src/old.mjs': null });
    assert.equal(output.checks.length, 1); assert.equal(output.checks[0]!.exitCode, 0);
    const kinds = output.events.map(event => event.type);
    for (const kind of ['agent_started', 'tool_call', 'tool_result', 'protected_files_restored', 'assistant']) assert.ok(kinds.includes(kind), kind);
    assert.equal(s.requests.length, 3); assert.ok(s.requests.every(request => !('client_metadata' in request)));
    if (real) assert.match(JSON.stringify(s.requests[0]!.input), /Factory \\"rules\\"\\nline two/);
    assert.equal(s.target.closed(), 1);
  } finally { s.cleanup(); }
});
test('a reviewing Codex cannot change any file', async () => {
  const s = await stage([shell('echo changed > src/a.mjs; echo new > src/new.mjs'), say('{"verdict":"approve","summary":"ok","findings":[]}')], { stage: 'review', writablePaths: [] });
  try {
    const { output } = await s.run;
    assert.deepEqual(output.changes, {});
  } finally { s.cleanup(); }
});
test('a Codex run without a JSON result fails and keeps its trace', async () => {
  const s = await stage([say('All done!')]);
  try {
    await assert.rejects(s.run, /./);
    const failure = s.store.readEvidence<{ events: Array<{ type: string; error?: string }> }>('codex-fixture-implementation-failure');
    assert.ok(failure?.events.some(event => event.type === 'worker_error' && /must be a JSON object/.test(String(event.error))));
  } finally { s.cleanup(); }
});
test('Codex model requests may only carry worker-local tools', () => withKey(async () => {
  const example = JSON.parse(readFileSync(new URL('../audit.example.json', import.meta.url), 'utf8'));
  let calls = 0;
  const model = openModel(example.model, AbortSignal.timeout(5000), async () => { calls++; throw Error('must not be reached'); }, 'codex');
  const nested = (tools: unknown) => ({ model: example.model.name, input: [{ type: 'additional_tools', role: 'developer', tools }] });
  for (const request of [nested([{ type: 'web_search' }]), nested([{ type: 'namespace', name: 'x', tools: [{ type: 'code_interpreter' }] }]),
    { model: example.model.name, input: 'x', tools: [{ type: 'mcp', server_url: 'https://example.com' }] }])
    await assert.rejects(async () => model.respond(request), /Only worker-local tools/);
  assert.equal(calls, 0);
}));
test('an expired key is named in the error, without the provider response or the key', () => withKey(async () => {
  const example = JSON.parse(readFileSync(new URL('../audit.example.json', import.meta.url), 'utf8'));
  const model = openModel(example.model, AbortSignal.timeout(5000),
    async () => Response.json({ error: { code: 'expired_secret_key', message: 'private detail' } }, { status: 401 }), 'codex');
  await assert.rejects(async () => model.respond({ model: example.model.name, input: 'x' }),
    { message: 'OpenAI refused the model request (HTTP 401, expired_secret_key)' });
}));
test('a Codex download that does not match its pinned hash is not installed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-codex-download-'));
  try {
    await assert.rejects(codexCli(root, AbortSignal.timeout(5000), { arch: 'x64', fetch: async () => new Response('not codex') }), /pinned hash/);
    assert.equal(existsSync(join(root, 'codex-cli', `${CODEX_VERSION}-x64`)), false);
    await assert.rejects(codexCli(root, AbortSignal.timeout(5000), { arch: 'riscv64' }), /x64 and arm64/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('Codex needs the Docker backend and enough memory; older configurations keep the built-in agent', () => {
  const docker = JSON.parse(readFileSync(new URL('../audit.example.json', import.meta.url), 'utf8'));
  assert.equal(validateRuntimeConfig(docker).agent, 'built-in');
  assert.throws(() => validateRuntimeConfig({ ...docker, agent: 'codex', docker: { ...docker.docker, memoryMiB: 512 } }), /at least 1536/);
  assert.throws(() => validateRuntimeConfig({ ...docker, agent: 'other' }), /agent: use/);
});
