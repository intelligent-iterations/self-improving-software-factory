import { setTimeout as delay } from 'node:timers/promises';
import { object, text, type Config, type Proof } from './contracts.js';
import { privateRead } from './store.js';

export interface FleetDependencies { fetch?: typeof fetch; sleep?: (ms: number, signal: AbortSignal) => Promise<unknown> }
export class Fleet {
  private requests = 0;
  constructor(readonly config: NonNullable<Config['fleet']>, private deps: FleetDependencies = {}) {}
  async request(path: string, signal: AbortSignal, payload?: unknown) {
    if (++this.requests > 1000) throw Error('Fleet request budget exhausted');
    const response = await (this.deps.fetch ?? fetch)(new URL(path, this.config.url), {
      method: payload === undefined ? 'GET' : 'POST', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      headers: { 'X-IIF-Auth': privateRead(this.config.credentialFile), 'content-type': 'application/json' },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    if (!response.ok) { await response.body?.cancel(); throw Error(`Fleet refused ${path.split('?')[0]} (HTTP ${response.status})`); }
    const reader = response.body?.getReader();
    if (!reader) throw Error('Fleet returned an empty response');
    let size = 0; const chunks: Uint8Array[] = [];
    try {
      for (;;) {
        const item = await reader.read(); if (item.done) break;
        size += item.value.length;
        if (size > 2097152) throw Error('Fleet response exceeds 2 MiB');
        chunks.push(item.value);
      }
    } finally { await reader.cancel(); }
    return { data: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown, headers: response.headers };
  }
  async run(jobId: string, source: string, gateway: { endpoint: string; credentialScope: string }, signal: AbortSignal): Promise<Proof> {
    const submittedAt = new Date().toISOString();
    const response = object((await this.request('/jobs', signal, {
      job_id: jobId, profile: this.config.profile,
      resources: { ram_mb: this.config.ramMb, cpu: this.config.cpu, disk_gb: this.config.diskGb, timeout_s: this.config.timeoutSeconds },
      capabilities: ['runtime-docker', 'direct-command-exec-v1', 'fleet-runtime-ready-v1', this.config.gatewayCredential.capability],
      image: this.config.image, runtime: { kind: 'docker' },
      tags: { credential_scope: gateway.credentialScope },
      runner: { kind: 'direct-command', registration: {
        command: 'node', args_json: JSON.stringify(['--input-type=module', '-e', source]), cwd: '/tmp',
        env_json: JSON.stringify({ FACTORY_GATEWAY: gateway.endpoint, FACTORY_TOKEN_FILE: this.config.gatewayCredential.guestDirectory + '/gateway.capability', FACTORY_STAGE: jobId.split(':').at(-1) }),
        artifact_paths_json: '[]', max_log_bytes: '65536',
      } },
      submitted_by: 'self-improving-software-factory', submitted_at: submittedAt,
    })).data);
    if (response.job_id !== jobId) throw Error('Fleet changed the job identity');
    let leaseId = text(response.lease_id, 'Fleet lease ID', 128);
    let cursor: string | undefined;
    const events: Record<string, unknown>[] = [];
    try {
      for (;;) {
        // Read the cursor feed, never the truncated legacy recent-events view.
        for (let page = 0; ; page++) {
          if (page >= 100) throw Error('Fleet audit page budget exhausted');
          const query = new URLSearchParams({ since: submittedAt, limit: '200' });
          if (cursor) query.set('cursor', cursor);
          const reply = await this.request(`/events?${query}`, signal);
          if (!Array.isArray(reply.data)) throw Error('Fleet audit response must be an array');
          for (const raw of reply.data) {
            const event = object(raw);
            if (event.job_id === jobId) {
              if (!events.some(previous => previous.id === event.id)) events.push(event);
              if (typeof event.lease_id === 'string' && ['lease_assigned', 'lease_accepted'].includes(String(event.kind))) leaseId = event.lease_id;
            }
          }
          const next = reply.headers.get('X-IIF-Next-Cursor');
          const more = reply.headers.get('X-IIF-Has-More') === 'true';
          if (next) cursor = next;
          if (!more) break;
          if (!next) throw Error('Fleet omitted the next audit cursor');
        }
        if (events.length > 2000) throw Error('Fleet job audit exceeds 2000 events');
        const lease = object((await this.request(`/jobs/${encodeURIComponent(jobId)}/leases/${encodeURIComponent(leaseId)}`, signal)).data);
        if (lease.id !== leaseId || lease.job_id !== jobId) throw Error('Fleet lease identity changed');
        if (lease.state === 'cleaned') {
          const own = events.filter(e => e.lease_id === leaseId || e.kind === 'job_requested');
          const kinds = new Set(own.map(e => e.kind));
          const required = ['job_requested', 'lease_assigned', 'lease_accepted', 'vm_booting', 'runtime_ready', 'runner_online', 'running', 'finished', 'cleaning', 'cleaned'];
          if (lease.fail_reason) throw Error(`Fleet job ${jobId} failed`);
          // The cursor feed can lag the exact lease read. Wait for both views
          // to agree; never turn a missing event into a successful proof.
          if (required.some(kind => !kinds.has(kind))) {
            await (this.deps.sleep ?? ((ms, sig) => delay(ms, undefined, { signal: sig })))(this.config.pollSeconds * 1000, signal);
            continue;
          }
          if (lease.resolved_image !== this.config.image || typeof lease.reserved_ram_mb !== 'number' || lease.reserved_ram_mb < this.config.ramMb ||
            typeof lease.reserved_cpu !== 'number' || lease.reserved_cpu < this.config.cpu || typeof lease.vm_name !== 'string') throw Error('Fleet omitted the exact image, reservation or runtime identity');
          const cleaned = own.find(e => e.kind === 'cleaned')!;
          const hosts = (await this.request('/hosts', signal)).data;
          if (!Array.isArray(hosts)) throw Error('Fleet hosts response must be an array');
          const host = hosts.map(h => object(h)).find(h => h.id === lease.host_id);
          const sample = object(host?.health_sample ?? {});
          const runtimes = Array.isArray(sample.managed_runtimes) ? sample.managed_runtimes.map(r => object(r)) : [];
          const names = runtimes.flatMap(r => Array.isArray(r.names) ? r.names : []);
          const ledgers = Array.isArray(sample.ledger_vm_names) ? sample.ledger_vm_names : [];
          if (host && typeof sample.collected_at === 'string' && Date.parse(sample.collected_at) >= Date.parse(String(cleaned.ts)) &&
            Array.isArray(sample.ledger_vm_names) && Array.isArray(sample.managed_runtimes) && !ledgers.includes(lease.vm_name) && !names.includes(lease.vm_name)) {
            return { jobId, leaseId, image: this.config.image, vmName: lease.vm_name, cleanupProven: true,
              lifecycle: own.map(e => ({ id: String(e.id), kind: String(e.kind), at: String(e.ts) })),
              observation: { at: sample.collected_at, runtimeAbsent: true, ledgerAbsent: true, reservedRamMb: lease.reserved_ram_mb, reservedCpu: lease.reserved_cpu } };
          }
        } else if (['failed', 'cleanup_failed', 'placement_rejected'].includes(String(lease.state))) throw Error(`Fleet job ${jobId} stopped before successful cleanup`);
        await (this.deps.sleep ?? ((ms, sig) => delay(ms, undefined, { signal: sig })))(this.config.pollSeconds * 1000, signal);
      }
    } catch (error) {
      // Only pending work can be cancelled through this API. Accepted work is bounded
      // by Fleet's timeout. Do not invent an active-cancellation or cleanup guarantee.
      await this.request(`/jobs/${encodeURIComponent(jobId)}/cancel_pending`, AbortSignal.timeout(5000), { detail: 'Factory coordinator stopped observing this job' }).catch(() => undefined);
      const detail = error instanceof Error && error.message.startsWith('Fleet ') ? error.message : 'Fleet observation interrupted';
      throw Error(`Factory stage did not complete with proven cleanup. ${detail}. Inspect Fleet job ${jobId}, lease ${leaseId}; accepted work ends at its Fleet timeout.`);
    }
  }
}
