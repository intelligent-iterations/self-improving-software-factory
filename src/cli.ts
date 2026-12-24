import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig } from './config.js';
import { object, text, type Task } from './contracts.js';
import { Store } from './store.js';
import { ContainerStages } from './runner.js';
import { GitHub } from './github.js';
import { Factory } from './factory.js';
import { dashboard } from './dashboard.js';
import { serveEvidence } from './evidence.js';
import { readRuntimeConfig } from './config.js';
import { auditHistory, renderHistory } from './history.js';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { runTrustedProcess } from 'ii-agent-runtime/pipeline';
import { cleanupDocker } from './docker-cleanup.js';

const help = `Self-improving software factory

  npm start -- run --issue 123               deliver an admitted GitHub issue to a reviewable PR
  npm start -- run --task task.json           deliver an explicitly supplied task to a PR
  npm start -- continue --run RUN_ID         check human spec approval and continue
  npm start -- score --run RUN_ID            observe merge, then independently grade the run
  npm start -- monitor --run RUN_ID          execute explicit post-merge monitoring checks
  npm start -- improve                       propose instruction edits from recurring failures
  npm start -- tick                          one bounded intake/approval/scoring/improvement cycle
  npm start -- dashboard                     generate the private interactive HTML report
  npm start -- serve-evidence                serve completed images/videos on the private interface
  npm start -- check-config                  validate settings without contacting providers
  npm start -- check-runtime                 check the selected runtime prerequisites
  npm start -- cleanup-docker --run ID --stage STAGE  reconcile one interrupted SDK target
  npm start -- collect-history --out DIR      freeze redacted local history, no model calls
  npm start -- audit-history --out DIR --plan  plan an audit of that frozen history
  npm start -- audit-history --out DIR --execute  explicitly send redacted history to your model
  npm start -- render-history --out DIR       render an existing audit without credentials

All commands accept --config config.json. The factory never merges a PR.
History commands use audit.example.json as their configuration template; collect/render need no config.
Local Docker uses the public runtime SDK and OpenTofu. Fleet is an optional configured backend.
Schedule tick externally; it runs once and exits. Provider keys stay on the coordinator.`;

