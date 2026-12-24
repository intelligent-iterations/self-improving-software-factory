export type Stage = 'reproduction' | 'triage' | 'spec' | 'implementation' | 'verification' | 'review' | 'score' | 'improve' | 'monitor';
export type Files = Record<string, string>;
/** New content by path. null deletes the file; base64 is for files that are not text. */
export type Changes = Record<string, string | null | { base64: string }>;
export interface Check { command: string; args: string[]; timeoutSeconds: number }
export interface BrowserConfig { enabled: boolean; executable: string; origin: string; start?: Check; recordVideo: boolean; ffmpeg: string }
export interface FactoryPolicy { schemaVersion: 1; triageReproduction: boolean; stageGuidance: Partial<Record<Stage, string>> }
export interface Artifact { path: string; sha256: string; bytes: number; mediaType: string; relativeFile: string }
export interface RuntimeConfig {
  schemaVersion: 1; stateDirectory: string; execution: 'docker' | 'fleet';
  /** What does the work inside each container: the Codex CLI, or the small built-in loop. */
  agent: 'codex' | 'built-in';
  model: { name: string; auth: 'api-key' | 'codex'; codexAuthFile: string | null; maxInputBytesPerRequest: number; maxResponseBytes: number;
    inputMicrousdPerMillionTokens: number; outputMicrousdPerMillionTokens: number;
    maxRequestsPerStage: number; maxInputTokensPerRequest: number; maxOutputTokensPerRequest: number; maxCostMicrousdPerStage: number };
  fleet?: FleetConfig;
  docker?: { image: string; memoryMiB: number; cpu: number; timeoutSeconds: number; setup: Check[] };
}
export interface FleetConfig {
  url: string; credentialFile: string; gatewayAddress: string; image: string; profile: string;
  gatewayCredential: { capability: string; guestDirectory: string; provision: Check };
  ramMb: number; cpu: number; diskGb: number; timeoutSeconds: number; pollSeconds: number;
}
export function executionSettings(config: RuntimeConfig) {
  const settings = config.execution === 'docker' ? config.docker : config.fleet;
  if (!settings) throw Error('The selected execution backend is not configured');
  return settings;
}
export interface Config extends RuntimeConfig {
  schemaVersion: 1; repository: string; baseBranch: string; stateDirectory: string; intakeLabel: string;
  includePaths: string[]; writablePaths: string[]; instructionPaths: string[]; checks: Check[];
  browser: BrowserConfig; monitoring: { enabled: boolean; checks: Check[]; regressionLabel: string };
  policyPath: string | null; allowTriageReproduction: boolean;
  evidence: { baseUrl: string | null; port: number };
  learning: { improvementHourUtc: number; lookbackHours: number; maxRunsPerTick: number; maxFailuresPerCycle: number;
    minimumDistinctFailures: number; sampleRate: number; failureThreshold: number; maxStagesPerTick: number; maxAttemptsPerIssue: number };
}
export interface Task { id: string; title: string; body: string; issueNumber?: number; url?: string; subjectId?: string }
/** One pinned commit. files holds only the instruction files; stages check out the rest from the commit. */
export interface Snapshot { commit: string; tree: string; files: Files; modes?: Record<string, '100644' | '100755'> }
export interface TraceEvent { id: string; type: string; [key: string]: unknown }
export interface StageInput {
  runId: string; stage: Stage; instructions: string; instructionsDigest: string; configurationDigest: string; context: unknown;
  /** The workspace: this commit, if any, with these changes on top. */
  commit?: string; files: Changes;
  writablePaths: string[]; checks: Check[]; browser?: BrowserConfig;
}
export interface StageOutput {
  value: Record<string, unknown>;
  /** What the agent changed in its workspace, within writablePaths. */
  changes: Changes; events: TraceEvent[]; complete: boolean;
  /** Checks marked runBy ran in a separate container, away from every agent. */
  checks: Array<{ command: string; args: string[]; exitCode: number; stdout: string; stderr: string; runBy?: 'coordinator' }>;
  artifacts: Artifact[];
}
export interface FleetProof { jobId: string; leaseId: string; image: string; vmName: string; cleanupProven: true;
  lifecycle: Array<{ id: string; kind: string; at: string }>;
  observation: { at: string; runtimeAbsent: true; ledgerAbsent: true; reservedRamMb: number; reservedCpu: number } }
