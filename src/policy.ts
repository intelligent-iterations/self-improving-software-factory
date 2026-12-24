import { object, text, type Config, type FactoryPolicy, type Snapshot, type Stage } from './contracts.js';

/** The repository policy can select behavior only within the operator's outer authority. */
export function readPolicy(config: Config, snapshot: Snapshot): FactoryPolicy {
  if (!config.policyPath) return { schemaVersion: 1, triageReproduction: false, stageGuidance: {} };
  let raw: unknown;
  try { raw = JSON.parse(snapshot.files[config.policyPath]!); }
  catch { throw Error(`policyPath: ${config.policyPath} must contain valid JSON`); }
  const policy = object(raw, 'factory policy');
  if (Object.keys(policy).some(k => !['schemaVersion', 'triageReproduction', 'stageGuidance'].includes(k)) || policy.schemaVersion !== 1 || typeof policy.triageReproduction !== 'boolean') throw Error('Factory policy requires schemaVersion:1, triageReproduction and stageGuidance only');
  if (policy.triageReproduction && !config.allowTriageReproduction) throw Error('Factory policy requests triage reproduction outside allowTriageReproduction');
  const guidance = object(policy.stageGuidance, 'stageGuidance');
  const allowed: Stage[] = ['reproduction', 'triage', 'spec', 'implementation', 'verification', 'review', 'monitor'];
  for (const [stage, value] of Object.entries(guidance)) {
    if (!allowed.includes(stage as Stage)) throw Error('Factory policy may specialize delivery stages only; it cannot edit the scoring or improvement rubric');
    text(value, 'stageGuidance.' + stage, 8000);
  }
  return { schemaVersion: 1, triageReproduction: policy.triageReproduction, stageGuidance: guidance as FactoryPolicy['stageGuidance'] };
}
