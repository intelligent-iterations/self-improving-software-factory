// Runs the Codex tests with the real, pinned CLI against a fake model. Needs Linux; costs nothing.
import { spawnSync } from 'node:child_process';
const result = spawnSync('npx', ['tsx', '--test', 'test/codex.test.ts'], { stdio: 'inherit', env: { ...process.env, FACTORY_REAL_CODEX: '1' } });
process.exitCode = result.status ?? 1;
