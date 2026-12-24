import { closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { canonicalJson, createGrant, defineTool, createToolSession, preflightTools, admitToolSession } from 'ii-agent-runtime/runtime';
import { openWorkerGateway } from 'ii-agent-runtime/tools';
import { openModel } from './model.js';
import { stageCredential } from './credential.js';
import { applyChanges, workspacePath } from './repository.js';
import { changeSet, object, type Config, type StageInput, type StageOutput, type StageRecord, type StageRunner, type FailedStage, type TraceEvent } from './contracts.js';
import { Fleet, type FleetDependencies } from './fleet.js';
import { digest, Store } from './store.js';
import { executionSettings, type RuntimeConfig } from './contracts.js';
import { dockerChecks, dockerStage } from './docker-stage.js';
import { codexCli, CODEX_VERSION } from './codex-cli.js';
import type { dockerTofuTarget } from 'ii-agent-runtime/pipeline';

export interface RunnerDependencies extends FleetDependencies { modelFetch?: typeof fetch; codexDirectory?: string; dockerTarget?: typeof dockerTofuTarget; controlSignal?: AbortSignal;
  /** Writes the files of one commit into a directory. Needed only for stages that name a commit. */
  checkout?: (commit: string, directory: string) => Promise<void> }
export class StageFailure extends Error {
  constructor(readonly record: FailedStage) { super(record.error); }
}
export function validateOutput(raw: unknown): StageOutput {
  const value = object(raw, 'stage output');
  const changes = changeSet(value.changes);
  if (value.complete !== true || !Array.isArray(value.events) || value.events.length > 1000 || !Array.isArray(value.checks)) throw Error('Stage evidence is incomplete or exceeds its limit');
  const ids = new Set<string>();
  for (const raw of value.events) {
    const event = object(raw);
    if (typeof event.id !== 'string' || !/^E[0-9]{4}$/.test(event.id) || ids.has(event.id) || typeof event.type !== 'string') throw Error('Invalid trace event identity');
    ids.add(event.id);
  }
  if (!Array.isArray(value.artifacts) || value.artifacts.length > 9) throw Error('Invalid artifact manifest');
  return { value: object(value.value, 'stage result'), changes, events: value.events as StageOutput['events'], artifacts: value.artifacts as StageOutput['artifacts'],
    checks: value.checks.map(raw => {
      const c = object(raw);
      if (typeof c.command !== 'string' || !Array.isArray(c.args) || !c.args.every(a => typeof a === 'string') || !Number.isInteger(c.exitCode) || typeof c.stdout !== 'string' || typeof c.stderr !== 'string' || c.runBy !== undefined) throw Error('Invalid check evidence');
      return c as unknown as StageOutput['checks'][number];
    }), complete: true };
}
export class ContainerStages implements StageRunner {
  constructor(private config: RuntimeConfig, private store: Store, private deps: RunnerDependencies = {}) {}
  async execute(input: StageInput, outerSignal: AbortSignal): Promise<StageRecord> {
    if (outerSignal.aborted || this.deps.controlSignal?.aborted) throw Error('Coordinator stopped before starting another agent stage');
    const id = `${input.runId}-${input.stage}`;
    const jobId = `factory:${input.runId}:${input.stage}`;
    const recovered = this.store.readEvidence<StageRecord>(id);
    if (recovered) {
      if (recovered.inputDigest !== digest(canonicalJson(input)) || recovered.configurationDigest !== input.configurationDigest || recovered.proof.jobId !== jobId || recovered.proof.cleanupProven !== true) throw Error('Stored stage evidence does not match this invocation');
      return recovered;
    }
    if (this.store.hasEvidence(id + '-intent')) throw Error(`Stage ${id} already has a submission intent. Inspect its recorded execution; do not resubmit uncertain work.`);
    const milliseconds = (executionSettings(this.config).timeoutSeconds + (this.config.execution === 'fleet' ? 180 : 0)) * 1000;
    const signal = AbortSignal.any([outerSignal, ...(this.deps.controlSignal ? [this.deps.controlSignal] : []), AbortSignal.timeout(milliseconds)]);
    const deadlineMs = Date.now() + milliseconds;
    const model = openModel(this.config.model, signal, this.deps.modelFetch, this.config.agent);
    const subject = id;
    const nonce = randomBytes(32).toString('hex');
    const collector = this.store.artifactCollector(id);
    const source = readFileSync(new URL('../worker/agent.mjs', import.meta.url), 'utf8');
    const browserSource = input.browser?.enabled ? readFileSync(new URL('../worker/browser.mjs', import.meta.url), 'utf8') : '';
    const codexSource = this.config.agent === 'codex' ? readFileSync(new URL('../worker/codex.mjs', import.meta.url), 'utf8') : '';
    const workerDigest = digest(source + browserSource + (codexSource && CODEX_VERSION + codexSource));
    let submitted: StageOutput | undefined;
    const operation = (name: string, properties: Record<string, unknown>, required: string[], execute: (args: Readonly<Record<string, unknown>>) => unknown) => defineTool({
      name, credential: { provider: 'factory', resource: id, key: 'per-stage', assignment: 'coordinator' },
      operation: { provider: 'factory', id: name, description: name === 'get-task' ? 'Read the immutable task for this agent stage' : 'Submit complete bounded stage evidence',
        resourceFields: ['stage'], inputSchema: { type: 'object', additionalProperties: false,
          properties: { stage: { type: 'string' }, ...properties }, required: ['stage', ...required] },
        execute: async args => execute(args) },
    });
    const { files: _files, ...assignment } = input;
    const get = operation('get-task', {}, [], () => ({ ...assignment, model: this.config.model.name, maxTurns: this.config.model.maxRequestsPerStage,
      ...(this.config.model.auth === 'api-key' ? { maxOutputTokens: this.config.model.maxOutputTokensPerRequest } : {}), ...(browserSource ? { browserSource } : {}),
      ...(codexSource ? { codex: { version: CODEX_VERSION, source: codexSource } } : {}) }));
    const submit = operation('submit-result', { result: { type: 'object' } }, ['result'], args => {
      if (submitted) throw Error('This stage already submitted a result');
      const candidate = validateOutput(args.result);
      if (canonicalJson(candidate.events) !== canonicalJson(recordedEvents)) throw Error('Submitted trace differs from the events already retained');
      if (canonicalJson(candidate.artifacts) !== canonicalJson(collector.completed())) throw Error('Submitted artifact manifest differs from the retained files');
      this.store.evidence(id + '-submitted', { inputDigest: digest(canonicalJson(input)), output: candidate });
      submitted = candidate;
      return { accepted: true };
    });
    let eventCount = 0, eventBytes = 0;
    const recordedEvents: TraceEvent[] = [];
    const recordEvent = operation('record-event', { event: { type: 'object' } }, ['event'], args => {
      const event = object(args.event);
      if (++eventCount > 1000 || event.id !== `E${String(eventCount).padStart(4, '0')}`) throw Error('Trace events must arrive once in order');
      eventBytes += Buffer.byteLength(canonicalJson(event));
      if (eventBytes > 524288) throw Error('Trace exceeds 512 KiB; reduce task scope');
      this.store.evidence(`${id}-${event.id}`, event);
      recordedEvents.push(event as TraceEvent);
      return { retained: true };
    });
    const retainArtifact = defineTool({ name: 'retain-artifact', credential: { provider: 'factory', resource: id, key: 'per-stage', assignment: 'coordinator' },
      operation: { provider: 'factory', id: 'retain-artifact', description: 'Retain one bounded chunk of browser evidence', resourceFields: ['stage', 'path'],
        inputSchema: { type: 'object', additionalProperties: false, properties: { stage: { type: 'string' }, path: { type: 'string' },
          offset: { type: 'integer', minimum: 0 }, data: { type: 'string', maxLength: 350000 }, last: { type: 'boolean' }, sha256: { type: 'string', maxLength: 64 } },
          required: ['stage', 'path', 'offset', 'data', 'last', 'sha256'] },
        execute: async args => collector.append(String(args.path), Number(args.offset), String(args.data), args.last === true, String(args.sha256)) ?? { accepted: true } } });
    let folder = '', workspace = '', archive = '';
    // Fleet workers fetch the whole workspace here. Any worker can fetch an original file, to undo an edit outside its writable paths.
    const readSource = operation('read-source', { path: { type: 'string', maxLength: 1000 }, offset: { type: 'integer', minimum: 0 } }, ['path', 'offset'], args => {
      const path = args.path === '' ? archive : workspacePath(workspace, String(args.path));
      if (!path || !lstatSync(path, { throwIfNoEntry: false })?.isFile()) return { missing: true };
      const fd = openSync(path, 'r');
      try {
        const size = fstatSync(fd).size, chunk = Buffer.alloc(262144), read = readSync(fd, chunk, 0, chunk.length, Number(args.offset));
        return { data: chunk.subarray(0, read).toString('base64'), last: Number(args.offset) + read >= size };
      } finally { closeSync(fd); }
    });
    const tools = [get, submit, recordEvent, readSource, ...(input.browser?.enabled ? [retainArtifact] : [])];
    const session = createToolSession({ subject, tools,
      grants: tools.map(tool => createGrant({ subject, tool, resources: tool === retainArtifact ? { stage: [input.stage],
        path: [...Array.from({ length: 8 }, (_, i) => `screenshot-${i + 1}.png`), 'browser.mp4'] } : { stage: [input.stage] } })),
      context: { executionId: id, attemptId: '1', inputDigest: digest(canonicalJson(input)), deadlineMs, signal },
      resolveCredential: async () => ({ values: { nonce }, expiresAt: deadlineMs }),
    });
    const report = await preflightTools(session, { inspectors: [], signal });
    admitToolSession(session, report, []);
    let gateway: Awaited<ReturnType<typeof openWorkerGateway>> | undefined;
    let removeCredential: (() => Promise<void>) | undefined;
    // Fetched before the submission intent, so a failed download can simply be retried.
    const codexDirectory = codexSource ? this.deps.codexDirectory ?? await codexCli(this.config.stateDirectory, signal) : undefined;
    const staging = join(this.store.root, 'workspaces'); mkdirSync(staging, { recursive: true, mode: 0o700 });
    folder = mkdtempSync(join(staging, 'stage-')); workspace = join(folder, 'repository'); mkdirSync(workspace);
    try {
      if (input.commit) {
        if (!this.deps.checkout) throw Error('This stage needs a repository checkout');
        await this.deps.checkout(input.commit, workspace);
      }
      applyChanges(workspace, input.files);
      // Retain intent before submission. An interrupted stage is never silently
      // re-submitted with a different token under the same Fleet job identity.
      this.store.evidence(id + '-intent', { jobId, inputDigest: digest(canonicalJson(input)), configurationDigest: input.configurationDigest, workerDigest, execution: this.config.execution });
      let proof: StageRecord['proof'];
      if (this.config.execution === 'docker') {
        proof = await dockerStage(this.config, this.store, input, workspace, source, session, model, signal, this.deps.dockerTarget, codexDirectory);
      } else {
        const fleet = this.config.fleet;
        if (!fleet) throw Error('Fleet execution is not configured');
        gateway = await openWorkerGateway({ address: fleet.gatewayAddress, grants: [], tools: session, model, signal });
        archive = join(folder, 'workspace.tar.gz');
        execFileSync('tar', ['-czf', archive, '-C', workspace, '.'], { env: { PATH: process.env.PATH, COPYFILE_DISABLE: '1' }, timeout: 300000 });
        const credentialScope = 'factory-' + randomBytes(16).toString('hex');
        removeCredential = await stageCredential(fleet.gatewayCredential, jobId, credentialScope, gateway.token);
        proof = await new Fleet(fleet, this.deps).run(jobId, source, { endpoint: gateway.endpoint, credentialScope }, signal);
      }
      if (!submitted) throw Error(`Execution ${jobId} ended without submitting complete evidence`);
      if (this.config.execution === 'docker' && ['verification', 'monitor'].includes(input.stage) && input.checks.length)
        submitted = { ...submitted, checks: [...submitted.checks, ...await dockerChecks(this.config, this.store, input, workspace,
          AbortSignal.any([outerSignal, ...(this.deps.controlSignal ? [this.deps.controlSignal] : [])]), this.deps.dockerTarget)] };
      const record: StageRecord = { stage: input.stage, inputDigest: digest(canonicalJson(input)), instructionsDigest: input.instructionsDigest,
        configurationDigest: input.configurationDigest, model: this.config.model.name, workerDigest, output: submitted, proof, usage: model.snapshot() };
      this.store.evidence(id, record);
      return record;
    } catch (error) {
      const failure: FailedStage = { stage: input.stage, inputDigest: digest(canonicalJson(input)), instructionsDigest: input.instructionsDigest,
        events: recordedEvents, error: error instanceof Error ? error.message : `Stage ${input.stage} failed`,
        ...(submitted ? { submitted } : {}), usage: model.snapshot(), complete: false };
      this.store.evidence(id + '-failure', failure); throw new StageFailure(failure);
    } finally {
      collector.close(); await gateway?.close();
      await removeCredential?.();
      rmSync(folder, { recursive: true, force: true });
    }
  }
}
