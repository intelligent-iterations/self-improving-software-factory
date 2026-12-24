import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, mkdtemp, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

/** Chromium's maintained DevTools protocol; no browser SDK or model key in the worker. */
export async function browserSession(config, root) {
  const directory = await mkdtemp(join(tmpdir(), 'factory-browser-'));
  const children = []; let socket, connection, encoder, encoderDone, frameError, acceptingFrames = true;
  const pending = new Map(); let sequence = 0, screenshot = 0, videoBytes = 0;
  const environment = { PATH: process.env.PATH, HOME: directory, CI: 'true' };
  const start = (command, args, options = {}) => {
    const child = spawn(command, args, { cwd: root, env: environment, detached: true, stdio: ['ignore', 'ignore', 'pipe'], ...options });
    children.push(child); child.on('error', () => {}); return child;
  };
  const kill = child => { if (child?.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(Error(`Browser ${method} timed out`)); }, 15000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const artifact = async path => {
    const buffer = await readFile(join(directory, path));
    if (!buffer.length || buffer.length > 16777216) throw Error('Browser artifact exceeds its 16 MiB limit or is empty');
    return { path, buffer, sha256: createHash('sha256').update(buffer).digest('hex') };
  };
  const capture = async (final = false) => {
    if (screenshot >= (final ? 8 : 7)) throw Error('At most seven requested screenshots plus the final screenshot may be retained');
    screenshot++;
    const result = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const buffer = Buffer.from(result.data, 'base64');
    return { path: `screenshot-${screenshot}.png`, buffer, sha256: createHash('sha256').update(buffer).digest('hex') };
  };
  const evaluate = async expression => {
    const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw Error('Browser operation failed in the page');
    return result.result?.value;
  };
  try {
    if (config.start) {
      const server = start(config.start.command, config.start.args);
      let serverBytes = 0; server.stderr.on('data', c => { serverBytes += c.length; if (serverBytes > 65536) kill(server); });
    }
    const origin = new URL(config.origin).origin;
    const deadline = Date.now() + (config.start?.timeoutSeconds ?? 20) * 1000;
    let ready = false;
    while (Date.now() < deadline) {
      try { const response = await fetch(origin, { redirect: 'error', signal: AbortSignal.timeout(1500) }); await response.body?.cancel(); if (response.ok) { ready = true; break; } } catch {}
      await delay(500);
    }
    if (!ready) throw Error('browser.origin did not become ready; check browser.start and its timeout');
    const chromium = start(config.executable, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run',
      '--no-default-browser-check', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
      '--window-size=1280,720', '--user-data-dir=' + join(directory, 'profile'), 'about:blank']);
    connection = await new Promise((resolve, reject) => {
      let output = ''; const timer = setTimeout(() => reject(Error('Chromium did not start; install browser.executable in the configured image')), 15000);
      chromium.on('error', () => { clearTimeout(timer); reject(Error('browser.executable is unavailable in the configured image')); });
      chromium.stderr.on('data', chunk => {
        output += chunk;
        if (output.length > 65536) { clearTimeout(timer); reject(Error('Chromium startup exceeded its output limit')); return; }
        const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:[0-9]+\/devtools\/browser\/[^\s]+)/.exec(output);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
      chromium.on('exit', () => { clearTimeout(timer); reject(Error('Chromium exited during startup')); });
    });
    const host = new URL(connection).host;
    const pageResponse = await fetch(`http://${host}/json/new?about:blank`, { method: 'PUT', signal: AbortSignal.timeout(5000) });
    if (!pageResponse.ok) throw Error('Chromium refused a new browser page');
    const page = await pageResponse.json();
    const url = new URL(page.webSocketDebuggerUrl);
    if (url.host !== host || url.protocol !== 'ws:') throw Error('Chromium returned an unexpected debugger identity');
    socket = new WebSocket(url); await once(socket, 'open');
    socket.addEventListener('message', message => {
      const event = JSON.parse(String(message.data));
      const entry = pending.get(event.id);
      if (entry) {
        clearTimeout(entry.timer); pending.delete(event.id);
        if (event.error) entry.reject(Error(`Browser protocol refused ${event.error.code}`)); else entry.resolve(event.result);
      }
      if (event.method === 'Page.screencastFrame' && encoder) {
        const frame = Buffer.from(event.params.data, 'base64'); videoBytes += frame.length;
        if (videoBytes > 33554432) { frameError = Error('Browser recording exceeds 32 MiB of frames'); kill(encoder); }
        else if (acceptingFrames) encoder.stdin.write(frame);
        void cdp('Page.screencastFrameAck', { sessionId: event.params.sessionId }).catch(error => { frameError = error; });
      }
    });
    await cdp('Page.enable'); await cdp('Runtime.enable');
    if (config.recordVideo) {
      encoder = start(config.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'image2pipe', '-framerate', '4',
        '-i', 'pipe:0', '-an', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-c:v', 'libx264', '-threads', '2', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', join(directory, 'browser.mp4')],
      { stdio: ['pipe', 'ignore', 'pipe'] });
      encoder.stdin.on('error', error => { frameError = error; });
      encoderDone = new Promise((resolve, reject) => {
        let bytes = 0, diagnostic = ''; encoder.stderr.on('data', c => { bytes += c.length; if (bytes > 65536) kill(encoder); else diagnostic += c; });
        encoder.on('error', () => reject(Error('browser.ffmpeg is unavailable in the configured image')));
        encoder.on('close', code => code === 0 ? resolve() : reject(Error('Browser recording encoder failed: ' + diagnostic.slice(0, 1500).replace(/[\u0000-\u001f]/g, ' '))));
      });
      // Observe a startup failure now and keep its rejection handled until close.
      encoderDone.catch(error => { frameError = error; });
      await cdp('Page.startScreencast', { format: 'jpeg', quality: 75, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1 });
    }
    const navigate = async path => {
      if (typeof path !== 'string' || path.length > 1024 || !path.startsWith('/') || path.startsWith('//')) throw Error('Browser navigation needs a path within browser.origin');
      const target = new URL(path, origin);
      if (target.origin !== origin) throw Error('Browser navigation is outside browser.origin');
      const result = await cdp('Page.navigate', { url: target.href });
      if (result.errorText) throw Error('Browser navigation failed');
      const end = Date.now() + 10000;
      while (Date.now() < end) { if (await evaluate('location.href') === target.href && await evaluate('document.readyState') === 'complete') return { url: target.href }; await delay(100); }
      throw Error('Browser page load timed out');
    };
    await navigate('/');
    return {
      async invoke(name, args) {
        if (frameError) throw frameError;
        if (name === 'browser_navigate') return navigate(args.path);
        if (name === 'browser_observe') return evaluate(`JSON.stringify({url:location.href,title:document.title,text:document.body.innerText.slice(0,16000),textTruncated:document.body.innerText.length>16000,elements:Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"]')).slice(0,100).map(e=>({tag:e.tagName,id:e.id,name:e.getAttribute('name'),testId:e.getAttribute('data-testid'),text:(e.innerText||e.getAttribute('aria-label')||'').slice(0,200)}))})`);
        if (name === 'browser_screenshot') return capture();
        if (!['browser_click', 'browser_type', 'browser_assert_text'].includes(name) || typeof args.selector !== 'string' || args.selector.length > 500) throw Error('Unsupported browser tool or selector');
        const selector = JSON.stringify(args.selector);
        if (name === 'browser_click') return evaluate(`(()=>{const e=document.querySelector(${selector});if(!e)throw Error('Missing selector');e.click();return {clicked:true}})()`);
        if (typeof args.text !== 'string' || args.text.length > 4000) throw Error('Browser text must be at most 4000 characters');
        const value = JSON.stringify(args.text);
        if (name === 'browser_type') return evaluate(`(()=>{const e=document.querySelector(${selector});if(!e||!('value'in e))throw Error('Missing input');e.value=${value};e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return {typed:true}})()`);
        return evaluate(`(()=>{const e=document.querySelector(${selector});const actual=e?.innerText??'';return {passed:!!e&&actual.includes(${value}),expected:${value},actual:actual.slice(0,4000)}})()`);
      },
      async finish() {
        const last = await capture(true);
        await delay(300);
        if (encoder) {
          await cdp('Page.stopScreencast'); acceptingFrames = false; encoder.stdin.end();
          await Promise.race([encoderDone, delay(10000).then(() => { throw Error('Browser recording finalization timed out'); })]);
          if (frameError) throw frameError;
          return [last, await artifact('browser.mp4')];
        }
        return [last];
      },
      async close() {
        for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(Error('Browser closed')); } pending.clear();
        socket?.close(); for (const child of children.reverse()) kill(child);
      },
    };
  } catch (error) {
    socket?.close(); for (const child of children.reverse()) kill(child); throw error;
  }
}
