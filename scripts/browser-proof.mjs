import { spawnSync } from 'node:child_process';
const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', 'test/browser.test.ts'], {
  env: { ...process.env, FACTORY_BROWSER_PROOF: '1' }, stdio: 'inherit', timeout: 120000,
});
if (result.error) console.error('Browser verification could not start or exceeded two minutes. Install Chromium and FFmpeg in the leased worker image.');
process.exitCode = result.status ?? 1;
