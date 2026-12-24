import { join } from 'node:path';
import { recoverDockerTarget, type DockerTargetCheckpoint } from 'ii-agent-runtime/pipeline';
import { Store, digest } from './store.js';
import { canonicalJson } from 'ii-agent-runtime/runtime';

/** Explicit operator cleanup. It never starts/resumes a worker or drops its submission intent. */
export async function cleanupDocker(store: Store, runId: string, stage: string): Promise<string> {
  const id = runId + '-' + stage;
  const intent = store.readEvidence<{ execution: string; configurationDigest: string }>(id.replace(/-checks$/, '') + '-intent');
  const state = store.checkpoint<DockerTargetCheckpoint>(id + '-docker-target');
  if (!intent || intent.execution !== 'docker' || !intent.configurationDigest || !state) throw Error('No retained Docker execution matching that run/stage');
  if (state.phase === 'cleaned') return 'The SDK checkpoint already records cleanup; no action was taken.';
  let cleaned: DockerTargetCheckpoint | undefined;
  await recoverDockerTarget({ parent: join(store.root, 'docker'), state,
    expected: { configurationDigest: intent.configurationDigest }, executablePath: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    checkpoint: async checkpoint => { store.saveCheckpoint(id + '-docker-target', checkpoint); cleaned = checkpoint; } });
  if (cleaned?.phase !== 'cleaned') throw Error('SDK recovery did not confirm cleanup');
  store.evidence(id + '-operator-cleanup', { observedAt: new Date().toISOString(), checkpointDigest: digest(canonicalJson(cleaned)), cleanupProven: true });
  return 'SDK-owned Docker resources were reconciled and cleaned. Submission evidence was preserved; no agent was restarted.';
}