export interface DockerProof {
  jobId: string; provider: 'docker-tofu'; executionId: string; image: string; cleanupProven: true;
  lifecycle: Array<{ id: string; kind: string; at: string }>;
  observation: { at: string; runtimeAbsent: true; source: 'ii-agent-runtime.target.close' };
  checkpointDigest: string;
}
export type Proof = FleetProof | DockerProof;
export interface StageRecord { stage: Stage; inputDigest: string; instructionsDigest: string; configurationDigest: string; model: string; workerDigest: string; output: StageOutput; proof: Proof; usage: Record<string, unknown> }
export interface FailedStage { stage: Stage; inputDigest: string; instructionsDigest: string; events: TraceEvent[];
  error: string; submitted?: StageOutput; usage: Record<string, unknown>; complete: false }
export interface Finding { score: number | null; reason: string; evidence: string[] }
export interface Scorecard {
  runId: string; instructionsDigest: string; rubricDigest: string; judgedAt: string;
  criteria: Record<'efficiency' | 'verbosity' | 'compliance' | 'codeQuality', Finding>; failed: boolean;
}
export interface PullRequest { number: number; url: string; head: string; branch: string }
export interface HumanFeedback { id: string; kind: string; actor: 'human' | 'bot'; author: string; body: string;
  state?: string; commit?: string; path?: string; reactions: Record<string, number>; url: string }
export interface Run {
  schemaVersion: 1; id: string; createdAt: string; updatedAt: string; task: Task; source: 'github'; repository: string;
  base: Snapshot; instructions: Files; instructionsDigest: string; configDigest: string;
  policy: FactoryPolicy;
  status: 'running' | 'needs-info' | 'waiting' | 'spec-review' | 'implementation-review' | 'merged' | 'blocked' | 'failed';
  stages: StageRecord[]; spec?: PullRequest; product?: PullRequest; scorecard?: Scorecard; error?: string;
  humanFeedback?: HumanFeedback[];
  monitoring?: { passed: boolean; followupIssue?: { number: number; url: string } };
  mergedCommit?: string;
  failures: FailedStage[];
  sampling?: { rate: number; selected: boolean };
}
export interface Improvement {
  id: string; createdAt: string; instructionsDigest: string; runIds: string[];
  stage: StageRecord; decision: 'no_changes' | 'proposed'; rationale: string;
  changes: Files; pullRequest?: PullRequest;
}
export interface StageRunner { execute(input: StageInput, signal: AbortSignal): Promise<StageRecord> }

export function object(value: unknown, label = 'value'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}
export function text(value: unknown, label: string, max = 32000): string {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > max) throw Error(`${label} must be nonempty text of at most ${max} bytes`);
  return value;
}
/** Files that usually hold secrets. They never enter a workspace and never leave one. */
export const credentialPath = (path: string): boolean => /(?:^|\/)\.env(?!\.(?:example|sample|template)$)(?:\.[^/]*)?(?:\/|$)|\.(?:pem|key|p12|pfx)$/i.test(path);
export function safePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1000 && !/[\u0000-\u001f\u007f\\]|\p{Surrogate}/u.test(value) &&
    value.split('/').every(p => p && !['.', '..', 'node_modules', 'dist', '__proto__', 'prototype', 'constructor'].includes(p) && p.toLowerCase() !== '.git') &&
    !credentialPath(value);
}
/** "." means the whole repository. */
export const within = (path: string, roots: string[]) => roots.some(root => root === '.' || path === root || path.startsWith(root + '/'));
/** Validates a set of changes. Anything a pull request can hold is fine; the total only has to fit the worker's channel. */
export function changeSet(value: unknown): Changes {
  let bytes = 0;
  for (const [path, content] of Object.entries(object(value, 'changes'))) {
    const encoded = content && typeof content === 'object' ? (content as { base64?: unknown }).base64 : undefined;
    if (!safePath(path)) throw Error(`Unsafe path in the changes: ${path}`);
    if (content !== null && typeof content !== 'string' && !(typeof encoded === 'string' && Object.keys(content as object).length === 1 && /^[A-Za-z0-9+/]*={0,2}$/.test(encoded))) throw Error(`Unsupported content for ${path}`);
    bytes += path.length + (typeof content === 'string' ? Buffer.byteLength(content) : encoded === undefined ? 0 : String(encoded).length);
  }
  if (bytes > 3500000) throw Error('The changes exceed 3.5 MB; split the task');
  return value as Changes;
}
