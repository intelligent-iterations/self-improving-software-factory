import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { copySource } from './copy-source.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'self-improving-factory-standalone-'));
const isolatedHome = join(root, 'empty-home'); mkdirSync(isolatedHome);
const destination = join(root, 'factory');
const env = { PATH: process.env.PATH, HOME: isolatedHome, CI: 'true', GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'false', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
  ...(process.env.RUNTIME_TARBALL ? { RUNTIME_TARBALL: process.env.RUNTIME_TARBALL } : {}) };
const run = (command, args, cwd = destination) => execFileSync(command, args, { cwd, env, stdio: 'inherit', timeout: 600000 });
try {
  copySource(source, destination);
  assert.equal(existsSync(join(destination, '.git')), false, 'standalone verification must not inherit repository metadata');
  const walk = directory => { for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.name.endsWith('.ts')) {
      const text = readFileSync(path, 'utf8');
      assert.ok(!/from\s+['"](?:\.\.\/){2}|ii-agent-runtime\/(?:src|dist|test)/.test(text), 'only installed runtime exports are allowed');
    }
  } };
  walk(join(destination, 'src'));
  if (env.RUNTIME_TARBALL) run('npm', ['install', '--no-audit', '--no-fund', '--save-exact', 'ii-agent-runtime@file:' + env.RUNTIME_TARBALL]);
  else run('npm', ['ci', '--no-audit', '--no-fund']);
  assert.equal(lstatSync(join(destination, 'node_modules/ii-agent-runtime')).isSymbolicLink(), false);
  run('npm', ['run', 'check']); run('npm', ['run', 'build']); run('npm', ['run', 'test:integration']);
  assert.equal(existsSync(join(destination, 'dist/test')), false, 'production build must exclude test fixtures');
  const example = JSON.parse(readFileSync(join(destination, 'config.example.json'), 'utf8'));
  for (const path of example.instructionPaths) assert.ok(existsSync(join(destination, 'templates', path)), 'default instruction paths must have copyable templates');
  run('node', ['dist/src/cli.js', '--help']);
  for (const path of ['history/collect.py', 'report/render.py', 'report/app.js', 'report/shell.html', 'report/style.css']) assert.ok(existsSync(join(destination, 'dist', path)), 'portable history/report assets must ship in the production build');
  assert.ok(!readFileSync(join(destination, 'package-lock.json'), 'utf8').includes('git+ssh://'), 'public dependency install must not require SSH credentials');
  console.log('Standalone package passed: empty home, installed runtime, checks, build, compiled CLI and workflow integration.');
} finally { rmSync(root, { recursive: true, force: true }); }
