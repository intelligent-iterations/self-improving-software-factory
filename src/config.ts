import { readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { dirname, resolve, posix } from 'node:path';
import { homedir } from 'node:os';
import { object, safePath, within, type Config, type RuntimeConfig } from './contracts.js';

export function privateIPv4(value: unknown): value is string {
  if (typeof value !== 'string' || !isIPv4(value)) return false;
  const [a, b] = value.split('.').map(Number);
  return a === 127 || a === 10 || a === 172 && b! >= 16 && b! <= 31 || a === 192 && b === 168 || a === 100 && b! >= 64 && b! <= 127;
}

export function validateConfig(input: unknown, directory = process.cwd()): Config {
  const d = object(input, 'configuration');
  const errors: string[] = [];
  const check = (ok: unknown, message: string) => { if (!ok) errors.push(message); };
  const integer = (v: unknown, min: number, max: number) => Number.isSafeInteger(v) && Number(v) >= min && Number(v) <= max;
  const section = (name: string): Record<string, unknown> => {
    try { return object(d[name] ?? {}, name); }
    catch { errors.push(`${name}: provide an object`); return {}; }
  };
  const runtime = runtimeSections(d, directory, errors);
  const l = section('learning');
  const b = section('browser'), monitoring = section('monitoring');
  const evidence = section('evidence');
  check(typeof d.repository === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(d.repository) && !d.repository.includes('YOUR-'), 'repository: set OWNER/REPOSITORY');
  check(typeof d.baseBranch === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/.test(d.baseBranch) && !d.baseBranch.includes('..') && !d.baseBranch.endsWith('/'), 'baseBranch: set a Git branch name');
  check(typeof d.intakeLabel === 'string' && /^[A-Za-z0-9 _-]{1,50}$/.test(d.intakeLabel), 'intakeLabel: set the label used to admit issues');
  for (const name of ['includePaths', 'writablePaths', 'instructionPaths']) {
    const list = d[name];
    check(Array.isArray(list) && list.length > 0 && list.length <= 64 && list.every(path => safePath(path) || name === 'includePaths' && path === '.') && new Set(list).size === list.length, `${name}: provide 1–64 unique safe relative paths`);
  }
  if (Array.isArray(d.writablePaths) && Array.isArray(d.instructionPaths))
    check(!d.instructionPaths.some(p => typeof p === 'string' && within(p, d.writablePaths as string[])), 'writablePaths: exclude instructionPaths; only the improvement stage may propose instruction edits');
  check(d.policyPath === null || safePath(d.policyPath) && Array.isArray(d.instructionPaths) && d.instructionPaths.includes(d.policyPath), 'policyPath: use null or an existing JSON file included in instructionPaths');
  check(typeof d.allowTriageReproduction === 'boolean', 'allowTriageReproduction: use true or false');
  check(integer(evidence.port, 1024, 65535), 'evidence.port: use 1024–65535');
  if (evidence.baseUrl !== null) {
    try {
      const url = new URL(String(evidence.baseUrl));
      check(!url.username && !url.password && !url.search && !url.hash && url.pathname.endsWith('/') &&
        (url.protocol === 'https:' || url.protocol === 'http:' && privateIPv4(url.hostname)), 'evidence.baseUrl: use null, or a trusted HTTPS/private-IPv4 HTTP URL ending in /');
    } catch { errors.push('evidence.baseUrl: use null or your on-prem evidence URL'); }
  }
  check(Array.isArray(d.checks) && d.checks.length > 0 && d.checks.length <= 8 && d.checks.every(v => {
    const c = v as Record<string, unknown>;
    return c && typeof c.command === 'string' && /^[A-Za-z0-9_./-]{1,120}$/.test(c.command) &&
      Array.isArray(c.args) && c.args.length <= 32 && c.args.every(a => typeof a === 'string' && a.length <= 1024 && !a.includes('\0')) && integer(c.timeoutSeconds, 1, 300);
  }), 'checks: provide 1–8 fixed commands, argument arrays and 1–300 second timeouts');
  const validCheck = (v: unknown) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const c = v as Record<string, unknown>;
    return typeof c.command === 'string' && /^[A-Za-z0-9_./-]{1,120}$/.test(c.command) && Array.isArray(c.args) &&
      c.args.length <= 32 && c.args.every(a => typeof a === 'string' && a.length <= 1024 && !a.includes('\0')) && integer(c.timeoutSeconds, 1, 300);
  };
  check(typeof b.enabled === 'boolean' && typeof b.recordVideo === 'boolean', 'browser.enabled and browser.recordVideo: use true or false');
  for (const name of ['executable', 'ffmpeg']) check(typeof b[name] === 'string' && /^[A-Za-z0-9_./-]{1,120}$/.test(String(b[name])), `browser.${name}: set an executable name or absolute path`);
  try {
    const origin = new URL(String(b.origin));
    check(!origin.username && !origin.password && origin.pathname === '/' && !origin.search && !origin.hash &&
      (origin.protocol === 'https:' || origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname)), 'browser.origin: use an HTTPS origin, or HTTP localhost inside the worker');
  } catch { errors.push('browser.origin: set the application origin'); }
  check(b.start === undefined || validCheck(b.start), 'browser.start: provide a fixed server command, args and startup timeout');
  check(typeof monitoring.enabled === 'boolean' && Array.isArray(monitoring.checks) && monitoring.checks.length <= 8 &&
    monitoring.checks.every(validCheck) && (!monitoring.enabled || monitoring.checks.length > 0), 'monitoring: set enabled and up to 8 fixed checks (at least one when enabled)');
  check(typeof monitoring.regressionLabel === 'string' && /^[A-Za-z0-9 _-]{1,50}$/.test(monitoring.regressionLabel), 'monitoring.regressionLabel: set the persistent label used to reconcile regression issues');
  for (const [name, min, max] of [['lookbackHours', 1, 168], ['maxRunsPerTick', 1, 100], ['maxFailuresPerCycle', 2, 100], ['minimumDistinctFailures', 2, 20], ['maxStagesPerTick', 1, 100]] as const)
    check(integer(l[name], min, max), `learning.${name}: use ${min}–${max}`);
  check(integer(l.improvementHourUtc, 0, 23), 'learning.improvementHourUtc: use a UTC hour from 0–23');
  check(integer(l.maxAttemptsPerIssue, 1, 10), 'learning.maxAttemptsPerIssue: use 1–10');
  check(typeof l.sampleRate === 'number' && l.sampleRate > 0 && l.sampleRate <= 1, 'learning.sampleRate: use greater than 0 and at most 1 (1 evaluates every run)');
  check(typeof l.failureThreshold === 'number' && l.failureThreshold >= 0 && l.failureThreshold < 1, 'learning.failureThreshold: use 0–less than 1');
  if (errors.length) throw Error('Fix these configuration settings:\n' + errors.map(e => `- ${e}`).join('\n'));
  const config = { ...structuredClone(d), ...runtime } as unknown as Config;
  return config;
}
export function readConfig(path: string): Config {
  let input: unknown;
  try { input = JSON.parse(readFileSync(path, 'utf8')); }
  catch { throw Error(`Cannot read ${path} as JSON. Copy config.example.json to config.json and edit its settings.`); }
  return validateConfig(input, dirname(resolve(path)));
}

