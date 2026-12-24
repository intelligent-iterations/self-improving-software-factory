// Runs the real Codex CLI for one stage, inside the worker container.
// Codex reaches two loopback routes served here: the model, and the factory's own tools.
// Both are forwarded over the worker's existing supervisor channel, so the container needs
// no network and never holds a provider key.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

const MAX_REQUEST_BYTES = 4000000, MAX_LINE = 4194304, CLIP = 4000;
const clip = value => {
  const text = String(value ?? '');
  return text.length <= CLIP ? text : `${text.slice(0, CLIP)}\n[${text.length - CLIP} more characters not retained]`;
};
// Features that would reach outside the container, or only add tokens to every request.
const DISABLED = ['apps', 'plugins', 'remote_plugin', 'plugin_sharing', 'browser_use', 'browser_use_external', 'computer_use',
  'in_app_browser', 'image_generation', 'goals', 'hooks', 'tool_suggest', 'skill_mcp_dependency_install', 'workspace_dependencies',
  'view_image', 'shell_snapshot', 'sleep_tool', 'enable_request_compression'];
// A JSON string is a valid TOML basic string once DEL is escaped.
const toml = value => JSON.stringify(value).replaceAll('\u007f', '\\u007f');

export function codexConfiguration({ model, origin, instructions, hasTools }) {
  return [
    `model = ${toml(model)}`, 'model_provider = "factory"', 'approval_policy = "never"',
    // Full access here means inside the disposable, networkless, credential-free container.
    'sandbox_mode = "danger-full-access"', 'web_search = "disabled"', 'check_for_update_on_startup = false',
    // The factory pins and supplies approved instructions itself.
    'project_doc_max_bytes = 0', `developer_instructions = ${toml(instructions)}`,
    '[analytics]', 'enabled = false',
    '[model_providers.factory]', 'name = "Factory gateway"', `base_url = ${toml(origin + '/v1')}`, 'wire_api = "responses"',
    'requires_openai_auth = false', 'supports_websockets = false', 'request_max_retries = 0', 'stream_max_retries = 0',
    ...(hasTools ? ['[mcp_servers.factory]', `url = ${toml(origin + '/mcp')}`, 'required = true', 'tool_timeout_sec = 1800', 'default_tools_approval_mode = "approve"'] : []),
    '[agents]', 'enabled = false', '[features]', ...DISABLED.map(name => `${name} = false`),
  ].join('\n') + '\n';
}

/** Loopback only: the model route and a minimal MCP endpoint for run_checks and the browser tools. */
async function serve({ respond, tools, invoke }) {
  const failures = [];
  const answer = async (request, response) => {
    if (request.method !== 'POST') { response.writeHead(405).end(); return; }
    const chunks = []; let bytes = 0;
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > MAX_REQUEST_BYTES) { failures.push('Codex request exceeds the worker transport limit'); response.writeHead(413).end(); request.destroy(); return; }
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (request.url === '/v1/responses') {
      const wire = await respond(body);
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' }).end(wire);
    } else if (request.url === '/mcp') {
      if (body.id === undefined) { response.writeHead(202).end(); return; }
      let reply;
      if (body.method === 'initialize') reply = { result: { protocolVersion: body.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'factory', version: '1' } } };
      else if (body.method === 'ping') reply = { result: {} };
      else if (body.method === 'tools/list') reply = { result: { tools: tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters })) } };
      else if (body.method === 'tools/call') {
        try {
          if (!tools.some(tool => tool.name === body.params?.name)) throw Error('Tool is outside this stage’s configured authority');
          reply = { result: { content: [{ type: 'text', text: JSON.stringify(await invoke(body.params.name, body.params.arguments ?? {})) }] } };
        } catch (error) { reply = { result: { isError: true, content: [{ type: 'text', text: error.message }] } }; }
      } else reply = { error: { code: -32601, message: 'Unsupported method' } };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id, ...reply }));
    } else response.writeHead(404).end();
  };
  const server = createServer((request, response) => {
    answer(request, response).catch(error => {
      failures.push(error.message);
      if (!response.headersSent) response.writeHead(502); response.end();
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { origin: `http://127.0.0.1:${server.address().port}`, failures,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}

/** Codex's own JSON events become the same trace the judge reads for every other stage. */
async function record(item, event) {
  if (item.type === 'agent_message') {
    await event('assistant', { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: clip(item.text) }] }] });
  } else if (item.type === 'command_execution') {
    await event('tool_call', { callId: item.id, name: 'shell', arguments: { command: clip(item.command) } });
    await event('tool_result', { callId: item.id, result: { exitCode: item.exit_code, status: item.status, output: clip(item.aggregated_output) } });
  } else if (item.type === 'file_change') {
    await event('tool_call', { callId: item.id, name: 'edit_files', arguments: { changes: (item.changes ?? []).slice(0, 256).map(change => ({ path: clip(change.path), kind: change.kind })) } });
    await event('tool_result', { callId: item.id, result: { status: item.status } });
  } else if (item.type === 'mcp_tool_call') {
    await event('tool_call', { callId: item.id, name: item.tool, arguments: JSON.parse(JSON.stringify(item.arguments ?? {}, (_key, value) => typeof value === 'string' ? clip(value) : value)) });
    await event('tool_result', { callId: item.id, result: item.error ? { error: clip(item.error.message) } :
      { output: (item.result?.content ?? []).map(part => clip(part.text)) } });
  } else if (item.type === 'error') await event('agent_notice', { message: clip(item.message) });
}

