import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runTrustedProcess } from 'ii-agent-runtime/pipeline';

/** The Codex CLI release that runs inside workers. The hashes are npm's published integrity values for @openai/codex. */
export const CODEX_VERSION = '0.179.0';
const RELEASES: Record<string, { target: string; sha512: string }> = {
  x64: { target: 'x86_64-unknown-linux-musl', sha512: '4+3scHuHLyLkwveuIEifTvBeNJq+P66Y1S/e/b6DhJ07egobs0yjfLqDt4eLgrKHqGjjZOZGPC7D6ExlGWBMqA==' },
  arm64: { target: 'aarch64-unknown-linux-musl', sha512: 'lC8ru79BqsM45MgS5GD7oRYKucRp7KrKrSPkk9WMecOZPJ2M9HQc/RAHn7kujvevS5UDQG1d+eBAExAvL9jTzg==' },
};
export const CODEX_FILES = ['codex-package.json', 'bin/codex', 'bin/codex-code-mode-host', 'codex-path/rg'];
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;

/**
 * Downloads Codex once to the coordinator, checks it against the pinned hash and returns its directory.
 * Workers have no network, so the coordinator loads these files into each container.
 */
export async function codexCli(stateDirectory: string, signal: AbortSignal, options: { fetch?: typeof fetch; arch?: string } = {}): Promise<string> {
  const arch = options.arch ?? process.arch, release = RELEASES[arch];
  if (!release) throw Error(`Codex workers support x64 and arm64 Docker hosts, not ${arch}`);
  const parent = join(stateDirectory, 'codex-cli'), directory = join(parent, `${CODEX_VERSION}-${arch}`);
  if (existsSync(directory)) return directory;
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const staging = join(parent, `.download-${randomBytes(8).toString('hex')}`); mkdirSync(staging, { mode: 0o700 });
  try {
    const response = await (options.fetch ?? fetch)(`https://registry.npmjs.org/@openai/codex/-/codex-${CODEX_VERSION}-linux-${arch}.tgz`,
      { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]) });
    if (!response.ok || !response.body) throw Error(`Could not download Codex ${CODEX_VERSION} from npm (HTTP ${response.status})`);
    const hash = createHash('sha512'), chunks: Uint8Array[] = []; let bytes = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      bytes += chunk.length; if (bytes > MAX_ARCHIVE_BYTES) throw Error('Codex download is larger than expected');
      hash.update(chunk); chunks.push(chunk);
    }
    if (hash.digest('base64') !== release.sha512) throw Error(`Codex ${CODEX_VERSION} does not match its pinned hash; nothing was installed`);
    const archive = join(staging, 'codex.tgz'); writeFileSync(archive, Buffer.concat(chunks), { mode: 0o600 });
    await runTrustedProcess({ command: 'tar', args: ['-xzf', archive, '-C', staging, '--strip-components=3', ...CODEX_FILES.map(file => `package/vendor/${release.target}/${file}`)],
      cwd: staging, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, timeoutMs: 120000, maxOutputBytes: 8192, signal });
    rmSync(archive);
    if (JSON.parse(readFileSync(join(staging, 'codex-package.json'), 'utf8')).version !== CODEX_VERSION) throw Error('Codex package reports a different version');
    // Rename last, so an interrupted download never looks installed.
    try { renameSync(staging, directory); } catch (error) { if (!existsSync(directory)) throw error; }
    return directory;
  } finally { rmSync(staging, { recursive: true, force: true }); }
}
