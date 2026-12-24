import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { canonicalJson } from 'ii-agent-runtime/runtime';
import { executionServices, type ModelSession } from 'ii-agent-runtime/pipeline';
import { object, type Config } from './contracts.js';

function codexCredential(path: string): { token: string; account: string } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.mode & 0o077 || st.size > 65536) throw Error('model.codexAuthFile must be a private regular file (chmod 600), at most 64 KiB');
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(fd, 'utf8')); } catch { throw Error('Codex sign-in file is not valid JSON; sign in again on the trusted coordinator'); }
    const auth = object(parsed), tokens = object(auth.tokens ?? {});
    if (auth.auth_mode !== 'chatgpt' || typeof tokens.access_token !== 'string' || !tokens.access_token ||
      /[\r\n]/.test(tokens.access_token) || typeof tokens.account_id !== 'string' || !tokens.account_id || /[\r\n]/.test(tokens.account_id))
      throw Error('Codex ChatGPT sign-in is missing; run codex login on the trusted coordinator');
    return { token: tokens.access_token, account: tokens.account_id };
  } finally { closeSync(fd); }
}

/** Codex subscription transport. Its guarantees are request/byte/time bounds, not API dollar or token caps. */
export function codexSubscription(config: Config['model'], signal: AbortSignal, fetcher: typeof fetch = fetch): ModelSession {
  const path = config.codexAuthFile ?? join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'auth.json');
  // Validate before a container is submitted, without exposing the file or token.
  codexCredential(path);
  let generationRequests = 0, reportedRequests = 0, inputTokens = 0, outputTokens = 0;
  return {
    snapshot: () => ({ billingMode: 'chatgpt_subscription', generationRequests, reportedRequests,
      usageComplete: generationRequests === reportedRequests, usage: { inputTokens, outputTokens },
      limits: { maxRequests: config.maxRequestsPerStage, maxInputBytes: config.maxInputBytesPerRequest, maxResponseBytes: config.maxResponseBytes } }),
    async respond(input: unknown): Promise<Response> {
      if (signal.aborted) throw Error('Codex stage was interrupted');
      const body = object(JSON.parse(canonicalJson(input)));
      delete body.client_metadata; // Codex session details; never forwarded.
      const allowed = ['model', 'input', 'instructions', 'tools', 'tool_choice', 'parallel_tool_calls', 'reasoning', 'text', 'stream', 'store', 'include', 'prompt_cache_key'];
      if (Object.hasOwn(body, 'max_output_tokens')) throw Error('Codex subscription mode cannot guarantee output-token or API-dollar caps; select API-key mode for those guarantees');
      if (Object.keys(body).some(k => !allowed.includes(k)) || body.model !== config.name || body.input === undefined || body.store === true || body.stream !== true) throw Error('Unsupported Codex subscription request');
      if (body.include !== undefined && (!Array.isArray(body.include) || body.include.some(v => v !== 'reasoning.encrypted_content'))) throw Error('Unsupported Codex include field');
      if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.some(t => !['function', 'custom'].includes(String(object(t).type))))) throw Error('Only local agent tools are allowed');
      const textOnly = (value: unknown): void => {
        if (!value || typeof value !== 'object') return;
        if (Array.isArray(value)) { value.forEach(textOnly); return; }
        const item = object(value);
        if (['input_image', 'input_file', 'input_audio', 'item_reference'].includes(String(item.type)) ||
          ['image_url', 'file_url', 'file_id', 'audio_url'].some(key => Object.hasOwn(item, key))) throw Error('Only text input is enabled');
        Object.values(item).forEach(textOnly);
      };
      textOnly(body.input);
      body.store = false; body.stream = true;
      const encoded = canonicalJson(body);
      if (Buffer.byteLength(encoded) > config.maxInputBytesPerRequest) throw Error('Codex request exceeds model.maxInputBytesPerRequest; reduce task scope');
      if (generationRequests >= config.maxRequestsPerStage) throw Error('Codex stage request limit reached');
      generationRequests++;
      const credential = codexCredential(path);
      const response = await fetcher('https://chatgpt.com/backend-api/codex/responses', {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
        headers: { authorization: `Bearer ${credential.token}`, 'ChatGPT-Account-ID': credential.account,
          'content-type': 'application/json', accept: 'text/event-stream', 'user-agent': 'ii-self-improving-factory/0.1.0' }, body: encoded,
      });
      if (!response.ok) { await response.body?.cancel(); throw Error(`Codex sign-in request failed (HTTP ${response.status}); inspect account access or refresh codex login on the coordinator`); }
      const contentType = response.headers.get('content-type');
      if (contentType && !contentType.startsWith('text/event-stream') || !response.body) throw Error('Codex returned an unsupported response transport');
      const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let bytes = 0;
      try {
        for (;;) { const item = await reader.read(); if (item.done) break; bytes += item.value.length;
          if (bytes > config.maxResponseBytes) throw Error('Codex response exceeds model.maxResponseBytes'); chunks.push(item.value); }
      } finally { await reader.cancel(); }
      const wire = Buffer.concat(chunks).toString('utf8');
      let completed = false;
      for (const frame of wire.split(/\r?\n\r?\n/)) {
        const data = frame.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
        if (!data || data === '[DONE]') continue;
        const event = object(JSON.parse(data));
        if (['error', 'response.failed', 'response.incomplete'].includes(String(event.type))) throw Error('Codex response failed or was incomplete');
        if (event.type === 'response.completed') {
          const result = object(event.response);
          if (completed || result.status !== 'completed' || !Array.isArray(result.output)) throw Error('Codex returned an invalid completion');
          completed = true;
          const usage = object(result.usage ?? {});
          if (typeof usage.input_tokens === 'number' && typeof usage.output_tokens === 'number') { reportedRequests++; inputTokens += usage.input_tokens; outputTokens += usage.output_tokens; }
        }
      }
      if (!completed) throw Error('Codex stream omitted a completed response');
      return new Response(wire, { headers: { 'content-type': 'text/event-stream' } });
    },
  };
}

