import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateRuntimeConfig } from '../src/config.js';
import { auditHistory, bindHistory, splitHistory, validateHistoryBundle, validateHistoryScores, historyLoad, historyEvent } from '../src/history.js';
import { dockerFixture } from './docker-fixtures.js';
import { withKey } from './fixtures.js';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'factory-history-pipeline-')), source = join(root, 'sessions'), skills = join(root, 'skills/testing');
  mkdirSync(source); mkdirSync(skills, { recursive: true });
  const content = '---\nname: testing\ndescription: Verify requested fixture behavior\n---\nUse the existing verification checklist.\n';
  writeFileSync(join(skills, 'SKILL.md'), content);
  for (let i = 1; i <= 2; i++) writeFileSync(join(source, 'session-' + i + '.jsonl'), [
    { type: 'session_meta', timestamp: '2026-01-10T00:00:00Z', payload: { id: 'fixture-' + i, cwd: '/fixture/project' } },
    ...['user', 'assistant'].map((role, n) => ({ type: 'response_item', timestamp: '2026-01-10T00:00:0' + n + 'Z',
      payload: { type: 'message', role, content: [{ type: n ? 'output_text' : 'input_text', text: n ? 'Repeated fixture work and completed.' : 'Check fixture ' + i }] } })),
  ].map(v => JSON.stringify(v)).join('\n') + '\n');
  const out = join(root, 'audit');
  execFileSync(process.env.FACTORY_PYTHON ?? 'python3', [fileURLToPath(new URL('../history/collect.py', import.meta.url)), '--out', out,
    '--codex-root', source, '--skills-dir', join(root, 'skills'), '--no-default-sources', '--no-default-skills', '--since', '2026-01-01T00:00:00Z', '--until', '2026-02-01T00:00:00Z']);
  const config = validateRuntimeConfig({ ...JSON.parse(readFileSync(new URL('../audit.example.json', import.meta.url), 'utf8')), stateDirectory: join(root, 'state') });
  const fixture = dockerFixture((instructions, context) => {
    if (instructions.includes('Historical narrative audit')) return { results: context.segments.map((s: any) => ({ id: s.id,
      criteria: Object.fromEntries(['efficiency', 'verbosity', 'compliance', 'codeQuality'].map(k => [k, k === 'codeQuality' ?
        { score: null, reason: 'No artifacts in the narrative view', evidence: [] } : { score: k === 'efficiency' ? .4 : .8, reason: 'Fixture narrative evidence', evidence: [s.allowedEvidence.at(-1)] }])), affectedSkills: ['S001'] })) };
    if (instructions.includes('Review only the supplied current skill')) return { decision: 'no_changes', rationale: 'The current skill already contains the required rule.', changes: [] };
    if (instructions.includes('Analysis map only')) return { patterns: [{ title: 'Fixture recurring work', description: 'Selected fixture teacher reports describe redundant work.', sourceIds: context.teacherReports.map((r: any) => r.id), actionType: 'existing-rule-or-model-behavior' }] };
    if (instructions.includes('Report synthesis only')) return { summary: 'No instruction edit justified by the fixture.', findings: [{ title: 'Existing rule applies', description: 'The source narratives establish the fixture behavior.', action: 'Follow the existing rule.', classification: 'existing-rule-or-model-behavior', evidence: [context.citedEvidence[0].id] }] };
    throw Error('Unexpected history stage in fixture');
  });
  return { root, out, config, fixture, skillPath: join(skills, 'SKILL.md'), originalSkill: content, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('history plan is offline; complete audit reuses the real container worker and emits only private reports', () => withKey(async () => {
  const s = setup();
  try {
    await auditHistory(s.config, { out: s.out, execute: false }, () => {}, s.fixture.dependencies);
    assert.equal(s.fixture.generationRequests(), 0);
    await auditHistory(s.config, { out: s.out, execute: true, maxCostMicrousd: 4000000 }, () => {}, s.fixture.dependencies);
    const report = historyLoad<any>(s.out, 'report.json');
    assert.equal(report.status, 'complete'); assert.equal(report.coverage.scoredConversations, 2); assert.equal(report.plan.sessions, 2);
    assert.equal(report.analysis.allFailedParentsMapped, 2); assert.equal(report.analysis.criterionReports, 2);
    assert.equal(report.analysis.decisions.length, 1); assert.equal(report.proposals.length, 0);
    assert.equal(report.cohorts.parent.criteria.codeQuality, null);
    assert.equal(s.fixture.generationRequests(), 4); assert.equal(s.fixture.closed(), 4);
    assert.equal(readFileSync(s.skillPath, 'utf8'), s.originalSkill);
    const html = readFileSync(join(s.out, 'report.html'), 'utf8');
    assert.ok(html.includes('report-data')); assert.ok(html.includes("connect-src 'none'"));
    await auditHistory(s.config, { out: s.out, execute: true, maxCostMicrousd: 4000000 }, () => {}, s.fixture.dependencies);
    assert.equal(s.fixture.generationRequests(), 4, 'resume must not repeat paid stages');
    const analysis = historyLoad<any>(s.out, 'analysis.json'); analysis.summary = 'Tampered derived cache';
    writeFileSync(join(s.out, 'analysis.json'), JSON.stringify(analysis));
    await auditHistory(s.config, { out: s.out, execute: true, maxCostMicrousd: 4000000 }, () => {}, s.fixture.dependencies);
    assert.notEqual(historyLoad<any>(s.out, 'report.json').analysis.summary, 'Tampered derived cache');
    assert.equal(s.fixture.generationRequests(), 4, 'cache repair must use retained stage records');
    const batchPath = join(s.out, 'scores/batch-0001.json'), saved = JSON.parse(readFileSync(batchPath, 'utf8'));
    const stageRecordId = saved.stageRecordId; saved.stageRecordId = 'other-audit-score';
    writeFileSync(batchPath, JSON.stringify(saved));
    await assert.rejects(auditHistory(s.config, { out: s.out, execute: true, maxCostMicrousd: 4000000 }, () => {}, s.fixture.dependencies), /different batch or audit identity/);
    saved.stageRecordId = stageRecordId;
    saved.results[0].criteria.efficiency.score = 1; writeFileSync(batchPath, JSON.stringify(saved));
    await assert.rejects(auditHistory(s.config, { out: s.out, execute: true, maxCostMicrousd: 4000000 }, () => {}, s.fixture.dependencies), /differ from retained stage evidence/);
    assert.equal(s.fixture.generationRequests(), 4);
  } finally { s.cleanup(); }
}));

test('history applies the whole-audit cost cap before another stage and safely resumes checkpoints', () => withKey(async () => {
  const s = setup();
  try {
    await assert.rejects(auditHistory(s.config, { out: s.out, execute: true, maxCostMicrousd: 3000000 }, () => {}, s.fixture.dependencies), /Whole-audit model budget/);
    assert.equal(s.fixture.generationRequests(), 3);
    await auditHistory(s.config, { out: s.out, execute: true, maxCostMicrousd: 4000000 }, () => {}, s.fixture.dependencies);
    assert.equal(s.fixture.generationRequests(), 4);
    assert.equal(historyLoad<any>(s.out, 'report.json').status, 'complete');
  } finally { s.cleanup(); }
}));

test('history rejects string grades, withheld/cross-segment citations and skill path traversal', () => {
  const s = setup();
  try {
    const bundle = validateHistoryBundle(historyLoad(s.out, 'history-input.json')), parts = splitHistory(bundle), packet = bindHistory(parts, bundle);
    const result = { results: [...packet.bindings.keys()].map(id => ({ id, affectedSkills: [], criteria: Object.fromEntries(['efficiency', 'verbosity', 'compliance', 'codeQuality'].map(k => [k, { score: null, reason: 'Insufficient', evidence: [] }])) })) };
    const first = result.results[0]!;
    (first.criteria.efficiency as any).score = '0.4'; first.criteria.efficiency!.evidence = [packet.context.segments[0]!.allowedEvidence[0]!] as never[];
    assert.throws(() => validateHistoryScores(result, packet, bundle), /Invalid score/);
    (first.criteria.efficiency as any).score = .4; first.criteria.efficiency!.evidence = [packet.context.segments[1]!.allowedEvidence[0]!] as never[];
    assert.throws(() => validateHistoryScores(result, packet, bundle), /cross-segment/);
    bundle.skills[0]!.id = '../../escape'; assert.throws(() => validateHistoryBundle(bundle), /skill identity/);
  } finally { s.cleanup(); }
});
test('frozen event metadata cannot override canonical evidence identities or reveal withheld text', () => {
  const s = setup();
  try {
    const raw = historyLoad<any>(s.out, 'history-input.json');
    raw.conversations[0].events[0].reference = 'injected-reference';
    raw.conversations[0].events[0].sessionId = 'injected-session';
    raw.conversations[0].events[1].withheld = true;
    raw.conversations[0].events[1].text = 'Withheld content must not enter a model packet';
    const bundle = validateHistoryBundle(raw), reference = bundle.conversations[0]!.id + ':E000001';
    const event = historyEvent(bundle, reference);
    assert.equal(event.reference, reference); assert.equal(event.sessionId, bundle.conversations[0]!.id);
    assert.ok(!JSON.stringify(bindHistory(splitHistory(bundle), bundle).context).includes('Withheld content must not enter'));
  } finally { s.cleanup(); }
});
