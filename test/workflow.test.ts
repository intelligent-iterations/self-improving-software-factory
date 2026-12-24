import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setup, withKey, runFixture } from './fixtures.js';

test('workflow uses the production worker, runtime gateway and provider adapters with only external calls intercepted', () => withKey(async () => {
  const s = setup();
  try {
    const report = await runFixture(s);
    const run = s.store.runs()[0]!;
    assert.equal(run.status, 'merged'); assert.equal(run.source, 'github');
    assert.deepEqual(s.jobs.map(j => j.stage), ['triage', 'implementation', 'verification', 'review', 'score']);
    assert.ok(s.modelCalls() >= 7); assert.equal(s.github.published.length, 1);
    assert.ok(run.stages.every(r => r.proof.cleanupProven && r.output.complete));
    assert.equal(run.stages.find(r => r.stage === 'verification')!.output.checks[0]!.exitCode, 0);
    assert.equal(run.scorecard?.failed, false);
    assert.match(readFileSync(report, 'utf8'), /Instruction versions/);
    assert.doesNotMatch(readFileSync(report, 'utf8'), /fixture-only-provider-key|test-fleet-key-not-a-real-credential/);
  } catch (e) { throw Error(String(e) + '\n' + s.logs()); } finally { s.cleanup(); }
}));
test('a model assertion cannot turn failed independent checks into a successful delivery', () => withKey(async () => {
  const s = setup({ badFix: true });
  try { await assert.rejects(runFixture(s), /no authorized changes|stopped at/); assert.equal(s.github.published.length, 0); }
  finally { s.cleanup(); }
}));
test('scorer must cite existing trace events', () => withKey(async () => {
  const s = setup({ badEvidence: true });
  try { await assert.rejects(runFixture(s), /actual stage:event/); }
  finally { s.cleanup(); }
}));
test('a cleaned lease waits for its cursor audit feed without launching duplicate work', () => withKey(async () => {
  const s = setup({ delayedAudit: true });
  try {
    await runFixture(s);
    assert.equal(s.jobs.length, 5);
    assert.equal(s.called.filter(call => call === 'GET /events').length, 10);
    assert.ok(s.store.runs()[0]!.stages.every(stage => stage.proof.lifecycle.some(event => event.kind === 'cleaned')));
    assert.equal(s.called.some(call => call.endsWith('/cancel_pending')), false);
  } finally { s.cleanup(); }
}));
