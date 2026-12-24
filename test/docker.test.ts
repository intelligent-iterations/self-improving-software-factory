import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateRuntimeConfig } from '../src/config.js';
import { ContainerStages } from '../src/runner.js';
import { Store, digest } from '../src/store.js';
import { dockerFixture } from './docker-fixtures.js';
import { withKey } from './fixtures.js';
import type { StageInput } from '../src/contracts.js';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'factory-docker-test-'));
  const config = validateRuntimeConfig({ ...JSON.parse(readFileSync(new URL('../audit.example.json', import.meta.url), 'utf8')), stateDirectory: root });
  const store = new Store(root);
  const input: StageInput = { runId: 'transport-fixture', stage: 'score', instructions: 'Return a bounded fixture result',
    instructionsDigest: digest('fixture instructions'), configurationDigest: digest(JSON.stringify(config)), context: {}, files: {}, writablePaths: [], checks: [] };
  return { root, config, store, input, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
test('Docker configuration requires no Fleet endpoint, credential file or repository', () => {
  const s = setup(); try { assert.equal(s.config.execution, 'docker'); assert.equal(s.config.fleet, undefined); }
  finally { s.cleanup(); }
});
test('an already canceled coordinator never provisions a container or calls a model', () => withKey(async () => {
  const s = setup(), target = dockerFixture(() => ({}));
  try {
    await assert.rejects(new ContainerStages(s.config, s.store, target.dependencies).execute(s.input, AbortSignal.abort()), /stopped before/);
    assert.equal(target.generationRequests(), 0); assert.equal(target.closed(), 0);
    assert.equal(s.store.hasEvidence(s.input.runId + '-score-intent'), false);
  } finally { s.cleanup(); }
}));
test('Docker runs the real worker protocol with scoped tools and coordinator-only model credentials', () => withKey(async () => {
  const s = setup(), target = dockerFixture(() => ({ summary: 'Fixture completed' }));
  try {
    const runner = new ContainerStages(s.config, s.store, target.dependencies), result = await runner.execute(s.input, AbortSignal.timeout(15000));
    assert.equal(result.output.value.summary, 'Fixture completed');
    assert.equal(result.proof.cleanupProven, true); assert.equal('provider' in result.proof && result.proof.provider, 'docker-tofu');
    assert.ok(result.proof.lifecycle.some(e => e.kind === 'cleaned'));
    assert.equal(target.closed(), 1); assert.equal(target.generationRequests(), 1);
    assert.ok(target.processEnvironments.every(env => !('OPENAI_API_KEY' in env) && !('GITHUB_TOKEN' in env)));
    const recovered = await runner.execute(s.input, AbortSignal.timeout(1000));
    assert.deepEqual(recovered, result); assert.equal(target.generationRequests(), 1, 'recovery must not pay for another model request');
  } finally { s.cleanup(); }
}));
test('Docker refuses successful output when SDK cleanup fails', () => withKey(async () => {
  const s = setup(), target = dockerFixture(() => ({ summary: 'Model success does not prove cleanup' }), { failCleanup: true });
  try {
    await assert.rejects(new ContainerStages(s.config, s.store, target.dependencies).execute(s.input, AbortSignal.timeout(15000)), /cleanup/);
    assert.equal(s.store.hasEvidence(s.input.runId + '-score'), false);
    assert.equal(s.store.hasEvidence(s.input.runId + '-score-failure'), true);
  } finally { s.cleanup(); }
}));
test('Docker transport cannot escalate a score stage into another tool grant', () => withKey(async () => {
  const s = setup(), target = dockerFixture(() => ({}), { attackStage: true });
  try {
    await assert.rejects(new ContainerStages(s.config, s.store, target.dependencies).execute(s.input, AbortSignal.timeout(15000)));
    assert.equal(target.generationRequests(), 0); assert.equal(target.closed(), 1);
  } finally { s.cleanup(); }
}));
