import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from './contracts.js';

/** Operator-owned provisioning, outside the untrusted worker and secret-free JobRequest. */
export async function stageCredential(config: NonNullable<Config['fleet']>['gatewayCredential'], jobId: string, scope: string, token: string) {
  const directory = mkdtempSync(join(tmpdir(), 'factory-capability-'));
  const invoke = (args: string[]) => new Promise<void>((resolve, reject) => {
    const c = config.provision;
    execFile(c.command, [...c.args, ...args], { timeout: c.timeoutSeconds * 1000, maxBuffer: 4096,
      env: { PATH: process.env.PATH, HOME: process.env.HOME }, windowsHide: true }, error => {
      if (error) reject(Error(`fleet.gatewayCredential.provision failed during ${args[0]}; inspect the operator provisioner without logging credential contents`));
      else resolve();
    });
  });
  writeFileSync(join(directory, '.iif-shared-dir-owner.json'), JSON.stringify({ schema_version: 1, job_id: jobId }), { mode: 0o600 });
  writeFileSync(join(directory, 'gateway.capability'), token, { mode: 0o600 });
  try { await invoke(['put', directory, scope]); }
  catch (error) { rmSync(directory, { recursive: true, force: true }); await invoke(['remove', scope]).catch(() => undefined); throw error; }
  rmSync(directory, { recursive: true, force: true });
  return async () => { await invoke(['remove', scope]); };
}
