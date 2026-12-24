import { closeSync, constants, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { canonicalJson, digest } from 'ii-agent-runtime/runtime';
import type { Artifact, Improvement, Run } from './contracts.js';
export { digest };

const identity = (id: string) => { if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}$/.test(id)) throw Error('Invalid record identity'); return id; };
export function privateRead(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o077) || st.size > 8192) throw Error('Credential file must be a regular private file (chmod 600), at most 8 KiB');
    const value = readFileSync(fd, 'utf8').trim();
    if (!value || /[\r\n]/.test(value)) throw Error('Credential file must contain one nonempty line');
    return value;
  } finally { closeSync(fd); }
}
export class Store {
  constructor(readonly root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const folder of ['runs', 'improvements', 'evidence']) mkdirSync(join(root, folder), { mode: 0o700, recursive: true });
  }
  async locked<T>(operation: () => Promise<T>): Promise<T> {
    const path = join(this.root, 'coordinator.lock');
    let fd: number;
    try { fd = openSync(path, 'wx', 0o600); }
    catch { throw Error(`Another coordinator may be active. Inspect ${path}; remove it only after confirming its process and container executions have stopped.`); }
    try { writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })); fsyncSync(fd); return await operation(); }
    finally { closeSync(fd); unlinkSync(path); }
  }
  write(path: string, value: unknown): void {
    const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
    const fd = openSync(temporary, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, path);
  }
  evidence(id: string, value: unknown): string {
    const path = join(this.root, 'evidence', identity(id) + '.json');
    if (existsSync(path)) {
      if (canonicalJson(JSON.parse(readFileSync(path, 'utf8'))) !== canonicalJson(value)) throw Error(`Evidence ${id} already exists with different contents`);
    } else writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    return digest(canonicalJson(value));
  }
  hasEvidence(id: string): boolean { return existsSync(join(this.root, 'evidence', identity(id) + '.json')); }
  readEvidence<T>(id: string): T | undefined {
    const path = join(this.root, 'evidence', identity(id) + '.json');
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as T : undefined;
  }
  artifactCollector(id: string) {
    const directory = join(this.root, 'artifacts', identity(id)); mkdirSync(directory, { recursive: true, mode: 0o700 });
    const active = new Map<string, { fd: number; bytes: number; hash: ReturnType<typeof createHash> }>();
    const completed = new Map<string, Artifact>(); let total = 0;
    return {
      completed: () => [...completed.values()],
      append: (path: string, offset: number, encoded: string, last: boolean, expected: string): Artifact | undefined => {
        if (!/^(?:screenshot-[1-8]\.png|browser\.mp4)$/.test(path) || completed.has(path) || !Number.isSafeInteger(offset) || offset < 0 ||
          typeof encoded !== 'string' || encoded.length > 350000 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) throw Error('Invalid artifact chunk');
        const data = Buffer.from(encoded, 'base64');
        if (!data.length || data.length > 262144) throw Error('Artifact chunks must contain 1–262144 bytes');
        let item = active.get(path);
        if (!item) {
          if (offset !== 0) throw Error('Artifact must begin at offset zero');
          item = { fd: openSync(join(directory, path + '.partial'), 'wx', 0o600), bytes: 0, hash: createHash('sha256') }; active.set(path, item);
        }
        if (offset !== item.bytes || total + data.length > 33554432 || item.bytes + data.length > 16777216) throw Error('Artifact order or size limit exceeded');
        for (let written = 0; written < data.length;) {
          const count = writeSync(item.fd, data, written, data.length - written);
          if (!count) throw Error('Artifact write made no progress'); written += count;
        }
        item.hash.update(data); item.bytes += data.length; total += data.length;
        if (!last) return undefined;
        const hash = item.hash.digest('hex');
        if (!/^[a-f0-9]{64}$/.test(expected) || hash !== expected) throw Error('Artifact digest mismatch');
        fsyncSync(item.fd); closeSync(item.fd); active.delete(path); renameSync(join(directory, path + '.partial'), join(directory, path));
        const artifact = { path, sha256: hash, bytes: item.bytes, mediaType: path.endsWith('.png') ? 'image/png' : 'video/mp4', relativeFile: `artifacts/${id}/${path}` };
        completed.set(path, artifact); return artifact;
      },
      close: () => { for (const item of active.values()) closeSync(item.fd); active.clear(); },
    };
  }
  saveRun(run: Run): void { run.updatedAt = new Date().toISOString(); this.write(join(this.root, 'runs', identity(run.id) + '.json'), run); }
  run(id: string): Run { return JSON.parse(readFileSync(join(this.root, 'runs', identity(id) + '.json'), 'utf8')) as Run; }
  runs(): Run[] { return this.list<Run>('runs'); }
  saveImprovement(item: Improvement): void { this.write(join(this.root, 'improvements', identity(item.id) + '.json'), item); }
  improvements(): Improvement[] { return this.list<Improvement>('improvements'); }
  checkpoint<T>(id: string): T | undefined {
    const path = join(this.root, identity(id) + '.json');
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as T : undefined;
  }
  saveCheckpoint(id: string, value: unknown): void { this.write(join(this.root, identity(id) + '.json'), value); }
  private list<T>(folder: string): T[] {
    const paths = readdirSync(join(this.root, folder)).filter(p => p.endsWith('.json')).sort();
    if (paths.length > 10000) throw Error('State exceeds 10000 records; archive older records before continuing');
    return paths.map(path => JSON.parse(readFileSync(join(this.root, folder, path), 'utf8')) as T);
  }
}