export function runtimeProblems(found: { cli: boolean; daemon: boolean; tofu: boolean }): string[] {
  return [
    ...(!found.cli ? ['Install Docker: https://docs.docker.com/get-started/get-docker/'] : !found.daemon ? [
      'Docker did not answer on its standard socket, /var/run/docker.sock. Start Docker. If `docker info` already works for you, link the socket it uses:\n' +
      '    sudo ln -sf "$(docker context inspect --format \'{{.Endpoints.docker.Host}}\' | sed \'s|^unix://||\')" /var/run/docker.sock'] : []),
    ...(!found.tofu ? ['Install OpenTofu, so that `tofu version` works: https://opentofu.org/docs/intro/install/'] : []),
  ];
}
async function runCli(argv: string[], out: (line: string) => void, controlSignal: AbortSignal): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    config: { type: 'string' }, issue: { type: 'string' }, task: { type: 'string' },
    run: { type: 'string' }, help: { type: 'boolean' },
    stage: { type: 'string' },
    out: { type: 'string' }, since: { type: 'string' }, until: { type: 'string' }, days: { type: 'string' }, months: { type: 'string' },
    'codex-root': { type: 'string', multiple: true }, 'claude-root': { type: 'string', multiple: true },
    'skills-dir': { type: 'string', multiple: true }, guidance: { type: 'string', multiple: true }, 'probe-request': { type: 'string', multiple: true },
    'no-default-sources': { type: 'boolean' }, 'no-default-skills': { type: 'boolean' },
    plan: { type: 'boolean' }, execute: { type: 'boolean' }, workers: { type: 'string' },
    'max-batches': { type: 'string' }, 'max-cost-microusd': { type: 'string' },
  } });
  if (values.help || !positionals.length) { out(help); return; }
  const command = positionals[0];
  if (command === 'collect-history') {
    const directory = resolve(values.out ?? join(homedir(), '.local/state/self-improving-software-factory/history', new Date().toISOString().replaceAll(':', '-') + '-' + randomBytes(3).toString('hex')));
    const args = [fileURLToPath(new URL('../history/collect.py', import.meta.url)), '--out', directory];
    for (const name of ['since', 'until', 'days', 'months'] as const) if (values[name]) args.push('--' + name, values[name]);
    for (const name of ['codex-root', 'claude-root', 'skills-dir', 'guidance', 'probe-request'] as const) for (const value of values[name] ?? []) args.push('--' + name, value);
    for (const name of ['no-default-sources', 'no-default-skills'] as const) if (values[name]) args.push('--' + name);
    try { out(execFileSync(process.env.FACTORY_PYTHON ?? 'python3', args, { encoding: 'utf8', timeout: 300000, maxBuffer: 1048576 }).trim()); }
    catch { throw Error('History collection failed; verify Python 3, source paths, the requested date window and a new private output directory outside Git. No model was called.'); }
    return;
  }
  if (command === 'render-history') {
    if (!values.out) throw Error('Set --out to an existing private audit directory');
    out(renderHistory(resolve(values.out))); return;
  }
  if (command === 'audit-history' || command === 'check-runtime' || command === 'cleanup-docker') {
    const runtime = readRuntimeConfig(values.config ?? 'audit.config.json');
    if (command === 'audit-history') {
      if (!values.out || Boolean(values.plan) === Boolean(values.execute)) throw Error('Set --out and exactly one of --plan or --execute. API execution also requires --max-cost-microusd.');
      out(await auditHistory(runtime, { out: values.out, execute: Boolean(values.execute),
        ...(values.workers ? { workers: Number(values.workers) } : {}),
        ...(values['max-batches'] ? { maxBatches: Number(values['max-batches']) } : {}),
        ...(values['max-cost-microusd'] ? { maxCostMicrousd: Number(values['max-cost-microusd']) } : {}) }, out, { controlSignal }));
    } else if (command === 'cleanup-docker') {
      if (runtime.execution !== 'docker' || !values.run || !values.stage || !['reproduction', 'triage', 'spec', 'implementation', 'verification', 'review', 'score', 'improve', 'monitor', 'verification-checks', 'monitor-checks'].includes(values.stage)) throw Error('Select Docker and set an exact --run and --stage from the retained evidence');
      const store = new Store(values.out ? join(resolve(values.out), 'state') : runtime.stateDirectory);
      await store.locked(async () => out(await cleanupDocker(store, values.run!, values.stage!)));
    } else if (runtime.execution === 'docker') {
      // Match the SDK's isolated CLI environment, rather than accidentally
      // passing a workstation-only Docker context check.
      const request = { cwd: process.cwd(), env: { PATH: process.env.PATH ?? '', HOME: runtime.stateDirectory }, timeoutMs: 15000, maxOutputBytes: 8192 };
      const works = async (command: string, args: string[]) => { try { await runTrustedProcess({ ...request, command, args }); return true; } catch { return false; } };
      const [cli, daemon, tofu] = await Promise.all([works('docker', ['--version']), works('docker', ['info', '--format', '{{.ServerVersion}}']), works('tofu', ['version'])]);
      const problems = runtimeProblems({ cli, daemon, tofu });
      if (problems.length) throw Error('Fix these before running the factory:\n' + problems.map(problem => '- ' + problem).join('\n'));
      out('Docker and OpenTofu are ready. No worker or model request was started.');
    } else out('Fleet is selected. Configure your own control-plane credential, advertised image and per-stage credential grant; no private installation is bundled.');
    return;
  }
  const config = readConfig(values.config ?? 'config.json');
  if (command === 'check-config') { out('Configuration is valid. No provider was contacted.'); return; }
  const store = new Store(config.stateDirectory);
  const github = new GitHub(config);
  const factory = new Factory(config, store, new ContainerStages(config, store, { controlSignal, checkout: (commit, directory) => github.checkout(commit, directory) }), github, out);
  if (command === 'dashboard') { out(dashboard(store)); return; }
  if (command === 'serve-evidence') {
    const service = await serveEvidence(store, (config.execution === 'fleet' ? config.fleet!.gatewayAddress : '127.0.0.1'), config.evidence.port);
    out(`Serving browser evidence on private interface ${(config.execution === 'fleet' ? config.fleet!.gatewayAddress : '127.0.0.1')}:${config.evidence.port}. Use your tailnet ACL or authenticated HTTPS proxy.`);
    await new Promise<void>(resolve => { const stop = () => { void service.close().then(resolve); }; process.once('SIGINT', stop); process.once('SIGTERM', stop); });
    return;
  }
  await store.locked(async () => {
    if (command === 'run') {
      if (Boolean(values.issue) === Boolean(values.task)) throw Error('Use exactly one of --issue NUMBER or --task task.json');
      let task: Task;
      if (values.issue) task = await factory.github.task(Number(values.issue));
      else {
        const input = object(JSON.parse(readFileSync(values.task!, 'utf8')), 'task');
        task = { id: text(input.id, 'task id', 71), title: text(input.title, 'task title', 500), body: text(input.body, 'task body') };
      }
      const run = await factory.start(task); out(`${run.id}: ${run.status}`);
    } else if (command === 'continue' || command === 'score' || command === 'monitor') {
      if (!values.run) throw Error('Set --run RUN_ID from the run output or dashboard');
      const saved = store.run(values.run);
      const run = command === 'continue' && ['running', 'failed'].includes(saved.status)
        ? await factory.deliver(saved) : await factory.observe(saved);
      if (command === 'score') await factory.score(run, true);
      if (command === 'monitor') await factory.monitor(run);
      out(`${run.id}: ${run.status}`);
    } else if (command === 'improve') await factory.improve();
    else if (command === 'tick') await factory.tick();
    else throw Error(`Unknown command ${command}; use --help`);
    out(dashboard(store));
  });
}
export async function main(argv: string[], out = (line: string) => process.stdout.write(line + '\n')): Promise<void> {
  const stop = new AbortController(), cancel = () => stop.abort();
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
  try { await runCli(argv, out, stop.signal); }
  finally { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    let message = error instanceof Error ? error.message : 'Factory command failed';
    for (const name of ['OPENAI_API_KEY', 'GITHUB_TOKEN']) if (process.env[name]) message = message.replaceAll(process.env[name]!, '[redacted]');
    process.stderr.write(message + '\n'); process.exitCode = 1;
  });
}
