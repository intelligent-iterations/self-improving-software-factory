import { cpSync, lstatSync } from 'node:fs';
import { relative, sep } from 'node:path';

/** Copy distributable source without local state, credentials or symlinks. */
export function copySource(source, destination) {
  const omitted = new Set(['.git', 'node_modules', 'dist', 'config.json', 'task.json']);
  cpSync(source, destination, { recursive: true, filter: path =>
    !relative(source, path).split(sep).some(p => omitted.has(p) || p.startsWith('.factory') || p.endsWith('.config.json') || p.startsWith('.env') || /\.(?:pem|key|p12|pfx)$/.test(p)) &&
    !lstatSync(path).isSymbolicLink() });
}