/** Returns the text of Codex's final message. */
export async function runCodex({ directory, home, root, version, model, instructions, prompt, tools, respond, invoke, event }) {
  await mkdir(join(home, 'tmp'), { recursive: true, mode: 0o700 });
  const service = await serve({ respond, tools, invoke });
  let child;
  try {
    await writeFile(join(home, 'config.toml'), codexConfiguration({ model, origin: service.origin, instructions, hasTools: tools.length > 0 }), { mode: 0o600 });
    const binary = join(directory, 'bin', 'codex');
    for (const name of ['bin/codex', 'bin/codex-code-mode-host', 'codex-path/rg']) await chmod(join(directory, name), 0o755).catch(() => {});
    const env = { PATH: [join(directory, 'codex-path'), process.env.PATH].join(delimiter), HOME: home, CODEX_HOME: home, TMPDIR: join(home, 'tmp'), CI: 'true' };
    await event('agent_started', { agent: 'codex', version, model });
    child = spawn(binary, ['exec', '--json', '--ephemeral', '--ignore-rules', '--skip-git-repo-check', '--cd', root, '-'],
      { cwd: root, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const exit = new Promise((resolve, reject) => {
      child.once('error', error => reject(Error('Codex could not start: ' + error.message)));
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    exit.catch(() => {});
    let stderr = '', message = '', failure = '', turnCompleted = false, pending = '';
    child.stderr.on('data', data => { stderr = (stderr + data).slice(-CLIP); });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
    const consume = async line => {
      if (!line.trim()) return;
      const entry = JSON.parse(line);
      if (entry.type === 'item.completed') {
        if (entry.item?.type === 'agent_message') message = String(entry.item.text ?? '');
        await record(entry.item ?? {}, event);
      } else if (entry.type === 'turn.completed') { turnCompleted = true; await event('usage', { usage: entry.usage }); }
      else if (entry.type === 'turn.failed' || entry.type === 'error') failure = clip(entry.error?.message ?? entry.message);
    };
    child.stdout.setEncoding('utf8');
    for await (const chunk of child.stdout) {
      pending += chunk;
      const lines = pending.split('\n'); pending = lines.pop();
      if (pending.length > MAX_LINE) throw Error('Codex emitted an oversized event');
      for (const line of lines) await consume(line);
    }
    await consume(pending);
    const { code, signal } = await exit;
    if (code !== 0 || !turnCompleted) throw Error(`Codex did not finish (${signal ?? 'exit ' + code}): ${service.failures[0] ?? (failure || clip(stderr) || 'no reason reported')}`);
    if (!message.trim()) throw Error('Codex finished without a final message');
    return message;
  } finally {
    if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already stopped. */ } }
    await service.close();
  }
}

/** The CLI version that is really in the container, from its own package manifest. */
export async function codexVersion(directory) {
  return String(JSON.parse(await readFile(join(directory, 'codex-package.json'), 'utf8')).version);
}
