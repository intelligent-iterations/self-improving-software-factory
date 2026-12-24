import { copyFileSync, linkSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { dockerTofuTarget, executionServices, type DockerTargetCheckpoint, type ModelSession, type WorkerSession } from 'ii-agent-runtime/pipeline';
import { type ToolSession, canonicalJson } from 'ii-agent-runtime/runtime';
import { type Check, type RuntimeConfig, type StageInput, type StageOutput, type DockerProof } from './contracts.js';
import { Store, digest } from './store.js';
import { CODEX_FILES } from './codex-cli.js';

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** Public SDK execution target. No Fleet endpoint, host mounts, model keys, or worker network. */
export async function dockerStage(config: RuntimeConfig, store: Store, input: StageInput, workspace: string, source: string,
  tools: ToolSession, model: ModelSession, signal: AbortSignal, createTarget: typeof dockerTofuTarget = dockerTofuTarget, codexDirectory?: string): Promise<DockerProof> {
  const settings = config.docker;
  if (!settings || config.execution !== 'docker') throw Error('Docker execution is not configured');
  const deadlineMs = Date.now() + settings.timeoutSeconds * 1000;
  const remaining = () => { const milliseconds = deadlineMs - Date.now(); if (signal.aborted || milliseconds <= 0) throw Error('Docker stage deadline reached'); return milliseconds; };
  const id = input.runId + '-' + input.stage, jobId = `factory:${input.runId}:${input.stage}`;
  const parent = join(store.root, 'docker'); mkdirSync(parent, { recursive: true, mode: 0o700 });
  let checkpoint: DockerTargetCheckpoint | undefined;
  const lifecycle: DockerProof['lifecycle'] = [];
  const event = (kind: string) => lifecycle.push({ id: randomBytes(8).toString('hex'), kind, at: new Date().toISOString() });
  const target = createTarget({ parent,
    executablePath: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', services: executionServices,
    checkpoint: async value => { checkpoint = value; store.saveCheckpoint(id + '-docker-target', value); event(value.phase); } });
  let active: WorkerSession | undefined;
  try {
    // The repository may hold a file or link with this name. Copying through it would write outside the workspace.
    const codex = join(workspace, '.factory-codex'); rmSync(codex, { recursive: true, force: true });
    if (codexDirectory) for (const file of CODEX_FILES) {
      const destination = join(codex, file); mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      try { linkSync(join(codexDirectory, file), destination); } catch { copyFileSync(join(codexDirectory, file), destination); }
    }
    const worker = await target.provision({ image: settings.image, memoryMiB: settings.memoryMiB, cpu: settings.cpu,
      timeoutSeconds: settings.timeoutSeconds, configurationDigest: input.configurationDigest },
      { signal, deadlineMs });
    if (!worker.open) throw Error('The selected SDK target has no bounded duplex transport');
    try { await worker.load(workspace); } finally { rmSync(codex, { recursive: true, force: true }); }
    if ((input.checks.length || input.browser?.enabled) && settings.setup.length) {
      const setup = await worker.setup(settings.setup.map(c => [c.command, ...c.args].map(quote).join(' ')), {
        timeoutMs: Math.min(remaining(), settings.setup.reduce((n, c) => n + c.timeoutSeconds, 0) * 1000), signal });
      if (setup.exitCode || setup.timedOut) throw Error('Configured dependency setup failed before the model/tool transport was opened');
    }
    // The SDK starts the worker with no network. We use stdin/stdout rather than
    // attaching a bridge: only the trusted supervisor can call the model/tools.
    active = await worker.open({ command: 'env', args: ['FACTORY_TRANSPORT=stdio', 'FACTORY_STAGE=' + input.stage,
      'FACTORY_WORKSPACE=' + join(worker.workspace, 'repository'), 'node', '--input-type=module', '-e', source],
      timeoutMs: remaining(), maxInputBytes: 67108864, maxOutputBytes: 67108864, signal });
    event('running');
    let buffer = Buffer.alloc(0), sequence = 0, total = 0;
    for await (const chunk of active.output) {
      total += chunk.length;
      if (total > 67108864) throw Error('Worker protocol exceeds its total output limit');
      buffer = Buffer.concat([buffer, chunk]);
      let end: number;
      while ((end = buffer.indexOf(10)) >= 0) {
        const line = buffer.subarray(0, end); buffer = buffer.subarray(end + 1);
        if (line.length > 4194304) throw Error('Worker protocol frame exceeds 4 MiB');
        const request = JSON.parse(line.toString('utf8')) as { id: number; path: string; body: unknown };
        if (request.id !== ++sequence || sequence > 4096 || typeof request.path !== 'string') throw Error('Invalid worker protocol identity');
        let body: string;
        if (request.path === '/v1/responses') {
          if (Buffer.byteLength(JSON.stringify(request.body)) > config.model.maxInputBytesPerRequest ||
            (request.body as Record<string, unknown>)?.model !== config.model.name) throw Error('Model request exceeds its declared authority or byte budget');
          const response = await model.respond(request.body);
          if (!response.ok) { await response.body?.cancel(); throw Error('Configured model provider refused the worker request'); }
          // ModelSession enforces provider limits too; bound this transport independently.
          const reader = response.body?.getReader(); if (!reader) throw Error('Empty model response');
          const chunks: Uint8Array[] = []; let size = 0;
          try { for (;;) { const v = await reader.read(); if (v.done) break; size += v.value.length;
            if (size > Math.min(config.model.maxResponseBytes, 4000000)) throw Error('Model response exceeds its protocol limit'); chunks.push(v.value); } }
          finally { await reader.cancel(); }
          body = Buffer.concat(chunks).toString('utf8');
        } else if (/^\/tools\/[a-z-]+$/.test(request.path)) {
          body = JSON.stringify(await tools.invoke(request.path.slice('/tools/'.length), request.body, signal));
        } else throw Error('Worker requested an unsupported supervisor operation');
        const reply = Buffer.from(JSON.stringify({ id: request.id, body }) + '\n');
        if (reply.length > 4194304) throw Error('Supervisor reply exceeds 4 MiB');
        await active.write(reply);
        if (request.path === '/tools/submit-result') active.end();
      }
      if (buffer.length > 4194304) throw Error('Unterminated worker protocol frame exceeds 4 MiB');
    }
    if (buffer.length) throw Error('Worker protocol ended with incomplete evidence');
    const result = await active.completion;
    if (result.exitCode !== 0) throw Error('Docker worker did not finish successfully');
    event('finished');
  } finally {
    try { await active?.close(); } finally {
      await target.close();
    }
  }
  if (checkpoint?.phase !== 'cleaned') throw Error('SDK target cleanup was not confirmed');
  return { provider: 'docker-tofu', jobId, executionId: checkpoint.reference.owner, image: settings.image, cleanupProven: true,
    lifecycle, checkpointDigest: digest(canonicalJson(checkpoint)),
    observation: { at: new Date().toISOString(), runtimeAbsent: true, source: 'ii-agent-runtime.target.close' } };
}

/**
 * Runs each configured check in its own container, straight from the coordinator. No agent runs there and
 * no check shares files with another, so nothing can change the exit codes that decide whether work is published.
 */
export async function dockerChecks(config: RuntimeConfig, store: Store, input: StageInput, workspace: string, signal: AbortSignal,
  createTarget?: typeof dockerTofuTarget): Promise<StageOutput['checks']> {
  const results: StageOutput['checks'] = [];
  for (const check of input.checks) results.push(await dockerCheck(config, store, input, workspace, check, signal, createTarget));
  return results;
}
async function dockerCheck(config: RuntimeConfig, store: Store, input: StageInput, workspace: string, check: Check, signal: AbortSignal,
  createTarget: typeof dockerTofuTarget = dockerTofuTarget): Promise<StageOutput['checks'][number]> {
  const settings = config.docker;
  if (!settings) throw Error('Docker execution is not configured');
  const parent = join(store.root, 'docker'); mkdirSync(parent, { recursive: true, mode: 0o700 });
  const deadlineMs = Date.now() + settings.timeoutSeconds * 1000;
  const target = createTarget({ parent, executablePath: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', services: executionServices,
    checkpoint: async value => { store.saveCheckpoint(`${input.runId}-${input.stage}-checks-docker-target`, value); } });
  try {
    const worker = await target.provision({ image: settings.image, memoryMiB: settings.memoryMiB, cpu: settings.cpu,
      timeoutSeconds: settings.timeoutSeconds, configurationDigest: input.configurationDigest }, { signal, deadlineMs });
    if (!worker.open) throw Error('The selected SDK target has no bounded duplex transport');
    await worker.load(workspace);
    if (settings.setup.length) {
      const setup = await worker.setup(settings.setup.map(c => [c.command, ...c.args].map(quote).join(' ')), {
        timeoutMs: Math.max(1, Math.min(deadlineMs - Date.now(), settings.setup.reduce((n, c) => n + c.timeoutSeconds, 0) * 1000)), signal });
      if (setup.exitCode || setup.timedOut) throw Error('Configured dependency setup failed before the independent checks');
    }
    const root = join(worker.workspace, 'repository');
    const session = await worker.open({ command: 'sh', args: ['-c', 'cd "$1" && shift && HOME="$PWD" TMPDIR="$PWD" CI=true exec "$@" 2>&1', 'sh', root, check.command, ...check.args],
      timeoutMs: check.timeoutSeconds * 1000, maxInputBytes: 1, maxOutputBytes: 65536, signal });
    try {
      session.end(); const chunks: Uint8Array[] = [];
      for await (const chunk of session.output) chunks.push(chunk);
      const { exitCode } = await session.completion;
      return { command: check.command, args: check.args, exitCode, stdout: Buffer.concat(chunks).toString('utf8'), stderr: '', runBy: 'coordinator' };
    } finally { await session.close(); }
  } finally { await target.close(); }
}