function modelSession(config: Config['model'], signal: AbortSignal, fetcher?: typeof fetch): ModelSession {
  if (config.auth === 'codex') return codexSubscription(config, signal, fetcher);
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw Error('Set OPENAI_API_KEY on the trusted coordinator, or explicitly select model.auth=codex for subscription access');
  return executionServices.codexModelGateway({ model: config.name, apiKey: () => key, signal,
    limits: { ...config, maxModelRequests: config.maxRequestsPerStage, maxModelCostMicrousdPerRun: config.maxCostMicrousdPerStage },
    ...(fetcher ? { fetch: fetcher } : {}) });
}
/** Codex also sends custom tools, and newer releases nest their tools in the first input item. */
function localCodexTools(tools: unknown, depth = 0): boolean {
  return Array.isArray(tools) && tools.length <= 100 && tools.every(raw => {
    const tool = object(raw, 'tool');
    return tool.type === 'function' || tool.type === 'custom' || depth === 0 && tool.type === 'namespace' && localCodexTools(tool.tools, 1);
  });
}
function checkCodexTools(request: Record<string, unknown>): void {
  const nested = Array.isArray(request.input) ? request.input.filter(item => item && typeof item === 'object' && (item as Record<string, unknown>).type === 'additional_tools') : [];
  if (request.tools !== undefined && !localCodexTools(request.tools, 1) || nested.some(item => !localCodexTools((item as Record<string, unknown>).tools)))
    throw Error('Only worker-local tools are allowed; built-in provider tools are outside the declared token budget');
}
export function openModel(config: Config['model'], signal: AbortSignal, fetcher?: typeof fetch, agent: Config['agent'] = 'built-in'): ModelSession {
  // The SDK reports every provider refusal the same way. Keep the status and code (never the body) so an expired key says so.
  let refusal = '';
  const observed: typeof fetch = async (input, init) => {
    const response = await (fetcher ?? fetch)(input, init);
    if (!response.ok) {
      let code = '';
      try { code = String((JSON.parse((await response.clone().text()).slice(0, 65536)) as { error?: { code?: unknown } }).error?.code ?? ''); } catch { /* No readable code. */ }
      refusal = `OpenAI refused the model request (HTTP ${response.status}${/^[a-z0-9_]{1,64}$/.test(code) ? ', ' + code : ''})`;
    }
    return response;
  };
  const session = modelSession(config, signal, config.auth === 'codex' ? fetcher : observed);
  return {
    async respond(input: unknown) {
      const request = object(input, 'model request');
      if (agent === 'codex') checkCodexTools(request);
      if (agent !== 'codex' && Array.isArray(request.input) && request.input.some(item => (item as Record<string, unknown> | null)?.type === 'additional_tools'))
        throw Error('Only worker-local function tools are allowed; built-in provider tools are outside the declared token budget');
      if (agent !== 'codex' && request.tools !== undefined && (!Array.isArray(request.tools) || request.tools.some(t => !t || typeof t !== 'object' || (t as Record<string, unknown>).type !== 'function')))
        throw Error('Only worker-local function tools are allowed; built-in provider tools are outside the declared token budget');
      refusal = '';
      try { return await session.respond(input); }
      catch (error) { throw refusal ? Error(refusal) : error; }
    },
    snapshot: () => session.snapshot(),
  };
}
