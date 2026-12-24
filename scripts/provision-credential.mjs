// Trusted coordinator helper for an operator-mounted shared credential root.
// Remote deployments can configure an equivalent authenticated copier.
import { constants, lstatSync, mkdirSync, openSync, readFileSync, closeSync, writeFileSync, readdirSync, unlinkSync, rmdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const [root, operation, ...args] = process.argv.slice(2);
try {
  if (!root || !isAbsolute(root) || !['put', 'remove'].includes(operation)) throw Error('Use an absolute private credential root and put/remove');
  const st = lstatSync(root);
  if (!st.isDirectory() || st.isSymbolicLink() || st.mode & 0o077 || st.uid !== process.getuid()) throw Error('Credential root must be an owned private directory (chmod 700)');
  const scope = args.at(-1);
  if (!/^factory-[a-f0-9]{32}$/.test(scope ?? '')) throw Error('Invalid factory credential scope');
  const target = join(root, scope);
  const names = ['.iif-shared-dir-owner.json', 'gateway.capability'];
  if (operation === 'put') {
    if (args.length !== 2 || !isAbsolute(args[0])) throw Error('put requires a local source directory and scope');
    const content = names.map(name => {
      const fd = openSync(join(args[0], name), constants.O_RDONLY | constants.O_NOFOLLOW);
      try { const data = readFileSync(fd); if (data.length > 4096) throw Error('Oversized credential file'); return data; }
      finally { closeSync(fd); }
    });
    const owner = JSON.parse(content[0]);
    if (owner.schema_version !== 1 || typeof owner.job_id !== 'string' || !owner.job_id.startsWith('factory:')) throw Error('Invalid Fleet owner marker');
    mkdirSync(target, { mode: 0o700 });
    for (let i = 0; i < names.length; i++) writeFileSync(join(target, names[i]), content[i], { mode: 0o600, flag: 'wx' });
  } else {
    if (args.length !== 1) throw Error('remove requires a scope');
    let info;
    try { info = lstatSync(target); } catch (error) { if (error.code === 'ENOENT') process.exit(0); throw error; }
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid()) throw Error('Refusing unsafe credential directory');
    if (readdirSync(target).some(name => !names.includes(name))) throw Error('Refusing a directory with unexpected files');
    for (const name of readdirSync(target)) unlinkSync(join(target, name));
    rmdirSync(target);
  }
} catch (error) { console.error(error.message); process.exitCode = 1; }
