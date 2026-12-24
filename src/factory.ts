import { plain, plainLine } from './markdown.js';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { canonicalJson } from 'ii-agent-runtime/runtime';
import { type Changes, type Check, changeSet, object, executionSettings, text, within, type Config, type Files, type Improvement, type Run, type Scorecard, type Snapshot, type Stage, type StageInput, type StageRecord, type StageRunner, type Task } from './contracts.js';
import { GitHub } from './github.js';
import { prompt } from './prompts.js';
import { digest, Store } from './store.js';
import { readPolicy } from './policy.js';
import { StageFailure } from './runner.js';

export function changed(changes: Changes, allowed: string[]): Changes {
  for (const path of Object.keys(changeSet(changes))) if (!within(path, allowed)) throw Error(`Stage changed an unauthorized path: ${path}`);
  return changes;
}
export function instructions(config: Config, snapshot: Snapshot): Files {
  const result: Files = {};
  for (const path of config.instructionPaths) {
    if (snapshot.files[path] === undefined) throw Error(`instructionPaths: ${path} is missing from ${config.repository}. Copy this project's templates/.agents folder there and merge it, or list a file that exists in config.json`);
    result[path] = snapshot.files[path]!;
  }
  return result;
}
const result = (run: Run, stage: Stage) => run.stages.find(record => record.stage === stage);
const clock = () => new Date().toISOString();
const subject = (run: Run) => run.task.issueNumber ? `issue-${run.task.issueNumber}` : run.task.subjectId ?? run.task.id;
const delivered = (run: Run) => result(run, 'implementation')?.output.changes ?? run.failures.find(f => f.stage === 'implementation')?.submitted?.changes;
const taskEvidence = (run: Run, diff: string | null) => ({ id: run.id, task: run.task, baseCommit: run.base.commit,
  outputCommit: run.product?.head ?? null, configurationDigest: run.configDigest, instructions: run.instructions, instructionsDigest: run.instructionsDigest,
  diff,
  failures: run.failures.filter(f => !['score', 'improve'].includes(f.stage)).map((f, i) => ({ ...f, referencePrefix: `failed-${i}:${f.stage}` })),
  humanFeedback: run.humanFeedback ?? [], stages: run.stages.filter(r => r.stage !== 'score').map(r => ({ stage: r.stage, instructionsDigest: r.instructionsDigest, events: r.output.events, result: r.output.value,
    checks: r.output.checks, artifacts: r.output.artifacts, complete: r.output.complete, proof: r.proof })) });

/** The outer loop receives teacher reports plus their complete cited evidence,
 * rather than repeatedly sending every successful tool call and source file. */
function failureReport(run: Run, threshold: number) {
  const available = new Map<string, unknown>();
  for (const record of run.stages.filter(r => r.stage !== 'score')) for (const e of record.output.events) available.set(`${record.stage}:${e.id}`, e);
  run.failures.filter(f => !['score', 'improve'].includes(f.stage)).forEach((f, i) => { for (const e of f.events) available.set(`failed-${i}:${f.stage}:${e.id}`, e); });
  for (const item of run.humanFeedback ?? []) available.set('human:' + item.id, item);
  const refs = new Set(Object.values(run.scorecard!.criteria).filter(f => f.score !== null && f.score <= threshold).flatMap(f => f.evidence));
  const evidence: Record<string, unknown> = {};
  for (const ref of refs) {
    if (!available.has(ref)) throw Error(`Failed report ${run.id} references missing evidence`);
    evidence[ref] = available.get(ref);
  }
  return { scorecard: run.scorecard, task: run.task, baseCommit: run.base.commit, outputCommit: run.product?.head ?? null,
    evidence, incompleteStages: run.failures.map(f => ({ stage: f.stage, error: f.error, complete: false })) };
}