const localPath = (directory: string, value: string) => value.startsWith('~/') ? resolve(homedir(), value.slice(2)) : resolve(directory, value);
function runtimeSections(d: Record<string, unknown>, directory: string, errors: string[]): RuntimeConfig {
  const check = (ok: unknown, message: string) => { if (!ok) errors.push(message); };
  const integer = (v: unknown, min: number, max: number) => Number.isSafeInteger(v) && Number(v) >= min && Number(v) <= max;
  const section = (name: string) => { try { return object(d[name] ?? {}, name); } catch { errors.push(name + ': provide an object'); return {}; } };
  const m = section('model'), f = section('fleet'), docker = section('docker');
  const backend = d.execution ?? (d.fleet ? 'fleet' : 'docker');
  check(backend === 'docker' || backend === 'fleet', 'execution: use docker or fleet');
  const agent = d.agent ?? 'built-in';
  check(agent === 'codex' || agent === 'built-in', 'agent: use codex or built-in');
  check(agent !== 'codex' || backend === 'docker', 'agent: codex needs execution docker; Fleet workers use built-in');
  check(agent !== 'codex' || Number(docker.memoryMiB) >= 1536, 'docker.memoryMiB: use at least 1536 with agent codex, whose files sit in the container’s memory');
  check(d.schemaVersion === 1, 'schemaVersion: use 1');
  check(typeof d.stateDirectory === 'string' && !!d.stateDirectory, 'stateDirectory: set a private local directory');
  const validCheck = (v: unknown) => { if (!v || typeof v !== 'object' || Array.isArray(v)) return false; const c = v as Record<string, unknown>;
    return typeof c.command === 'string' && /^[A-Za-z0-9_./-]{1,120}$/.test(c.command) && Array.isArray(c.args) && c.args.length <= 32 && c.args.every(a => typeof a === 'string' && a.length <= 1024 && !a.includes('\0')) && integer(c.timeoutSeconds, 1, 300); };
  check(typeof m.name === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(m.name), 'model.name: set an OpenAI Responses model');
  check(m.auth === 'api-key' || m.auth === 'codex', 'model.auth: use api-key or codex');
  check(m.codexAuthFile === null || typeof m.codexAuthFile === 'string' && m.codexAuthFile.length > 0, 'model.codexAuthFile: use null for the coordinator’s Codex home, or a private auth.json path');
  check(integer(m.maxInputBytesPerRequest, 4096, 1048576), 'model.maxInputBytesPerRequest: use 4096–1048576');
  check(integer(m.maxResponseBytes, 4096, 4194304), 'model.maxResponseBytes: use 4096–4194304');
  for (const name of ['inputMicrousdPerMillionTokens', 'outputMicrousdPerMillionTokens', 'maxCostMicrousdPerStage'])
    check(integer(m[name], 1, 100000000), `model.${name}: set a positive micro-USD amount, at most 100000000`);
  check(integer(m.maxRequestsPerStage, 1, 64), 'model.maxRequestsPerStage: use 1–64');
  check(integer(m.maxInputTokensPerRequest, 1024, 128000), 'model.maxInputTokensPerRequest: use 1024–128000');
  check(integer(m.maxOutputTokensPerRequest, 256, 16000), 'model.maxOutputTokensPerRequest: use 256–16000');

  if (backend === 'fleet') {
  try {
    const url = new URL(String(f.url));
    check(!url.username && !url.password && !url.search && !url.hash && url.pathname === '/' &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))), 'fleet.url: use HTTPS, or HTTP on localhost');
  } catch { errors.push('fleet.url: set the Fleet control-plane URL'); }
  check(typeof f.credentialFile === 'string' && !f.credentialFile.includes('/PATH/TO/'), 'fleet.credentialFile: set the private Fleet credential file');
  check(privateIPv4(f.gatewayAddress), 'fleet.gatewayAddress: set this coordinator’s specific private IPv4 address, reachable from workers');
  const credential = f.gatewayCredential && typeof f.gatewayCredential === 'object' && !Array.isArray(f.gatewayCredential) ? f.gatewayCredential as Record<string, unknown> : {};
  check(typeof credential.capability === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(credential.capability), 'fleet.gatewayCredential.capability: name the Fleet read-only tagged credential grant');
  check(typeof credential.guestDirectory === 'string' && /^\/[A-Za-z0-9_./-]+$/.test(credential.guestDirectory) && posix.normalize(credential.guestDirectory) === credential.guestDirectory && credential.guestDirectory !== '/', 'fleet.gatewayCredential.guestDirectory: set the absolute container mount path for that grant');
  check(validCheck(credential.provision) && !String((credential.provision as Record<string, unknown> | undefined)?.command).includes('PATH/TO'), 'fleet.gatewayCredential.provision: provide a fixed credential provisioner command, args and timeout');
  check(typeof f.image === 'string' && /^[A-Za-z0-9._:/-]+@sha256:[a-f0-9]{64}$/.test(f.image), 'fleet.image: use an immutable Node 22 image advertised by your Fleet');
  check(typeof f.profile === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(f.profile), 'fleet.profile: set an installed direct-command profile');
  for (const [name, min, max] of [['ramMb', 256, 16384], ['cpu', 1, 8], ['diskGb', 1, 40], ['timeoutSeconds', 30, 1800], ['pollSeconds', 1, 60]] as const)
    check(integer(f[name], min, max), `fleet.${name}: use ${min}–${max}`);

    check(d.docker === undefined, 'docker: omit when execution is fleet');
  } else {
    check(d.fleet === undefined, 'fleet: omit when execution is docker; no private Fleet service is required');
    check(typeof docker.image === 'string' && /^[A-Za-z0-9._:/-]+@sha256:[a-f0-9]{64}$/.test(docker.image), 'docker.image: use an immutable Node 22 image');
    check(integer(docker.memoryMiB, 256, 16384) && integer(docker.cpu, 1, 8) && integer(docker.timeoutSeconds, 30, 1800), 'docker: set memoryMiB (256–16384), cpu (1–8), timeoutSeconds (30–1800)');
    check(Array.isArray(docker.setup) && docker.setup.length <= 8 && docker.setup.every(validCheck), 'docker.setup: provide up to eight fixed dependency-setup commands, or []');
  }
  const result = structuredClone({schemaVersion: d.schemaVersion, stateDirectory: d.stateDirectory, execution: backend, agent, model: m,
    ...(backend === 'fleet' ? {fleet: f} : {docker})}) as unknown as RuntimeConfig;
  if (typeof result.stateDirectory === 'string') result.stateDirectory = localPath(directory, result.stateDirectory);
  if (result.fleet && typeof result.fleet.credentialFile === 'string') result.fleet.credentialFile = localPath(directory, result.fleet.credentialFile);
  if (result.model.codexAuthFile && typeof result.model.codexAuthFile === 'string') result.model.codexAuthFile = localPath(directory, result.model.codexAuthFile);
  return result;
}
export function validateRuntimeConfig(input: unknown, directory = process.cwd()): RuntimeConfig {
  const errors: string[] = [], result = runtimeSections(object(input, 'configuration'), directory, errors);
  if (errors.length) throw Error('Fix these configuration settings:\n' + errors.map(e => '- ' + e).join('\n'));
  return result;
}
export function readRuntimeConfig(path: string): RuntimeConfig {
  let input: unknown; try { input = JSON.parse(readFileSync(path, 'utf8')); } catch { throw Error('Cannot read runtime configuration as JSON: ' + path); }
  return validateRuntimeConfig(input, dirname(resolve(path)));
}
