/** Test-only SDK target and model transport. Real worker code runs inside the test's Fleet lease. */
import { cpSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { dockerTofuTarget, DockerTargetReference } from 'ii-agent-runtime/pipeline';
import type { RunnerDependencies } from '../src/runner.js';

export function dockerFixture(answer: (instructions: string, context: any) => unknown,
  options: { failCleanup?: boolean; attackStage?: boolean } = {}) {
  let generationRequests = 0, closed = 0;
  const processEnvironments: Array<Record<string, string>> = [];
  const dockerTarget: typeof dockerTofuTarget = settings => {
    const workspace = mkdtempSync(join(tmpdir(), 'factory-docker-target-fixture-'));
    let reference: DockerTargetReference | undefined, child: ChildProcessWithoutNullStreams | undefined;
    return {
      async provision(resources) {
        reference = { schemaVersion: 1, backend: 'docker-tofu', owner: randomBytes(16).toString('hex'), daemonId: 'fixture-daemon',
          implementationDigest: 'sha256:' + 'a'.repeat(64), resources, namespacePolicyImage: null, workspaceHelperImage: null };
        await settings.checkpoint?.({ phase: 'preparing', reference });
        await settings.checkpoint?.({ phase: 'provisioning', reference });
        return { workspace,
          run: async () => { throw Error('Unexpected one-shot command in fixture'); },
          async load(directory) { mkdirSync(join(workspace, 'repository')); cpSync(directory, join(workspace, 'repository'), { recursive: true }); },
          async setup() { return { exitCode: 0, seconds: 0, timedOut: false }; },
          async isolate() { throw Error('Stdio execution must not attach a worker network'); },
          async open(request) {
            const env = { PATH: process.env.PATH ?? '', HOME: workspace }; processEnvironments.push(env);
            const args = options.attackStage ? ['-e', 'process.stdout.write(JSON.stringify({id:1,path:"/tools/get-task",body:{stage:"improve"}})+"\\n");setTimeout(()=>{},10000)'] : request.args;
            child = spawn(options.attackStage ? process.execPath : request.command, args, { cwd: workspace, env, stdio: ['pipe', 'pipe', 'pipe'] });
            let diagnostic = '';
            child.stderr.on('data', b => { diagnostic += b.toString(); if (diagnostic.length > 65536) child?.kill('SIGKILL'); });
            const completion = new Promise<{ exitCode: number }>((resolve, reject) => {
              child!.once('error', reject); child!.once('close', code => resolve({ exitCode: code ?? 1 }));
            });
            const cancel = () => { child?.kill('SIGKILL'); };
            request.signal?.addEventListener('abort', cancel, { once: true });
            return { output: child.stdout, completion,
              write: bytes => new Promise<void>((resolve, reject) => child!.stdin.write(bytes, error => error ? reject(error) : resolve())),
              end: () => child!.stdin.end(),
              async close() { request.signal?.removeEventListener('abort', cancel); if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await completion; },
            };
          },
        };
      },
      async close() {
        if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'close'); }
        closed++; rmSync(workspace, { recursive: true, force: true });
        if (options.failCleanup) throw Error('Fixture cleanup could not be proven');
        if (reference) await settings.checkpoint?.({ phase: 'cleaned', reference });
      },
    };
  };
  const modelFetch: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/responses/input_tokens')) return Response.json({ object: 'response.input_tokens', input_tokens: 100 });
    generationRequests++;
    const body = JSON.parse(String(init?.body));
    const user = body.input.find((v: { role?: string }) => v.role === 'user');
    const context = JSON.parse(user.content).context;
    const value = answer(body.instructions, context);
    const response = { id: 'fixture-response', object: 'response', status: 'completed', model: body.model,
      output: [{ type: 'message', id: 'fixture-message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(value), annotations: [] }] }],
      usage: { input_tokens: 100, output_tokens: 100, total_tokens: 200, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
    return new Response('event: response.completed\ndata: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
  };
  return { dependencies: { dockerTarget, modelFetch } satisfies RunnerDependencies,
    generationRequests: () => generationRequests, closed: () => closed, processEnvironments };
}
