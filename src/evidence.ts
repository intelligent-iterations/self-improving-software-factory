import { createServer } from 'node:http';
import { constants, createReadStream, closeSync, fstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { privateIPv4 } from './config.js';
import { Store } from './store.js';

/** Only completed browser artifacts. Keep behind your tailnet ACL or authenticated HTTPS proxy. */
export async function serveEvidence(store: Store, address: string, port: number) {
  if (!privateIPv4(address)) throw Error('Evidence server must bind a specific private IPv4 address');
  let active = 0;
  const server = createServer((request, response) => {
    const match = /^\/artifacts\/([A-Za-z0-9][A-Za-z0-9._-]{0,120})\/(screenshot-[1-8]\.png|browser\.mp4)$/.exec(request.url ?? '');
    if (!match || !['GET', 'HEAD'].includes(request.method ?? '') || active >= 32) { response.writeHead(404); response.end(); return; }
    let fd: number;
    try {
      fd = openSync(join(store.root, 'artifacts', match[1]!, match[2]!), constants.O_RDONLY | constants.O_NOFOLLOW);
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > 16777216) { closeSync(fd); throw Error(); }
      const range = request.headers.range;
      let start = 0, end = st.size - 1;
      if (range) {
        const bytes = /^bytes=([0-9]+)-([0-9]*)$/.exec(range);
        if (!bytes) { closeSync(fd); response.writeHead(416); response.end(); return; }
        start = Number(bytes[1]); end = bytes[2] ? Number(bytes[2]) : end;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || end >= st.size) { closeSync(fd); response.writeHead(416); response.end(); return; }
      }
      response.writeHead(range ? 206 : 200, { 'content-type': match[2]!.endsWith('.png') ? 'image/png' : 'video/mp4',
        'content-length': String(end - start + 1), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'accept-ranges': 'bytes',
        ...(range ? { 'content-range': `bytes ${start}-${end}/${st.size}` } : {}) });
      if (request.method === 'HEAD') { closeSync(fd); response.end(); return; }
      active++;
      const stream = createReadStream('', { fd, autoClose: true, start, end });
      let closed = false;
      const done = () => { if (!closed) { active--; closed = true; } };
      stream.on('error', () => { done(); response.destroy(); });
      response.on('close', () => { stream.destroy(); done(); }); stream.pipe(response);
    } catch { response.writeHead(404); response.end(); }
  });
  server.requestTimeout = 30000; server.headersTimeout = 10000;
  server.listen(port, address); await once(server, 'listening');
  return { server, async close() { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())); } };
}
