import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// This is an actual Chromium/FFmpeg integration gate. It is opt-in because the
// ordinary checks also run on newcomer machines without a browser installed.
test('Chromium exercises an actual page and captures PNG and MP4 evidence', { skip: process.env.FACTORY_BROWSER_PROOF !== '1' }, async () => {
  const page = '<!doctype html><title>Factory browser proof</title><button id="add" onclick="document.querySelector(\'#total\').textContent=\'Total: 900\'">Add three units</button><p id="total">Total: 0</p>';
  const server = createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(page); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const module = await import(new URL('../worker/browser.mjs', import.meta.url).href);
  let browser;
  try {
    browser = await module.browserSession({ enabled: true, executable: 'chromium', origin: `http://127.0.0.1:${port}`, recordVideo: true, ffmpeg: 'ffmpeg' }, tmpdir());
    assert.match(await browser.invoke('browser_observe', {}), /Add three units/);
    await browser.invoke('browser_click', { selector: '#add' });
    assert.equal((await browser.invoke('browser_assert_text', { selector: '#total', text: '900' })).passed, true);
    const captured = await browser.finish();
    assert.deepEqual(captured.map((a: { path: string }) => a.path), ['screenshot-1.png', 'browser.mp4']);
    assert.equal(captured[0].buffer.subarray(1, 4).toString(), 'PNG');
    assert.match(captured[1].buffer.subarray(4, 12).toString(), /ftyp/);
    for (const artifact of captured) assert.equal(artifact.sha256, createHash('sha256').update(artifact.buffer).digest('hex'));
    if (process.env.FACTORY_BROWSER_ARTIFACT_DIRECTORY) {
      mkdirSync(process.env.FACTORY_BROWSER_ARTIFACT_DIRECTORY, { recursive: true, mode: 0o700 });
      for (const artifact of captured) writeFileSync(join(process.env.FACTORY_BROWSER_ARTIFACT_DIRECTORY, artifact.path), artifact.buffer, { mode: 0o600 });
    }
  } finally { await browser?.close(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
