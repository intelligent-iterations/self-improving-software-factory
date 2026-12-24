// Runs one stage inside its container: loads the task, runs the fixed checks, hands the
// work to an agent (the Codex CLI, or the small built-in loop) and submits the evidence.
// The coordinator owns model credentials and every external operation.
import { appendFile, mkdtemp, mkdir, readFile, readlink, symlink, writeFile, readdir, rename, rm, lstat, chmod } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';

const endpoint = process.env.FACTORY_GATEWAY;
const stdio = process.env.FACTORY_TRANSPORT === 'stdio';
const token = stdio ? null : (await readFile(process.env.FACTORY_TOKEN_FILE, 'utf8')).trim();
const pending = new Map(); let sequence = 0;
const replies = stdio ? createInterface({ input: process.stdin, crlfDelay: Infinity }) : null;
replies?.on('line', line => {
  try {
    if (Buffer.byteLength(line) > 4194304) throw Error('Supervisor frame exceeds 4 MiB');
    const reply = JSON.parse(line), waiter = pending.get(reply.id);
    if (!waiter || typeof reply.body !== 'string') throw Error('Invalid supervisor frame');
    pending.delete(reply.id); waiter.resolve(reply.body);
  } catch (error) { for (const waiter of pending.values()) waiter.reject(error); pending.clear(); replies.close(); }
});
replies?.on('close', () => { for (const waiter of pending.values()) waiter.reject(Error('Supervisor transport closed')); pending.clear(); });
const signal = AbortSignal.timeout(1800000);
const events = [];
let eventBytes = 0;
const event = async (type, value) => {
  const record = { id: `E${String(events.length + 1).padStart(4, '0')}`, timestamp: new Date().toISOString(), type, ...value };
  eventBytes += Buffer.byteLength(JSON.stringify(record));
  if (events.length >= 1000 || eventBytes > 400000) throw Error('Complete trace exceeds the evidence limit; reduce task scope');
  events.push(record);
  await request('/tools/record-event', { stage: process.env.FACTORY_STAGE, event: record });
};
async function request(path, body) {
  if (stdio) return await new Promise((resolve, reject) => {
    const id = ++sequence; pending.set(id, { resolve, reject });
    const frame = JSON.stringify({ id, path, body }) + '\n';
    if (Buffer.byteLength(frame) > 4194304) { pending.delete(id); reject(Error('Worker frame exceeds 4 MiB')); return; }
    process.stdout.write(frame, error => { if (error) { pending.delete(id); reject(Error('Worker transport interrupted')); } });
  });
  const response = await fetch(endpoint + path, { method: 'POST', signal,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) throw Error(`Runtime gateway refused ${path} (HTTP ${response.status})`);
  const result = await response.text();
  if (Buffer.byteLength(result) > 4194304) throw Error('Gateway response exceeds 4 MiB');
  return result;
}
const credential = path => /(?:^|\/)\.env(?!\.(?:example|sample|template)$)(?:\.[^/]*)?(?:\/|$)|\.(?:pem|key|p12|pfx)$/i.test(path);
const safe = path => typeof path === 'string' && path.length > 0 && path.length <= 1000 && !/[\u0000-\u001f\u007f\\]|\p{Surrogate}/u.test(path) &&
  path.split('/').every(p => p && !['.', '..', 'node_modules', 'dist', '__proto__', 'prototype', 'constructor'].includes(p) && p.toLowerCase() !== '.git') && !credential(path);
const within = (path, roots) => roots.some(root => root === '.' || path === root || path.startsWith(root + '/'));
const hash = value => createHash('sha256').update(value).digest('hex');
// Every file and link in the workspace, without installed packages: path -> fingerprint.
async function survey(root, directory = '', found = new Map()) {
  for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
    const path = directory ? directory + '/' + entry.name : entry.name;
    if (entry.isDirectory()) { if (!['node_modules', '.git'].includes(entry.name)) await survey(root, path, found); }
    else if (entry.isSymbolicLink()) found.set(path, 'link:' + await readlink(join(root, path)));
    else if (entry.isFile()) found.set(path, hash(await readFile(join(root, path))));
  }
  return found;
}
// Large repositories get a summary here; the agent can still list and open everything.
function listing(paths) {
  const sorted = [...paths].sort();
  if (sorted.length <= 400) return sorted;
  const folders = {};
  for (const path of sorted) { const top = path.includes('/') ? path.split('/').slice(0, 2).join('/').replace(/\/[^/]*\.[^/]*$/, '') + '/' : path; folders[top] = (folders[top] ?? 0) + 1; }
  return { total: sorted.length, filesByFolder: Object.fromEntries(Object.entries(folders).slice(0, 300)) };
}
async function regular(root, path, create = false) {
  if (!safe(path)) throw Error('Unsafe workspace path');
  const segments = path.split('/');
  for (let i = 1; i <= segments.length; i++) {
    const current = join(root, ...segments.slice(0, i));
    try { if ((await lstat(current)).isSymbolicLink()) throw Error('Workspace symlinks are not supported'); }
    catch (e) { if (e.code !== 'ENOENT' || !create) throw e; }
  }
  return join(root, path);
}
async function command(root, check) {
  return await new Promise((resolve, reject) => {
    const child = spawn(check.command, check.args, { cwd: root, env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, CI: 'true' },
      detached: true, stdio: ['ignore', 'pipe', 'pipe'], signal: AbortSignal.timeout(check.timeoutSeconds * 1000) });
    let stdout = '', stderr = '', size = 0, failure;
    const append = (field, data) => {
      size += data.length;
      if (size > 65536) { failure = Error('Check output exceeds 64 KiB; evidence was not truncated'); try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
      else if (field === 'stdout') stdout += data; else stderr += data;
    };
    child.stdout.on('data', data => append('stdout', data));
    child.stderr.on('data', data => append('stderr', data));
    child.on('error', error => { failure = error; });
    child.on('close', code => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      if (failure) reject(failure);
      else resolve({ command: check.command, args: check.args, exitCode: code ?? 1, stdout, stderr });
    });
  });
}
async function main() {
  // The stage identity is in the immutable job ID, but not an authority held by
  // the worker: the gateway admits only its configured single stage.
  const stage = process.env.FACTORY_STAGE;
  if (!stage) throw Error('Missing FACTORY_STAGE');
  const task = JSON.parse(await request('/tools/get-task', { stage }));
  const root = stdio ? process.env.FACTORY_WORKSPACE : await mkdtemp(join(tmpdir(), 'factory-agent-'));
  if (typeof root !== 'string' || !root.startsWith('/') || root.split('/').includes('..')) throw Error('Invalid supervisor workspace');
  let original = new Map();
  const checks = [], artifacts = [];
  let browser, helperDirectory, codexDirectory, codexHome;
  const retain = async artifact => {
    let retained;
    for (let offset = 0; offset < artifact.buffer.length; offset += 262144) {
      const chunk = artifact.buffer.subarray(offset, offset + 262144), last = offset + chunk.length === artifact.buffer.length;
      const response = JSON.parse(await request('/tools/retain-artifact', { stage, path: artifact.path, offset,
        data: chunk.toString('base64'), last, sha256: last ? artifact.sha256 : '' }));
      if (last) retained = response;
    }
    if (!retained || retained.sha256 !== artifact.sha256) throw Error('Coordinator did not confirm the browser artifact digest');
    artifacts.push(retained); await event('artifact', { artifact: retained }); return retained;
  };
  // One file from the coordinator, in pieces. An empty path is the whole workspace, as an archive.
  const fetchSource = async (path, destination) => {
    for (let offset = 0, first = true; ; first = false) {
      const part = JSON.parse(await request('/tools/read-source', { stage, path, offset }));
      if (part.missing) return false;
      const data = Buffer.from(part.data, 'base64');
      if (first) await writeFile(destination, data); else await appendFile(destination, data);
      offset += data.length;
      if (part.last) return true;
    }
  };
  // The agent may use its own shell and editor, so its authority over files is enforced here
  // rather than per call: anything outside the writable paths goes back to how it was.
  const enforceWritablePaths = async () => {
    const restored = [], current = await survey(root);
    for (const [path, before] of original) {
      if (within(path, task.writablePaths) || current.get(path) === before) continue;
      const target = join(root, path), parents = path.split('/').slice(0, -1).map((_, i, all) => join(root, ...all.slice(0, i + 1)));
      for (const parent of parents) if (await lstat(parent).then(entry => !entry.isDirectory(), () => false)) await rm(parent, { force: true });
      await mkdir(dirname(target), { recursive: true });
      if (before.startsWith('link:')) { await rm(target, { recursive: true, force: true }); await symlink(before.slice(5), target); }
      else {
        const copy = target + '.factory-original';
        if (!await fetchSource(path, copy)) continue; // Made by the dependency setup, not part of the repository.
        const executable = await lstat(target).then(entry => entry.mode & 0o777, () => 0o644);
        await rm(target, { recursive: true, force: true }); await rename(copy, target); await chmod(target, executable);
        original.set(path, hash(await readFile(target)));
      }
      restored.push(path);
    }
    if (restored.length) await event('protected_files_restored', { paths: restored.slice(0, 200), total: restored.length });
    return restored;
  };
  // The result is what changed: edits, new files and deletions inside the writable paths.
  const collectChanges = async () => {
    const changes = {}, leftOut = [];
    if (!task.writablePaths.length) return changes;
    const current = await survey(root);
    for (const path of new Set([...original.keys(), ...current.keys()])) {
      if (!within(path, task.writablePaths) || original.get(path) === current.get(path)) continue;
      if (!safe(path) || [original.get(path), current.get(path)].some(value => value?.startsWith('link:'))) { leftOut.push(path); continue; }
      if (!current.has(path)) { changes[path] = null; continue; }
      const content = await readFile(await regular(root, path)), text = content.toString('utf8');
      changes[path] = !content.includes(0) && Buffer.from(text).equals(content) ? text : { base64: content.toString('base64') };
    }
    if (leftOut.length) await event('files_left_out', { reason: 'Links, credential-like files and build output are not published', paths: leftOut.slice(0, 200), total: leftOut.length });
    return changes;
  };
  try {
    if (task.codex) {
      // Loaded beside the repository files; move it out before anything lists or tests them.
      codexDirectory = join(dirname(root), 'codex-cli'); codexHome = join(dirname(root), 'codex-home');
      await rename(join(root, '.factory-codex'), codexDirectory);
    }
    if (!stdio) {
      const archive = root + '.tar.gz';
      try {
        if (!await fetchSource('', archive)) throw Error('The coordinator sent no workspace');
        const unpacked = await command(root, { command: 'tar', args: ['-xzf', archive, '--no-same-owner'], timeoutSeconds: 300 });
        if (unpacked.exitCode) throw Error('The workspace could not be unpacked');
      } finally { await rm(archive, { force: true }); }
    }
    original = await survey(root);
    const schemas = [
      { type: 'function', name: 'list_files', description: 'List workspace files, optionally inside one folder', parameters: { type: 'object', properties: { folder: { type: 'string' } }, additionalProperties: false } },
      { type: 'function', name: 'read_file', description: 'Read a workspace file. Long files come in parts; pass the returned next value as offset', parameters: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'integer' } }, required: ['path'], additionalProperties: false } },
    ];
    if (task.writablePaths.length) schemas.push({ type: 'function', name: 'write_file', description: 'Write a UTF-8 file inside the configured writable paths',
      parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } },
      { type: 'function', name: 'delete_file', description: 'Delete a file inside the configured writable paths',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } });
    if (['reproduction', 'implementation', 'verification', 'monitor'].includes(stage)) schemas.push({ type: 'function', name: 'run_checks', description: 'Run the operator-configured validation commands',
      parameters: { type: 'object', properties: {}, additionalProperties: false } });
    const performChecks = async () => {
      for (const check of task.checks) checks.push(await command(root, check));
      return checks.slice(-task.checks.length);
    };
    if (['reproduction', 'verification', 'monitor'].includes(stage)) { const result = await performChecks(); await event(stage, { result }); }
    if (task.browser?.enabled) {
      helperDirectory = await mkdtemp(join(tmpdir(), 'factory-harness-'));
      const helper = join(helperDirectory, 'browser.mjs'); await writeFile(helper, task.browserSource, { mode: 0o400 });
      const module = await import(pathToFileURL(helper).href);
      browser = await module.browserSession(task.browser, root);
      for (const [name, description, properties, required] of [
        ['browser_observe', 'Read the current page text and interactive elements', {}, []],
        ['browser_navigate', 'Navigate within the configured application origin', { path: { type: 'string' } }, ['path']],
        ['browser_click', 'Click a CSS selector', { selector: { type: 'string' } }, ['selector']],
        ['browser_type', 'Type into an input or textarea', { selector: { type: 'string' }, text: { type: 'string' } }, ['selector', 'text']],
        ['browser_assert_text', 'Assert that a selected element contains the expected text', { selector: { type: 'string' }, text: { type: 'string' } }, ['selector', 'text']],
        ['browser_screenshot', 'Retain a real screenshot for human review', {}, []],
      ]) schemas.push({ type: 'function', name, description, parameters: { type: 'object', properties, required, additionalProperties: false } });
      await event('browser_ready', { origin: task.browser.origin, recording: task.browser.recordVideo });
    }
    const input = [{ role: 'user', content: JSON.stringify({ context: task.context, files: listing(original.keys()), initialChecks: checks,
      ...(browser ? { browserOrigin: task.browser.origin, verificationRequirement: 'Exercise the requested user flow. Make at least one browser_assert_text assertion. Retain screenshots for the human reviewer.' } : {}) }) }];
    await event('request', { stage, instructions: task.instructions, context: task.context, files: listing(original.keys()) });
    const parseResult = answer => {
      try { return JSON.parse(answer.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')); }
      catch { throw Error('Agent final reply must be a JSON object'); }
    };
    const invokeSharedTool = async (name, args) => {
      if (name === 'run_checks' && ['reproduction', 'implementation', 'verification', 'monitor'].includes(stage)) return await performChecks();
      if (!browser || !name.startsWith('browser_')) throw Error('Tool or path is outside this stage’s configured authority');
      let output = await browser.invoke(name, args);
      if (name === 'browser_screenshot') output = { artifact: await retain(output) };
      if (name === 'browser_assert_text') checks.push({ command: 'browser_assert_text', args: [args.selector, args.text],
        exitCode: output.passed ? 0 : 1, stdout: JSON.stringify(output), stderr: '' });
      return output;
    };
    let result;
    if (task.codex) {
      const helper = join(codexDirectory, 'harness.mjs'); await writeFile(helper, task.codex.source, { mode: 0o400 });
      const { runCodex, codexVersion } = await import(pathToFileURL(helper).href);
      if (await codexVersion(codexDirectory) !== task.codex.version) throw Error('The worker holds a different Codex version');
      let queue = Promise.resolve();
      const answer = await runCodex({ directory: codexDirectory, home: codexHome, root, version: task.codex.version, model: task.model,
        instructions: task.instructions, event, respond: body => request('/v1/responses', body),
        prompt: JSON.stringify({ ...JSON.parse(input[0].content), workspace: { directory: root, writablePaths: task.writablePaths,
          note: 'You may add, edit and delete files inside writablePaths. Changes anywhere else are undone before checks run. Checks recorded through the factory run_checks tool count as evidence; shell output does not.' } }),
        tools: schemas.filter(tool => tool.name === 'run_checks' || tool.name.startsWith('browser_')),
        // One at a time: parallel calls would mix up the recorded check results.
        invoke: (name, args) => {
          const call = queue.then(async () => { const restored = await enforceWritablePaths(); const output = await invokeSharedTool(name, args);
            return restored.length ? { output, undoneOutsideWritablePaths: restored } : output; });
          queue = call.catch(() => {}); return call;
        } });
      result = parseResult(answer);
      await enforceWritablePaths();
    } else for (let turn = 0; turn < task.maxTurns; turn++) {
      const wire = await request('/v1/responses', { model: task.model, instructions: task.instructions,
        input, tools: schemas, parallel_tool_calls: false, ...(task.maxOutputTokens ? { max_output_tokens: task.maxOutputTokens } : {}),
        stream: true, store: false, reasoning: { effort: 'low' }, include: ['reasoning.encrypted_content'] });
      let completed;
      for (const frame of wire.split(/\r?\n\r?\n/)) {
        const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (!data || data === '[DONE]') continue;
        const parsed = JSON.parse(data);
        if (parsed.type === 'response.completed') completed = parsed.response;
        if (['response.failed', 'response.incomplete', 'error'].includes(parsed.type)) throw Error('Model response failed or was incomplete');
      }
      if (!completed || completed.status !== 'completed' || !Array.isArray(completed.output)) throw Error('Model stream omitted a completed response');
      input.push(...completed.output);
      // Reasoning items are protocol state only. Retain observable messages and calls.
      const visible = completed.output.filter(item => item.type === 'message' || item.type === 'function_call');
      await event('assistant', { output: visible });
      const calls = completed.output.filter(item => item.type === 'function_call');
      if (!calls.length) {
        const answer = completed.output.flatMap(item => item.type === 'message' ? item.content ?? [] : []).filter(item => item.type === 'output_text').map(item => item.text).join('\n');
        result = parseResult(answer);
        break;
      }
      for (const call of calls) {
        const args = JSON.parse(call.arguments);
        await event('tool_call', { callId: call.call_id, name: call.name, arguments: args });
        let output;
        try {
          if (call.name === 'list_files') {
            const paths = [...(await survey(root)).keys()].filter(path => !args.folder || within(path, [args.folder.replace(/\/$/, '')])).sort();
            output = paths.length <= 2000 ? paths : { total: paths.length, first: paths.slice(0, 2000), note: 'Pass folder to list one part' };
          }
          else if (call.name === 'read_file') {
            const content = await readFile(await regular(root, args.path), 'utf8'), offset = args.offset ?? 0, end = offset + 100000;
            output = !offset && content.length <= end ? content : { text: content.slice(offset, end), ...(end < content.length ? { next: end } : {}) };
          }
          else if (call.name === 'write_file' && task.writablePaths.length && within(args.path, task.writablePaths) && typeof args.content === 'string') {
            const target = await regular(root, args.path, true);
            await mkdir(dirname(target), { recursive: true }); await writeFile(target, args.content); output = { written: args.path };
          } else if (call.name === 'delete_file' && within(args.path, task.writablePaths)) { await rm(await regular(root, args.path)); output = { deleted: args.path }; } else output = await invokeSharedTool(call.name, args);
        } catch (error) { output = { error: error.message }; }
        await event('tool_result', { callId: call.call_id, result: output });
        input.push({ type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(output) });
      }
    }
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw Error('Agent exceeded its turn limit without a result');
    if (browser) for (const artifact of await browser.finish()) await retain(artifact);
    const payload = { value: result, changes: await collectChanges(), events, checks, artifacts, complete: true };
    if (Buffer.byteLength(JSON.stringify(payload)) > (stdio ? 4000000 : 900000)) throw Error('The changes and evidence are too large to send back; split the task');
    await request('/tools/submit-result', { stage, result: payload });
    if (!stdio) console.log(`Completed ${stage}; ${events.length} trace events. Credentials stayed at the coordinator.`);
  } finally { await browser?.close(); await rm(root, { recursive: true, force: true }); for (const path of [helperDirectory, codexDirectory, codexHome]) if (path) await rm(path, { recursive: true, force: true }); }
}
try { await main(); } catch (error) {
  await event('worker_error', { error: error.message }).catch(() => {});
  console.error(error.message); process.exitCode = 1;
} finally { replies?.close(); if (stdio) process.stdin.destroy(); }