/** Every configured check has a result. On Docker it must be the coordinator's own result, not the worker's word. */
export function checksConfirmed(record: Pick<StageRecord, 'proof' | 'output'>, configured: Check[]): boolean {
  const results = 'provider' in record.proof ? record.output.checks.filter(check => check.runBy === 'coordinator') : record.output.checks;
  return results.length >= configured.length && configured.every(check => results.some(r => r.command === check.command && canonicalJson(r.args) === canonicalJson(check.args)));
}
/** What the verifier ran beyond the tests, so a reviewer can see when that was nothing. */
export function exercised(value: Record<string, unknown>): string {
  const code = (raw: unknown) => String(raw ?? '').replace(/[`\r\n]+/g, ' ').trim().slice(0, 300);
  const line = (raw: unknown) => plain(code(raw));
  const items = (Array.isArray(value.exercised) ? value.exercised : []).slice(0, 10)
    .flatMap(raw => raw && typeof raw === 'object' && line((raw as Record<string, unknown>).command) ? [raw as Record<string, unknown>] : []);
  const limits = (Array.isArray(value.limitations) ? value.limitations : []).slice(0, 10).map(line).filter(Boolean);
  return [...(items.length ? items.map(item => `- \`${code(item.command)}\`: ${line(item.observed) || 'no result reported'}`) : ['- Nothing beyond the configured checks. Try the change yourself before merging.']),
    ...limits.map(limit => `- Not checked: ${limit}`)].join('\n');
}
export class Factory {
  private stageCount = 0;
  constructor(readonly config: Config, readonly store: Store, readonly runner: StageRunner, readonly github: GitHub,
    private out: (line: string) => void = line => process.stdout.write(line + '\n')) {
    store.evidence('repository-identity', { repository: config.repository });
  }
  private async stage(run: Run, stage: Stage, context: unknown, changes: Changes = {}, writablePaths: string[] = [], commit: string | null = run.base.commit): Promise<StageRecord> {
    const existing = result(run, stage);
    if (existing) return existing;
    let record: StageRecord;
    try { record = await this.execute({ runId: run.id, stage, context, ...(commit ? { commit } : {}), files: changes, writablePaths, instructionsDigest: run.instructionsDigest,
      checks: stage === 'monitor' ? this.config.monitoring.checks : this.config.checks,
      ...(['verification', 'reproduction'].includes(stage) && this.config.browser.enabled ? { browser: this.config.browser } : {}),
      instructions: prompt(stage, ['score', 'improve'].includes(stage) ? {} : run.instructions) +
        (run.policy.stageGuidance[stage] ? '\n\nRepository stage guidance:\n' + run.policy.stageGuidance[stage] : '') }); }
    catch (error) {
      if (error instanceof StageFailure) { run.failures.push(error.record); this.store.saveRun(run); }
      throw error;
    }
    run.stages.push(record); this.store.saveRun(run); return record;
  }
  private async execute(input: Omit<StageInput, 'configurationDigest'>): Promise<StageRecord> {
    if (++this.stageCount > this.config.learning.maxStagesPerTick) throw Error('learning.maxStagesPerTick reached; continue on the next invocation');
    if (Buffer.byteLength(JSON.stringify({ ...input, files: null })) > 850000) throw Error('Complete stage context exceeds 850 KB; split the task or reduce the learning batch size');
    this.out(`${input.runId}: ${input.stage} in a fresh ${this.config.execution} container`);
    return this.runner.execute({ ...input, configurationDigest: digest(canonicalJson(this.config)) }, AbortSignal.timeout((executionSettings(this.config).timeoutSeconds + 180) * 1000));
  }
  async start(task: Task): Promise<Run> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,70}$/.test(task.id)) throw Error('Task id must use 1–71 letters, digits, dots, underscores or hyphens');
    text(task.title, 'task title', 500); text(task.body, 'task body');
    const attempts = this.store.runs().filter(run => task.issueNumber ? run.task.issueNumber === task.issueNumber : run.task.id === task.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const previous = attempts.at(-1);
    if (previous) {
      const changedRequest = previous.task.title !== task.title || previous.task.body !== task.body;
      if (!task.issueNumber || !changedRequest || !['needs-info', 'waiting', 'blocked', 'failed'].includes(previous.status)) {
        await this.github.markAdmitted(task);
        this.out(`Task ${task.id} already recorded as ${previous.id} (${previous.status})`); return previous;
      }
      if (attempts.length >= this.config.learning.maxAttemptsPerIssue) throw Error('learning.maxAttemptsPerIssue reached for this issue; inspect its previous evidence');
      task = { ...task, id: `issue-${task.issueNumber}-attempt-${attempts.length + 1}` };
    }
    const base = await this.github.snapshot();
    const approved = instructions(this.config, base);
    const run: Run = { schemaVersion: 1, id: `run-${Date.now()}-${randomBytes(4).toString('hex')}`, createdAt: clock(), updatedAt: clock(), task, source: 'github', repository: this.config.repository,
      base, instructions: approved, instructionsDigest: digest(canonicalJson(approved)), policy: readPolicy(this.config, base), configDigest: digest(canonicalJson(this.config)), status: 'running', stages: [], failures: [] };
    this.store.saveRun(run);
    await this.github.markAdmitted(task);
    return this.deliver(run);
  }
  async deliver(run: Run): Promise<Run> {
    if (run.repository !== this.config.repository || run.configDigest !== digest(canonicalJson(this.config))) throw Error('The repository or coordinator configuration changed since this run; restore it before continuing delivery');
    try {
      const reproduction = run.policy.triageReproduction ? await this.stage(run, 'reproduction', { task: run.task }) : undefined;
      const triage = (await this.stage(run, 'triage', { task: run.task, reproduction: reproduction ? {
        result: reproduction.output.value, checks: reproduction.output.checks, artifacts: reproduction.output.artifacts } : null })).output.value;
      const readiness = triage.readiness;
      if (!['ready-to-implement', 'ready-to-spec', 'needs-info', 'wait'].includes(String(readiness))) throw Error('Triage returned an unknown readiness state');
      if (readiness === 'needs-info' || readiness === 'wait') {
        run.status = readiness === 'needs-info' ? 'needs-info' : 'waiting'; this.store.saveRun(run);
        const reason = text(triage.reason, 'triage reason');
        await this.feedback(run, plain(reason + (Array.isArray(triage.questions) ? '\n\n' + triage.questions.map(q => '- ' + text(q, 'triage question', 2000)).join('\n') : '')));
        this.out(reason); return run;
      }
      if (readiness === 'ready-to-spec') {
        if (!run.spec) {
          const spec = (await this.stage(run, 'spec', { task: run.task })).output.value;
          const changes = { [`specs/${run.task.id}/PRODUCT.md`]: text(spec.product, 'product specification', 100000),
            [`specs/${run.task.id}/TECH.md`]: text(spec.technical, 'technical specification', 100000) };
          this.store.evidence(run.id + '-spec-publish', { base: run.base.commit, changes });
          run.spec = await this.github.publish(await this.github.pinned(run.base, changes), changes, `factory/${run.id}-spec`, `Specify: ${plainLine(run.task.title)}`, this.prBody(run, 'Product and technical specifications. Merge after human review to allow implementation.', false));
          run.status = 'spec-review'; this.store.saveRun(run); await this.feedback(run, `Specification ready for human review: ${run.spec.url}`); return run;
        }
        const approval = await this.github.pull(run.spec.number);
        if (!approval.merged) { run.status = 'spec-review'; this.store.saveRun(run); return run; }
        if (approval.head !== run.spec.head) throw Error('The spec PR changed after it was recorded; review and start a new task from the approved revision');
        if (!run.humanFeedback) { run.humanFeedback = this.store.readEvidence<Run['humanFeedback']>(run.id + '-spec-feedback') ?? await this.github.feedback(run.spec.number); this.store.evidence(run.id + '-spec-feedback', run.humanFeedback); }
        // The approved specs and updated base are captured before implementation.
        if (!result(run, 'implementation')) {
          run.base = await this.github.snapshot(); run.instructions = instructions(this.config, run.base);
          run.instructionsDigest = digest(canonicalJson(run.instructions)); run.policy = readPolicy(this.config, run.base); this.store.saveRun(run);
        }
      }
      const implemented = await this.stage(run, 'implementation', { task: run.task,
        specs: result(run, 'spec')?.output.value ?? null }, {}, this.config.writablePaths);
      const changes = changed(implemented.output.changes, this.config.writablePaths);
      if (!Object.keys(changes).length) throw Error('Implementation produced no authorized changes');
      const diff = await this.github.diff(run.base.commit, changes);
      const verification = await this.stage(run, 'verification', { task: run.task, diff,
        specs: result(run, 'spec')?.output.value ?? null, implementation: implemented.output.value }, changes);
      if (verification.output.value.passed !== true || !checksConfirmed(verification, this.config.checks) ||
          this.config.browser.enabled && (!verification.output.checks.some(c => c.command === 'browser_assert_text') ||
            !verification.output.artifacts.some(a => a.mediaType === 'image/png') || this.config.browser.recordVideo && !verification.output.artifacts.some(a => a.mediaType === 'video/mp4')) ||
          verification.output.checks.some(c => c.exitCode !== 0)) {
        run.status = 'blocked'; run.error = 'Independent verification failed'; this.store.saveRun(run); return run;
      }
      const review = await this.stage(run, 'review', { task: run.task, diff,
        specs: result(run, 'spec')?.output.value ?? null,
        verification: { result: verification.output.value, checks: verification.output.checks, artifacts: verification.output.artifacts } }, changes);
      if (review.output.value.verdict !== 'approve') { run.status = 'blocked'; run.error = 'Independent review requested changes'; this.store.saveRun(run); return run; }
      this.store.evidence(run.id + '-product-publish', { base: run.base.commit, changes });
      run.product = await this.github.publish(await this.github.pinned(run.base, changes), changes, `factory/${run.id}`, plainLine(run.task.title),
        this.prBody(run, `Implemented and independently verified.\n\n${plain(text(implemented.output.value.summary, 'implementation summary'))}\n\nReview: ${plain(text(review.output.value.summary, 'review summary'))}\n\nTried for real by the verifier:\n${exercised(verification.output.value)}\n\nVerification artifacts:\n${verification.output.artifacts.map(a => `- ${this.config.evidence.baseUrl ? `[${a.path}](${new URL(a.relativeFile, this.config.evidence.baseUrl).href})` : a.path}: sha256:${a.sha256}, ${a.bytes} bytes`).join('\n') || '- Fixed-command evidence; no graphical evidence was configured.'}`));
      run.status = 'implementation-review'; this.out(run.product.url);
      this.store.saveRun(run);
      if (run.product) await this.feedback(run, `Implementation and independent verification are ready for human review: ${run.product.url}`);
      return run;
    } catch (error) {
      run.status = 'failed'; run.error = error instanceof Error ? error.message : 'Factory run failed'; this.store.saveRun(run); throw error;
    }
  }
  private prBody(run: Run, message: string, closes = true): string {
    return `${message}\n\n${run.task.issueNumber ? `${closes ? 'Closes' : 'Related to'} #${run.task.issueNumber}.` : `Task: ${run.task.id}.`}\n\nRun: ${run.id}\nBase: ${run.base.commit}\nInstructions: ${run.instructionsDigest}\n\nPrivate transcripts stay in the operator's local evidence store. A human must review and merge this PR.`;
  }
  private async feedback(run: Run, message: string): Promise<void> {
    try { await this.github.comment(run.task, `${message}\n\nRun: ${run.id}`, run.id + '-' + run.status); }
    catch { this.store.evidence(run.id + '-feedback-error-' + run.status, { message: 'Issue feedback was not confirmed; inspect GitHub before retrying it.' }); }
  }
  async observe(run: Run): Promise<Run> {
    if (run.status === 'spec-review') return this.deliver(run);
    if (run.status === 'implementation-review' && run.product) {
      const pr = await this.github.pull(run.product.number);
      if (pr.head !== run.product.head) throw Error(`PR #${run.product.number} changed; its stored output must be recaptured before scoring`);
      if (pr.merged) {
        const feedback = this.store.readEvidence<NonNullable<Run['humanFeedback']>>(run.id + '-product-feedback') ?? await this.github.feedback(run.product.number);
        this.store.evidence(run.id + '-product-feedback', feedback);
        run.humanFeedback = [...(run.humanFeedback ?? []), ...feedback];
        run.mergedCommit = pr.mergeCommit ?? run.product.head;
        run.status = 'merged'; this.store.saveRun(run);
      }
    }
    if (run.status === 'merged' && this.config.monitoring.enabled && !run.monitoring) await this.monitor(run);
    return run;
  }
  async monitor(run: Run): Promise<void> {
    if (!this.config.monitoring.enabled) throw Error('monitoring.enabled is false; configure explicit post-merge checks before monitoring');
    if (run.status !== 'merged' || !run.mergedCommit) throw Error('Monitoring requires a recorded human merge and its exact commit');
    if (run.monitoring?.passed || run.monitoring?.followupIssue) return;
    const snapshot = await this.github.snapshot(run.mergedCommit);
    const monitored = await this.stage(run, 'monitor', { task: run.task, mergedCommit: run.mergedCommit }, {}, [], snapshot.commit);
    const passed = monitored.output.value.passed === true && checksConfirmed(monitored, this.config.monitoring.checks) && monitored.output.checks.every(c => c.exitCode === 0);
    run.monitoring = { passed };
    this.store.saveRun(run);
    if (!passed) {
      run.monitoring.followupIssue = await this.github.regression(run.id, plainLine(run.task.title),
        `Post-merge checks failed for ${run.product?.url ?? run.task.id}.\nCommit: ${run.mergedCommit}\n\n${plain(text(monitored.output.value.summary, 'monitoring summary'))}\n\nChecks:\n${monitored.output.checks.map(c => `- ${plainLine(c.command)}: exit ${Number(c.exitCode)}`).join('\n')}\n\nPrivate evidence: ${run.id}-monitor. Reproduce and triage before implementing a fix.`);
      this.store.saveRun(run); this.out(run.monitoring.followupIssue.url);
    }
  }
  async score(run: Run, force = false): Promise<Scorecard | undefined> {
    if (run.scorecard) return run.scorecard;
    if (!['merged', 'blocked', 'failed'].includes(run.status) || !run.stages.length && !run.failures.length) return undefined;
    if (!force && run.sampling?.selected === false) return undefined;
    const bucket = parseInt(digest(run.id).slice(7, 15), 16) / 0x100000000;
    run.sampling = { rate: force ? 1 : this.config.learning.sampleRate, selected: force || bucket < this.config.learning.sampleRate };
    this.store.saveRun(run);
    if (!run.sampling.selected) return undefined;
    const rubric = readFileSync(new URL('../rubrics/scoring.md', import.meta.url), 'utf8');
    const changes = delivered(run);
    const diff = changes && Object.keys(changes).length ? await this.github.diff(run.base.commit, changes) : null;
    const record = await this.stage(run, 'score', { rubric, run: taskEvidence(run, diff) }, {}, [], null);
    const supplied = object(record.output.value.criteria, 'score criteria');
    const available = new Set(run.stages.filter(r => r.stage !== 'score').flatMap(r => r.output.events.map(e => `${r.stage}:${e.id}`)));
    run.failures.filter(f => !['score', 'improve'].includes(f.stage)).forEach((f, i) => { for (const e of f.events) available.add(`failed-${i}:${f.stage}:${e.id}`); });
    for (const item of run.humanFeedback ?? []) available.add('human:' + item.id);
    const criteria = {} as Scorecard['criteria'];
    for (const name of ['efficiency', 'verbosity', 'compliance', 'codeQuality'] as const) {
      const finding = object(supplied[name], name);
      if (finding.score !== null && (typeof finding.score !== 'number' || ![0.2, 0.4, 0.6, 0.8, 1].includes(finding.score))) throw Error(`Invalid ${name} score`);
      if (!Array.isArray(finding.evidence) || finding.evidence.some(id => typeof id !== 'string' || !available.has(id)) || (finding.score !== null && !finding.evidence.length)) throw Error(`${name} must cite actual stage:event IDs`);
      criteria[name] = { score: finding.score as number | null, reason: text(finding.reason, `${name} reason`), evidence: finding.evidence as string[] };
      if (name === 'codeQuality' && !result(run, 'implementation') && !run.failures.some(f => f.stage === 'implementation' && f.submitted)) criteria[name] = { score: null, reason: 'No inspectable implementation artifact', evidence: [] };
    }
    const card: Scorecard = { runId: run.id, instructionsDigest: run.instructionsDigest, rubricDigest: digest(rubric), judgedAt: clock(), criteria,
      failed: Object.values(criteria).some(f => f.score !== null && f.score <= this.config.learning.failureThreshold) };
    this.store.evidence(run.id + '-scorecard', card); run.scorecard = card; this.store.saveRun(run); return card;
  }
  async improve(snapshot?: Snapshot): Promise<Improvement | undefined> {
    const base = snapshot ?? await this.github.snapshot();
    const approved = instructions(this.config, base), instructionDigest = digest(canonicalJson(approved));
    const since = Date.now() - this.config.learning.lookbackHours * 3600000;
    const failures = this.store.runs().filter(r => r.source === 'github' && r.scorecard?.failed && r.instructionsDigest === instructionDigest &&
      r.stages.filter(s => !['score', 'monitor'].includes(s.stage)).every(s => s.instructionsDigest === instructionDigest) &&
      r.failures.filter(f => !['score', 'improve', 'monitor'].includes(f.stage)).every(f => f.instructionsDigest === instructionDigest) && Date.parse(r.scorecard.judgedAt) >= since)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(0, this.config.learning.maxFailuresPerCycle);
    if (new Set(failures.map(subject)).size < this.config.learning.minimumDistinctFailures) { this.out('No recurring failure with enough distinct tasks to justify an instruction change.'); return undefined; }
    const runIds = failures.map(r => r.id).sort();
    const id = 'improve-' + digest(canonicalJson({ runIds, instructionDigest })).slice(7, 31);
    const previous = this.store.improvements().find(i => i.id === id);
    if (previous) return previous;
    const record = await this.execute({ runId: id, stage: 'improve', instructions: prompt('improve'), instructionsDigest: instructionDigest, files: approved,
      writablePaths: [], checks: [], context: { minimumDistinctFailures: this.config.learning.minimumDistinctFailures,
        instructionDigest, failures: failures.map(run => failureReport(run, this.config.learning.failureThreshold)) } });
    const value = record.output.value;
    if (!['proposed', 'no_changes'].includes(String(value.decision)) || !Array.isArray(value.changes)) throw Error('Invalid improvement decision');
    const changes: Files = {};
    for (const raw of value.changes) {
      const change = object(raw);
      const path = text(change.path, 'instruction path', 240);
      if (!Object.hasOwn(approved, path) || !this.config.instructionPaths.includes(path) || Object.hasOwn(changes, path)) throw Error('Improvement may edit each existing allowlisted instruction file once');
      if (!Array.isArray(change.runIds) || change.runIds.some(id => typeof id !== 'string' || !runIds.includes(id)) ||
        new Set(failures.filter(r => (change.runIds as string[]).includes(r.id)).map(subject)).size < this.config.learning.minimumDistinctFailures) throw Error('Every improvement must cite enough distinct failing tasks');
      text(change.reason, 'improvement reason');
      const content = text(change.content, 'instruction replacement', 131072);
      if (content === approved[path]) throw Error('Improvement contains an unchanged file'); changes[path] = content;
    }
    if ((value.decision === 'proposed') !== (Object.keys(changes).length > 0)) throw Error('Improvement decision does not match its edits');
    if (this.config.policyPath && changes[this.config.policyPath]) readPolicy(this.config, { ...base, files: { ...base.files, ...changes } });
    const improvement: Improvement = { id, createdAt: clock(), instructionsDigest: instructionDigest, runIds,
      stage: record, decision: value.decision as Improvement['decision'], rationale: text(value.rationale, 'improvement rationale'), changes };
    this.store.saveImprovement(improvement);
    if (improvement.decision === 'proposed') {
      this.store.evidence(id + '-publish', { base: base.commit, changes });
      improvement.pullRequest = await this.github.publish(await this.github.pinned(base, changes), changes, `factory/${id}`, 'Improve factory instructions from recurring failures',
        `${plain(improvement.rationale)}\n\nEvidence: ${runIds.join(', ')}\nCurrent instruction digest: ${instructionDigest}\n\nOnly existing allowlisted instruction files are changed. Human review and merge are required; no instructions are applied automatically.`);
      this.store.saveImprovement(improvement); this.out(improvement.pullRequest.url);
    }
    return improvement;
  }
  async tick(): Promise<void> {
    const existing = this.store.runs();
    for (const run of existing.filter(r => ['spec-review', 'implementation-review'].includes(r.status) || r.status === 'merged' && this.config.monitoring.enabled &&
      (!r.monitoring || !r.monitoring.passed && !r.monitoring.followupIssue)).slice(0, this.config.learning.maxRunsPerTick)) await this.observe(run);
    const tasks = await this.github.pending(this.config.learning.maxRunsPerTick);
    for (const task of tasks) {
      await this.start(task);
    }
    for (const run of this.store.runs().filter(r => !r.scorecard && r.sampling?.selected !== false && ['merged', 'blocked', 'failed'].includes(r.status)).slice(0, this.config.learning.maxRunsPerTick)) await this.score(run);
    const now = new Date(), day = now.toISOString().slice(0, 10);
    const previous = this.store.checkpoint<{ day: string; status: string }>('daily-improvement');
    if (now.getUTCHours() >= this.config.learning.improvementHourUtc && previous?.day !== day) {
      // Record the nominal day before starting. A crash cannot start another
      // expensive improvement batch automatically; inspect it or use improve.
      this.store.saveCheckpoint('daily-improvement', { day, status: 'started', at: now.toISOString() });
      await this.improve();
      this.store.saveCheckpoint('daily-improvement', { day, status: 'complete', at: clock() });
    }
  }
}
