import { chmodSync, symlinkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { validateConfig } from '../src/config.js';
import { Repository } from '../src/repository.js';
import type { Changes, Files, Snapshot, Stage } from '../src/contracts.js';
import { Store } from '../src/store.js';
import { ContainerStages } from '../src/runner.js';
import { GitHub } from '../src/github.js';
import { Factory } from '../src/factory.js';
import { dashboard } from '../src/dashboard.js';

export const skill = '.agents/skills/testing/SKILL.md';
export const workspace: Files = { [skill]: '# Testing\nRead the tests; use node --test.\n', 'src/cart.mjs': 'export const cartTotal = items => items.reduce((sum,item) => sum + item.priceCents,0);\n',
  'test/cart.test.mjs': 'import {test} from "node:test";import assert from "node:assert/strict";import {cartTotal} from "../src/cart.mjs";test("quantity",()=>assert.equal(cartTotal([{priceCents:200,quantity:3}]),600));\n',
  'package.json': '{"type":"module"}' };
/** A real Git repository to check out. Files named *.sh are executable; links maps a path to its target. */
export function gitRepository(files: Record<string, string | Buffer>, links: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'factory-git-fixture-'));
  process.on('exit', () => rmSync(directory, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', directory, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true }); writeFileSync(join(directory, path), content);
    if (path.endsWith('.sh')) chmodSync(join(directory, path), 0o755);
  }
  for (const [path, target] of Object.entries(links)) symlinkSync(target, join(directory, path));
  git('init', '--quiet'); git('add', '--force', '--all'); git('commit', '--quiet', '-m', 'Fixture');
  return { directory, commit: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}') };
}
const origin = gitRepository(workspace);
export const snapshot: Snapshot = { commit: origin.commit, tree: origin.tree, files: workspace };
export function setup(options: { failingScore?: boolean; badFix?: boolean; requestSpec?: boolean; needsInfo?: boolean; badEvidence?: boolean; unauthorizedEdit?: boolean; failImplementation?: boolean; delayedAudit?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'factory-test-'));
  const credential = join(root, 'fleet-key'); writeFileSync(credential, 'test-fleet-key-not-a-real-credential', { mode: 0o600 });
  const credentialRoot = join(root, 'credentials'); mkdirSync(credentialRoot, { mode: 0o700 });
  const example = JSON.parse(readFileSync(new URL('../config.fleet.example.json', import.meta.url), 'utf8'));
  const config = validateConfig({ ...example, repository: 'example/project', stateDirectory: join(root, 'state'),
    fleet: { ...example.fleet, credentialFile: credential, gatewayAddress: '127.0.0.1', pollSeconds: 1,
      gatewayCredential: { capability: 'factory-credentials', guestDirectory: '/mnt/factory-credentials',
        provision: { command: 'node', args: [fileURLToPath(new URL('../scripts/provision-credential.mjs', import.meta.url)), credentialRoot], timeoutSeconds: 30 } } },
  });
  const store = new Store(config.stateDirectory);
  const jobs: Array<{ id: string; stage: Stage; env: Record<string, string>; source: string }> = [];
  const leases = new Map<string, { result: Promise<number>; stage: Stage; log: () => string }>();
  const called: string[] = [];
  const auditReads = new Map<string, number>();
  let modelCalls = 0;
  const modelFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    assert.match(String(new Headers(init?.headers).get('authorization')), /^Bearer /);
    if (url.endsWith('/responses/input_tokens')) return Response.json({ object: 'response.input_tokens', input_tokens: 1000 });
    assert.equal(url, 'https://api.openai.com/v1/responses'); modelCalls++;
    const body = JSON.parse(String(init?.body));
    const first = JSON.parse(body.input.find((i: { role?: string }) => i.role === 'user').content);
    const instructions = body.instructions as string;
    if (options.failImplementation && instructions.includes('Implement the supplied task')) throw Error('Fixture model outage');
    const fn = (name: string, args: unknown) => ({ type: 'function_call', id: 'fc-' + modelCalls, call_id: 'call-' + modelCalls, name, arguments: JSON.stringify(args) });
    const answer = (value: unknown) => ({ type: 'message', id: 'message-' + modelCalls, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(value), annotations: [] }] });
    let output: unknown[];
    if (instructions.includes('read-only reproduction helper')) output = [answer({ reproduced: true, summary: 'The original test fails.', limitations: [] })];
    else if (instructions.includes('Classify readiness')) output = [answer({ readiness: options.needsInfo ? 'needs-info' : options.requestSpec ? 'ready-to-spec' : 'ready-to-implement', reason: 'Clear bounded task', questions: [] })];
    else if (instructions.includes('Produce product and technical')) output = [answer({ product: '# Product\nCorrect cart totals.', technical: '# Technical\nMultiply unit price by quantity.', summary: 'Cart specs' })];
    else if (instructions.includes('Implement the supplied task')) {
      const writes = body.input.filter((i: { type?: string; name?: string }) => i.type === 'function_call' && i.name === 'write_file');
      if (!writes.length) output = [fn('write_file', { path: 'src/cart.mjs', content: options.badFix ? 'export const cartTotal = items => items.reduce((sum,item) => sum + item.priceCents * item.quantity + 1,0);\n' : 'export const cartTotal = items => items.reduce((sum,item) => sum + item.priceCents * item.quantity,0);\n' })];
      else if (!body.input.some((i: { name?: string }) => i.name === 'run_checks')) output = [fn('run_checks', {})];
      else output = [answer({ summary: 'Multiply prices by quantities.', notes: 'Tests pass.' })];
    } else if (instructions.includes('independent verification agent')) output = [answer({ passed: true, summary: 'Configured checks passed.', limitations: [] })];
    else if (instructions.includes('post-merge monitoring results')) output = [answer({ passed: true, summary: 'Monitor checked the merged source.', limitations: [] })];
    else if (instructions.includes('Independently review')) output = [answer({ verdict: 'approve', summary: 'Correct focused change.', findings: [] })];
    else if (instructions.includes('Judge the completed run')) {
      const criteria = Object.fromEntries(['efficiency', 'verbosity', 'compliance', 'codeQuality'].map(k => [k, {
        score: k === 'efficiency' && options.failingScore ? 0.4 : 0.8, reason: 'Observable evidence supports this mark.',
        evidence: [options.badEvidence ? 'implementation:E9999' : options.failImplementation ? 'failed-0:implementation:E0001' : 'implementation:E0001'],
      }]));
      output = [answer({ criteria })];
    } else if (instructions.includes('Find recurring, durable causes')) {
      const ids = first.context.failures.map((f: { scorecard: { runId: string } }) => f.scorecard.runId);
      output = [answer({ decision: 'proposed', rationale: 'The same setup mistake recurred in independent tasks.',
        changes: [{ path: options.unauthorizedEdit ? 'src/cart.mjs' : skill, content: '# Testing\nRead the tests. Run node --test once before editing and again after the fix.\n', reason: 'Avoid repeated setup mistakes', runIds: ids }] })];
    } else throw Error('Unknown test prompt');
    const response = { id: 'resp-' + modelCalls, status: 'completed', output, usage: { input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
    return new Response('event: response.completed\ndata: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
  };
  const fleetFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input)); called.push((init?.method ?? 'GET') + ' ' + url.pathname);
    if (url.pathname === '/jobs' && init?.method === 'POST') {
      const job = JSON.parse(String(init.body));
      assert.equal(job.runtime.kind, 'docker'); assert.equal(job.runner.kind, 'direct-command');
      assert.deepEqual(job.capabilities, ['runtime-docker', 'direct-command-exec-v1', 'fleet-runtime-ready-v1', 'factory-credentials']);
      const registration = job.runner.registration, env = JSON.parse(registration.env_json);
      assert.equal(env.OPENAI_API_KEY, undefined); assert.equal(env.GITHUB_TOKEN, undefined);
      assert.equal(env.FACTORY_TOKEN, undefined);
      assert.equal(env.FACTORY_TOKEN_FILE, '/mnt/factory-credentials/gateway.capability');
      const scoped = join(credentialRoot, job.tags.credential_scope);
      assert.equal(JSON.parse(readFileSync(join(scoped, '.iif-shared-dir-owner.json'), 'utf8')).job_id, job.job_id);
      assert.ok(!String(init.body).includes(readFileSync(join(scoped, 'gateway.capability'), 'utf8')));
      const stage = env.FACTORY_STAGE as Stage;
      const child = spawn(registration.command, JSON.parse(registration.args_json), { cwd: tmpdir(),
        env: { PATH: process.env.PATH, ...env, FACTORY_TOKEN_FILE: join(scoped, 'gateway.capability') }, stdio: ['ignore', 'pipe', 'pipe'] });
      let log = ''; child.stdout.on('data', c => { log += c; }); child.stderr.on('data', c => { log += c; });
      const result = new Promise<number>((resolve, reject) => { child.on('error', reject); child.on('close', code => resolve(code ?? 1)); });
      leases.set(job.job_id, { result, stage, log: () => log });
      jobs.push({ id: job.job_id, stage, env, source: JSON.parse(registration.args_json).at(-1) });
      return Response.json({ job_id: job.job_id, lease_id: 'lease-' + jobs.length, state: 'requested' });
    }
    if (url.pathname === '/events') {
      const job = jobs.at(-1)!; const lease = leases.get(job.id)!; await lease.result;
      const kinds = ['job_requested', 'lease_assigned', 'lease_accepted', 'vm_booting', 'runtime_ready', 'runner_online', 'running', 'finished', 'cleaning', 'cleaned'];
      const reads = auditReads.get(job.id) ?? 0; auditReads.set(job.id, reads + 1);
      if (options.delayedAudit && reads === 0) kinds.pop();
      return Response.json(kinds.map((kind, i) => ({ id: `${jobs.length}-${i}`, kind, job_id: job.id,
        lease_id: 'lease-' + jobs.length, ts: new Date(Date.now() - 1000).toISOString() })),
      { headers: { 'X-IIF-Next-Cursor': 'cursor-' + jobs.length, 'X-IIF-Has-More': 'false' } });
    }
    if (url.pathname.includes('/leases/')) {
      const job = jobs.at(-1)!; const lease = leases.get(job.id)!; const code = await lease.result;
      return Response.json({ id: 'lease-' + jobs.length, job_id: job.id, state: 'cleaned', host_id: 'test-host', vm_name: 'test-vm-' + jobs.length,
        resolved_image: config.fleet!.image, reserved_ram_mb: config.fleet!.ramMb, reserved_cpu: config.fleet!.cpu,
        ...(code ? { fail_reason: 'worker_failed', fail_detail: lease.log() } : {}) });
    }
    if (url.pathname === '/hosts') return Response.json([{ id: 'test-host', last_heartbeat: new Date().toISOString(),
      health_sample: { collected_at: new Date().toISOString(), ledger_vm_names: [], managed_runtimes: [{ provider: 'docker', count: 0, names: [] }] } }]);
    if (url.pathname.endsWith('/cancel_pending')) return Response.json({ cancelled_count: 0 });
    throw Error('Unexpected Fleet request ' + url.pathname);
  };
  class TestGitHub extends GitHub {
    published: Array<{ changes: Changes; branch: string; title: string; body: string }> = [];
    merged = false;
    regressions: string[] = [];
    override async snapshot() { return structuredClone(snapshot); }
    override async markAdmitted() {}
    override async feedback() { return []; }
    override async comment() {}
    override async regression(runId: string) { this.regressions.push(runId); return { number: 100, url: 'https://github.com/example/project/issues/100' }; }
    override async pending() { return []; }
    override async publish(_base: Snapshot, changes: Changes, branch: string, title: string, body: string) {
      this.published.push({ changes, branch, title, body });
      return { number: this.published.length, url: `https://github.com/example/project/pull/${this.published.length}`, head: 'c'.repeat(40), branch };
    }
    override async pull(_number: number) { return { head: 'c'.repeat(40), merged: this.merged, url: 'https://github.com/example/project/pull/1', mergeCommit: 'd'.repeat(40) }; }
  }
  const github = new TestGitHub(config, fetch, () => 'fixture-github-key', new Repository(join(config.stateDirectory, 'repository.git'), origin.directory, () => ''));
  const runner = new ContainerStages(config, store, { fetch: fleetFetch, modelFetch, sleep: async () => {}, checkout: (commit, directory) => github.checkout(commit, directory) });
  const lines: string[] = [];
  const factory = new Factory(config, store, runner, github, line => lines.push(line));
  return { root, config, store, runner, factory, github, jobs, called, lines, modelCalls: () => modelCalls,
    logs: () => [...leases.values()].map(l => l.log()).join('\n'), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
export async function withKey<T>(operation: () => Promise<T>) {
  const previous = process.env.OPENAI_API_KEY; process.env.OPENAI_API_KEY = 'fixture-only-provider-key';
  try { return await operation(); } finally { if (previous === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previous; }
}

/** Test-only input; application commands never load fixtures. */
export async function runFixture(fixture: ReturnType<typeof setup>): Promise<string> {
  const { factory, github } = fixture;
  const run = await factory.start({ id: 'fixture-quantity', subjectId: 'fixture-quantity', title: 'Correct fixture quantity',
    body: 'Multiply each price by quantity and preserve the test assertions.' });
  if (run.status !== 'implementation-review') throw Error(`Fixture workflow stopped at ${run.status}`);
  assert.deepEqual(Object.keys(run.stages.find(s => s.stage === 'implementation')!.output.changes), ['src/cart.mjs']);
  const previous = github.merged;
  try {
    github.merged = true;
    await factory.observe(run); await factory.score(run, true); await factory.improve(run.base);
  } finally { github.merged = previous; }
  return dashboard(factory.store);
}
