import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { changeSet, credentialPath, within, type Changes } from './contracts.js';

type Entry = { mode: string; sha: string; path: string };
const MAX_DIFF = 200000;

/** A local cache of the configured repository. Every stage starts from a real checkout of one pinned commit. */
export class Repository {
  constructor(private directory: string, private url: string, private credential: () => string) {}
  private async git(args: string[], options: { input?: string | Buffer; env?: Record<string, string>; directory?: string; authorize?: boolean } = {}): Promise<Buffer> {
    const inherited = Object.fromEntries(['PATH', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy', 'SSL_CERT_FILE', 'GIT_SSL_CAINFO']
      .flatMap(name => process.env[name] ? [[name, process.env[name]!]] : []));
    const token = options.authorize ? this.credential() : '';
    // The token goes through the environment, so it never shows in a process list or lands in the cache.
    const authorization: Record<string, string> = token ? { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: 'Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64') } : {};
    return await new Promise((resolve, reject) => {
      const child = execFile('git', ['--git-dir', this.directory, '-c', 'core.hooksPath=/dev/null',
        // Refuse lookalikes of .git on every system, not only on the one where they work.
        '-c', 'core.protectHFS=true', '-c', 'core.protectNTFS=true', '-c', 'core.quotePath=false', ...args], {
        encoding: 'buffer', maxBuffer: 1024 * 1024 * 1024, timeout: 600000, cwd: options.directory ?? this.directory,
        env: { ...inherited, HOME: this.directory, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', ...authorization, ...options.env },
      }, (error, stdout) => error ? reject(Error(`git ${args[0]} failed${options.authorize ? '; check GITHUB_TOKEN and the repository name' : ''}`)) : resolve(stdout));
      child.stdin!.on('error', () => {}); child.stdin!.end(options.input ?? '');
    });
  }
  private async fetch(commit: string): Promise<void> {
    if (!/^[a-f0-9]{40}$/.test(commit)) throw Error('A checkout needs an exact commit');
    if (!existsSync(join(this.directory, 'HEAD'))) { mkdirSync(this.directory, { recursive: true, mode: 0o700 }); await this.git(['init', '--quiet', '--bare']);
      // Check files out byte for byte. Otherwise a repository's attributes could rewrite them, and every line would look changed.
      mkdirSync(join(this.directory, 'info'), { recursive: true }); writeFileSync(join(this.directory, 'info/attributes'), '* -text -ident -filter -working-tree-encoding\n'); }
    if (await this.git(['cat-file', '-e', commit + '^{commit}']).then(() => true, () => false)) return;
    await this.git(['fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', this.url, commit], { authorize: true });
  }
  private async entries(commit: string): Promise<Entry[]> {
    await this.fetch(commit);
    return (await this.git(['ls-tree', '-r', '-z', commit])).toString('utf8').split('\0').filter(Boolean).flatMap(line => {
      const tab = line.indexOf('\t'), [mode, type, sha] = line.slice(0, tab).split(' ');
      return type === 'blob' ? [{ mode: mode!, sha: sha!, path: line.slice(tab + 1) }] : [];
    });
  }
  /** Writes the files under roots, of any type and size. Files that look like credentials stay behind. */
  async checkout(commit: string, directory: string, roots: string[]): Promise<void> {
    const paths = (await this.entries(commit)).map(entry => entry.path).filter(path => within(path, roots) && !credentialPath(path) && !path.includes('\ufffd'));
    await this.withIndex(async env => {
      await this.git(['read-tree', commit], { env });
      if (paths.length) await this.git(['checkout-index', '--quiet', '--force', '-z', '--stdin'], { env: { ...env, GIT_WORK_TREE: directory }, directory, input: paths.join('\0') + '\0' });
    });
  }
  async read(commit: string, paths: string[]): Promise<Record<string, string>> {
    const found: Record<string, string> = {};
    for (const entry of (await this.entries(commit)).filter(entry => paths.includes(entry.path))) {
      if (!entry.mode.startsWith('100')) throw Error(`Expected a regular file: ${entry.path}`);
      const content = await this.git(['cat-file', 'blob', entry.sha]);
      if (content.length > 131072) throw Error(`Instruction file exceeds 128 KiB: ${entry.path}`);
      found[entry.path] = new TextDecoder('utf-8', { fatal: true }).decode(content);
    }
    return found;
  }
  async modes(commit: string, paths: string[]): Promise<Record<string, '100644' | '100755'>> {
    return Object.fromEntries((await this.entries(commit)).filter(entry => paths.includes(entry.path)).map(entry => {
      if (entry.mode !== '100644' && entry.mode !== '100755') throw Error(`The factory cannot edit a link: ${entry.path}`);
      return [entry.path, entry.mode];
    }));
  }
  /** The changes on top of their base commit, as Git sees them: the diff for reviewers and the exact tree to publish. */
  async propose(commit: string, supplied: Changes): Promise<{ diff: string; tree: string; modes: Record<string, '100644' | '100755'> }> {
    const base = new Map((await this.entries(commit)).map(entry => [entry.path, entry.sha])), changes: Changes = {};
    for (const [path, content] of Object.entries(supplied)) if (content === null || base.get(path) !== blobSha(bytes(content))) changes[path] = content;
    const paths = Object.keys(changes), modes = await this.modes(commit, paths);
    for (const path of paths) if (changes[path] === null && !modes[path]) throw Error(`Cannot delete a path that is not a file in the base commit: ${path}`);
    refuseLookalikes([...base.keys()].filter(path => changes[path] !== null), paths.filter(path => changes[path] !== null));
    return await this.withIndex(async env => {
      await this.git(['read-tree', commit], { env });
      let index = '';
      for (const [path, content] of Object.entries(changes)) {
        const sha = content === null ? '0'.repeat(40) : (await this.git(['hash-object', '-w', '--stdin'], { input: bytes(content) })).toString('utf8').trim();
        index += `${content === null ? '0' : modes[path] ?? '100644'} ${sha}\t${path}\0`;
      }
      await this.git(['update-index', '-z', '--index-info'], { env, input: index });
      const compare = ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];
      // Git skips paths it considers unsafe. Every change must be in the diff, or a reviewer would not know about it.
      const seen = new Set((await this.git([...compare, '--name-only', '-z', commit], { env })).toString('utf8').split('\0').filter(Boolean));
      const missing = paths.filter(path => !seen.has(path));
      if (missing.length || seen.size !== paths.length) throw Error(`Git cannot represent these changes: ${missing.slice(0, 5).join(', ')}`);
      // Git calls a file binary after a single zero byte, which would hide code. Decide from the whole content instead.
      const binary = paths.filter(path => changes[path] !== null && looksBinary(bytes(changes[path]!)));
      const literal = (list: string[]) => list.map(path => ':(literal)' + path);
      let diff = '';
      for (const [list, extra] of [[paths.filter(path => !binary.includes(path)), ['--text']], [binary, []]] as Array<[string[], string[]]>)
        for (let i = 0; i < list.length; i += 500) diff += (await this.git([...compare, '-U10', ...extra, commit, '--', ...literal(list.slice(i, i + 500))], { env })).toString('utf8');
      if (binary.length) diff += `\n[Binary files, not shown: ${binary.slice(0, 200).join(', ')}${binary.length > 200 ? ` and ${binary.length - 200} more` : ''}]\n`;
      const tree = (await this.git(['write-tree'], { env })).toString('utf8').trim();
      return { tree, modes, diff: diff.length <= MAX_DIFF ? diff : `${diff.slice(0, MAX_DIFF)}\n[The diff is ${diff.length} characters and is cut here. Read the changed files in the workspace for the rest: ${paths.slice(0, 500).join(', ')}${paths.length > 500 ? ` and ${paths.length - 500} more files. Request a smaller change if you cannot review them all` : ''}]` };
    });
  }
  private async withIndex<T>(operation: (env: Record<string, string>) => Promise<T>): Promise<T> {
    const folder = mkdtempSync(join(this.directory, 'index-'));
    try { return await operation({ GIT_INDEX_FILE: join(folder, 'index') }); } finally { rmSync(folder, { recursive: true, force: true }); }
  }
}
function looksBinary(content: Buffer): boolean {
  let odd = 0;
  for (const byte of content) if (byte < 9 || byte > 13 && byte < 32 || byte === 127) odd++;
  return odd > (isUtf8(content) ? Math.max(8, content.length / 20) : content.length / 20);
}
/** On a Mac, App.js and app.js are one file, so the checks could test something other than what is published. */
function refuseLookalikes(existing: string[], added: string[]): void {
  const parts = (path: string) => path.split('/').map((_, i, all) => all.slice(0, i + 1).join('/')), fold = (path: string) => path.normalize('NFD').toLowerCase().toUpperCase().normalize('NFC');
  const spelling = new Map<string, Set<string>>();
  for (const part of existing.flatMap(parts)) { const key = fold(part), known = spelling.get(key); if (known) known.add(part); else spelling.set(key, new Set([part])); }
  for (const part of added.flatMap(parts)) {
    const known = spelling.get(fold(part));
    if (known && !known.has(part)) throw Error(`This path differs only in case or accents from an existing one: ${part}`);
    if (!known) spelling.set(fold(part), new Set([part]));
  }
}
const blobSha = (content: Buffer) => createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
const bytes = (content: string | { base64: string }): Buffer => typeof content === 'string' ? Buffer.from(content) : Buffer.from(content.base64, 'base64');

/** The real location of a workspace path. Links are refused, so a repository can't point the coordinator at its own files. */
export function workspacePath(root: string, path: string): string {
  if (!path || path.includes('\0') || path.split('/').some(part => !part || part === '.' || part === '..')) throw Error(`Unsafe workspace path: ${path}`);
  const segments = path.split('/');
  for (let i = 1; i <= segments.length; i++) {
    const link = lstatSync(join(root, ...segments.slice(0, i)), { throwIfNoEntry: false })?.isSymbolicLink();
    if (link) throw Error(`The factory cannot write through a link: ${path}`);
  }
  return join(root, path);
}
export function applyChanges(root: string, changes: Changes): void {
  const items = Object.entries(changeSet(changes));
  // Deletions first, so a file can become a folder, a folder a file, or a name change only its case.
  for (const [path, content] of items) if (content === null) rmSync(workspacePath(root, path), { force: true });
  for (const [path, content] of items) if (content !== null) {
    const target = workspacePath(root, path);
    if (lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) removeEmpty(target);
    mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, bytes(content));
  }
}
function removeEmpty(directory: string): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) if (entry.isDirectory()) removeEmpty(join(directory, entry.name));
  rmdirSync(directory);
}
