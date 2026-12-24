import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changed } from '../src/factory.js';
import { setup, snapshot, skill, withKey, workspace, runFixture } from './fixtures.js';

test('GitHub workflow waits for human spec merge, delivers a product PR, and scores only after merge', () => withKey(async () => {
  const s = setup({ requestSpec: true });
  try {
    let run = await s.factory.start({ id: 'issue-42', title: 'Fix quantities', body: 'Implement correct cart totals.', issueNumber: 42 });
    assert.equal(run.status, 'spec-review'); assert.equal(s.github.published.length, 1);
    assert.match(s.github.published[0]!.body, /Related to #42/); assert.doesNotMatch(s.github.published[0]!.body, /Closes/);
    assert.equal(await s.factory.score(run), undefined);
    await s.factory.observe(run); assert.equal(s.jobs.length, 2);
    s.github.merged = true; run = await s.factory.observe(run);
    assert.equal(run.status, 'implementation-review'); assert.equal(s.github.published.length, 2);
    assert.match(s.github.published[1]!.body, /Closes #42/);
    s.github.merged = false; assert.equal(await s.factory.score(run), undefined);
    s.github.merged = true; run = await s.factory.observe(run); assert.equal(run.status, 'merged');
    assert.ok(await s.factory.score(run));
    const count = s.jobs.length;
    await s.factory.start({ id: 'issue-42', title: 'Duplicate', body: 'Same issue' }); assert.equal(s.jobs.length, count);
  } catch (e) { throw Error(String(e) + '\n' + s.logs()); } finally { s.cleanup(); }
}));
test('recurring failures produce a bounded proposal without applying instructions', () => withKey(async () => {
  const s = setup({ failingScore: true });
  try {
    await runFixture(s);
    const first = s.store.runs()[0]!;
    const second = structuredClone(first); second.id += '-other'; second.task.id = 'another-task'; second.task.subjectId = 'another-task'; second.scorecard!.runId = second.id;
    s.store.saveRun(second);
    const before = first.base.files[skill];
    const improvement = await s.factory.improve(first.base);
    assert.equal(improvement?.decision, 'proposed'); assert.deepEqual(Object.keys(improvement!.changes), [skill]);
    assert.equal(first.base.files[skill], before); assert.equal(s.github.published.length, 2);
    const jobs = s.jobs.length; await s.factory.improve(first.base); assert.equal(s.jobs.length, jobs);
  } catch (e) { throw Error(String(e) + '\n' + s.logs()); } finally { s.cleanup(); }
}));
test('improvement output cannot edit product code', () => withKey(async () => {
  const s = setup({ failingScore: true, unauthorizedEdit: true });
  try {
    await runFixture(s); const second = structuredClone(s.store.runs()[0]!);
    second.id += '-other'; second.task.id = 'another-task'; second.task.subjectId = 'another-task'; second.scorecard!.runId = second.id; s.store.saveRun(second);
    await assert.rejects(s.factory.improve(second.base), /existing allowlisted instruction/);
  } finally { s.cleanup(); }
}));
test('publication rejects writes and deletions outside the writable paths', () => {
  assert.throws(() => changed({ [skill]: 'weakened instructions' }, ['src']), /unauthorized/);
  assert.throws(() => changed({ [skill]: null }, ['src']), /unauthorized/);
  assert.throws(() => changed({ '../escape': 'bad' }, ['src']), /Unsafe path/);
});
test('scheduled ticks score merged runs and propose instructions at most once per UTC day', () => withKey(async () => {
  const s = setup({ failingScore: true });
  try {
    s.config.learning.improvementHourUtc = 0;
    await s.factory.start({ id: 'first-task', title: 'Fix first task', body: 'Correct cart quantity.' });
    await s.factory.start({ id: 'second-task', title: 'Fix second task', body: 'Correct cart quantity in a second task.' });
    s.github.merged = true;
    await s.factory.tick();
    assert.equal(s.store.runs().filter(r => r.scorecard?.failed).length, 2);
    assert.equal(s.store.improvements().length, 1);
    assert.equal(s.store.improvements()[0]!.decision, 'proposed');
    assert.equal(s.store.checkpoint<{status:string}>('daily-improvement')!.status, 'complete');
    const count = s.jobs.length; await s.factory.tick(); assert.equal(s.jobs.length, count);
  } catch (e) { throw Error(String(e) + '\n' + s.logs()); } finally { s.cleanup(); }
}));
test('failed agent calls remain inspectable and eligible for evidence-based scoring', () => withKey(async () => {
  const s = setup({ failImplementation: true, failingScore: true });
  try {
    await assert.rejects(s.factory.start({ id: 'outage-task', title: 'Fix cart', body: 'Correct quantity.' }), /Fleet job/);
    const run = s.store.runs()[0]!;
    assert.equal(run.status, 'failed'); assert.equal(run.failures.length, 1);
    assert.equal(run.failures[0]!.stage, 'implementation');
    assert.equal(run.failures[0]!.events[0]!.type, 'request'); assert.equal(run.failures[0]!.complete, false);
    assert.equal((await s.factory.score(run))!.criteria.codeQuality.score, null);
    assert.equal(s.github.published.length, 0);
  } catch (e) { throw Error(String(e) + '\n' + s.logs()); } finally { s.cleanup(); }
}));
test('a failed post-merge check opens one regression task despite a model saying passed', () => withKey(async () => {
  const s = setup();
  try {
    s.config.monitoring = { enabled: true, regressionLabel: 'factory-regression', checks: [{ command: 'node', args: ['-e', 'process.exit(1)'], timeoutSeconds: 10 }] };
    const run = await s.factory.start({ id: 'monitor-task', title: 'Fix cart', body: 'Correct quantity.' });
    s.github.merged = true; await s.factory.observe(run);
    assert.equal(run.monitoring!.passed, false); assert.equal(run.monitoring!.followupIssue!.number, 100);
    await s.factory.observe(run); assert.equal(s.github.regressions.length, 1);
  } catch (e) { throw Error(String(e) + '\n' + s.logs()); } finally { s.cleanup(); }
}));
test('repository policy can enable a separately sandboxed reproduction helper within operator authority', () => withKey(async () => {
  const s = setup();
  try {
    s.config.policyPath = '.agents/factory.json'; s.config.instructionPaths.push(s.config.policyPath); s.config.allowTriageReproduction = true;
    s.github.snapshot = async () => ({ ...structuredClone(snapshot), files: { ...workspace, '.agents/factory.json': JSON.stringify({ schemaVersion: 1, triageReproduction: true, stageGuidance: {} }) } });
    const run = await s.factory.start({ id: 'repro-task', title: 'Fix cart', body: 'Correct quantity.' });
    assert.equal(run.status, 'implementation-review');
    assert.equal(s.jobs[0]!.stage, 'reproduction');
    assert.equal(run.stages[0]!.output.checks[0]!.exitCode, 1);
    assert.equal(s.jobs[1]!.stage, 'triage');
  } catch (e) { throw Error(String(e) + '\n' + s.logs()); } finally { s.cleanup(); }
}));
test('a human clarification starts a bounded new attempt for an issue that needed information', () => withKey(async () => {
  const options = { needsInfo: true }, s = setup(options);
  try {
    const first = await s.factory.start({ id: 'issue-42', issueNumber: 42, title: 'Fix cart', body: 'Investigate cart totals.' });
    assert.equal(first.status, 'needs-info'); options.needsInfo = false;
    const clarified = await s.factory.start({ id: 'issue-42', issueNumber: 42, title: 'Fix cart', body: 'Multiply each unit price by its quantity; existing tests reproduce it.' });
    assert.notEqual(clarified.id, first.id); assert.equal(clarified.task.id, 'issue-42-attempt-2');
    assert.equal(clarified.status, 'implementation-review');
  } catch (e) { throw Error(String(e) + '\n' + s.logs()); } finally { s.cleanup(); }
}));
