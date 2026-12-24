import { join } from 'node:path';
import { Repository } from './repository.js';
import { changeSet, object, text, type Changes, type Config, type PullRequest, type Snapshot, type Task, type HumanFeedback } from './contracts.js';

const sha = (value: unknown) => { if (typeof value !== 'string' || !/^[a-f0-9]{40}$/.test(value)) throw Error('GitHub omitted a pinned commit or tree'); return value; };
export class GitHub {
  private requests = 0;
  constructor(private config: Config, private fetcher: typeof fetch = fetch, private credential = () => process.env.GITHUB_TOKEN ?? '',
    private repository = new Repository(join(config.stateDirectory, 'repository.git'), `https://github.com/${config.repository}.git`, credential)) {}
  private async request(method: string, path: string, payload?: unknown, allowMissing = false): Promise<unknown> {
    if (++this.requests > 1000) throw Error('GitHub request budget exhausted; narrow the workspace');
    const token = this.credential();
    if (!token) throw Error('Set GITHUB_TOKEN on the trusted coordinator for the configured repository');
    const response = await this.fetcher(`https://api.github.com/repos/${this.config.repository}${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json',
        'content-type': 'application/json', 'x-github-api-version': '2022-11-28' },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    if (allowMissing && response.status === 404) { await response.body?.cancel(); return undefined; }
    if (!response.ok) { await response.body?.cancel(); throw Error(`GitHub ${method} ${path.split('?')[0]} failed (HTTP ${response.status}); check GITHUB_TOKEN permissions`); }
    if (response.status === 204) return undefined;
    const reader = response.body?.getReader(); const chunks: Uint8Array[] = []; let bytes = 0;
    if (!reader) throw Error('GitHub returned an empty response');
    try {
      for (;;) { const item = await reader.read(); if (item.done) break; bytes += item.value.length;
        if (bytes > 4194304) throw Error('GitHub response exceeds 4 MiB; narrow the repository'); chunks.push(item.value); }
    } finally { await reader.cancel(); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  }
  async task(number: number): Promise<Task> {
    if (!Number.isSafeInteger(number) || number < 1) throw Error('issue must be a positive integer');
    const issue = object(await this.request('GET', `/issues/${number}`));
    if (issue.pull_request || issue.state !== 'open') throw Error('The task must be an open issue');
    // On a public repository anyone can comment. Only people who can already work on it may add to the task.
    const trusted = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
    const replies = (await this.pages(`/issues/${number}/comments`)).filter(c =>
      object(c.user ?? {}).type !== 'Bot' && trusted.has(String(c.author_association)) && !String(c.body).includes('<!-- factory:')).map(c => `${object(c.user ?? {}).login ?? 'human'}: ${String(c.body ?? '')}`);
    const body = [String(issue.body || '(No description)'), ...(replies.length ? ['Human follow-up:', ...replies] : [])].join('\n\n');
    return { id: `issue-${number}`, issueNumber: number, title: text(issue.title, 'issue title', 500), body: text(body, 'issue body and human follow-up'), url: text(issue.html_url, 'issue URL', 500) };
  }
  async pending(limit: number): Promise<Task[]> {
    const list = await this.request('GET', `/issues?state=open&labels=${encodeURIComponent(this.config.intakeLabel)}&per_page=${limit}&sort=created&direction=asc`);
    if (!Array.isArray(list)) throw Error('GitHub issue list must be an array');
    const tasks: Task[] = [];
    for (const raw of list) if (!object(raw).pull_request) tasks.push(await this.task(Number(object(raw).number)));
    return tasks;
  }
  async markAdmitted(task: Task): Promise<void> {
    if (task.issueNumber) await this.request('DELETE', `/issues/${task.issueNumber}/labels/${encodeURIComponent(this.config.intakeLabel)}`, undefined, true);
  }
  private async pages(path: string): Promise<Record<string, unknown>[]> {
    const result: Record<string, unknown>[] = [];
    for (let page = 1; page <= 10; page++) {
      const data = await this.request('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      if (!Array.isArray(data)) throw Error('GitHub feedback must be an array');
      result.push(...data.map(v => object(v)));
      if (data.length < 100) return result;
    }
    throw Error('GitHub feedback exceeds 1000 records; narrow the task before grading');
  }
  async feedback(number: number): Promise<HumanFeedback[]> {
    const result: HumanFeedback[] = [];
    for (const [kind, path] of [['review', `/pulls/${number}/reviews`], ['comment', `/pulls/${number}/comments`], ['issue-comment', `/issues/${number}/comments`]]) {
      for (const item of await this.pages(path!)) {
        const body = typeof item.body === 'string' ? item.body : '';
        if (!body.trim()) continue;
        const user = object(item.user ?? {}), reactions: Record<string, number> = {};
        for (const [key, count] of Object.entries(object(item.reactions ?? {}))) if (typeof count === 'number') reactions[key] = count;
        result.push({ id: `${kind}-${item.id}`, kind: kind!, actor: user.type === 'Bot' ? 'bot' : 'human',
          author: typeof user.login === 'string' ? user.login : 'unknown', body: text(body, 'feedback body'), reactions,
          url: text(item.html_url, 'feedback URL', 500),
          ...(typeof item.state === 'string' ? { state: item.state } : {}),
          ...(typeof item.commit_id === 'string' ? { commit: item.commit_id } : {}),
          ...(typeof item.path === 'string' ? { path: item.path } : {}) });
      }
    }
    if (Buffer.byteLength(JSON.stringify(result)) > 262144) throw Error('Human review evidence exceeds 256 KiB; no partial review corpus was accepted');
    return result;
  }
  async comment(task: Task, body: string, marker: string): Promise<void> {
    if (!task.issueNumber) return;
    const tag = `<!-- factory:${marker} -->`;
    const existing = (await this.pages(`/issues/${task.issueNumber}/comments`)).filter(c => String(c.body).includes(tag));
    if (existing.length) {
      if (existing.length !== 1 || existing[0]!.body !== `${tag}\n${body}`) throw Error('Existing factory feedback differs from this recorded decision');
      return;
    }
    await this.request('POST', `/issues/${task.issueNumber}/comments`, { body: `${tag}\n${body}` });
  }
  async regression(runId: string, title: string, body: string): Promise<{ number: number; url: string }> {
    const marker = `<!-- factory:monitor-${runId} -->`;
    const existing = (await this.pages(`/issues?state=all&labels=${encodeURIComponent(this.config.monitoring.regressionLabel)}`)).filter(issue => String(issue.body).includes(marker));
    if (existing.length > 1) throw Error('Multiple regression issues match this monitoring run; inspect them before continuing');
    const issue = existing[0] ?? object(await this.request('POST', '/issues', { title: `Regression: ${title}`.slice(0, 240),
      body: `${marker}\n${body}`, labels: [this.config.monitoring.regressionLabel] }));
    return { number: Number(issue.number), url: text(issue.html_url, 'regression issue URL', 500) };
  }
  async snapshot(revision = this.config.baseBranch): Promise<Snapshot> {
    const commit = object(await this.request('GET', `/commits/${encodeURIComponent(revision)}`));
    const pinned = sha(commit.sha);
    return { commit: pinned, tree: sha(object(object(commit.commit).tree).sha), files: await this.repository.read(pinned, this.config.instructionPaths) };
  }
  async checkout(commit: string, directory: string): Promise<void> { await this.repository.checkout(commit, directory, [...this.config.includePaths, ...this.config.instructionPaths]); }
  async diff(commit: string, changes: Changes): Promise<string> { return (await this.repository.propose(commit, changes)).diff; }
  /** Adds what publish needs to prove that GitHub built exactly the reviewed tree. */
  async pinned(base: Snapshot, changes: Changes): Promise<Snapshot & { reviewedTree: string }> {
    const { tree, modes } = await this.repository.propose(base.commit, changes);
    return { ...base, modes, reviewedTree: tree };
  }
  async pull(number: number): Promise<{ head: string; merged: boolean; mergeCommit?: string; url: string }> {
    const value = object(await this.request('GET', `/pulls/${number}`));
    return { head: sha(object(value.head).sha), merged: value.merged === true, url: text(value.html_url, 'PR URL', 500),
      ...(value.merge_commit_sha ? { mergeCommit: sha(value.merge_commit_sha) } : {}) };
  }
  async publish(base: Snapshot & { reviewedTree?: string }, changes: Changes, branch: string, title: string, body: string): Promise<PullRequest> {
    changeSet(changes);
    if (!Object.keys(changes).length) throw Error('Cannot open an empty change proposal');
    const marker = `Factory proposal: ${branch}`;
    const entries = [];
    for (const [path, content] of Object.entries(changes)) entries.push({ path, mode: base.modes?.[path] ?? '100644', type: 'blob',
      ...(content === null ? { sha: null } : typeof content === 'string' ? { content } :
        { sha: sha(object(await this.request('POST', '/git/blobs', { content: content.base64, encoding: 'base64' })).sha) }) });
    const tree = object(await this.request('POST', '/git/trees', { base_tree: base.tree, tree: entries }));
    const expectedTree = sha(tree.sha);
    if (base.reviewedTree && expectedTree !== base.reviewedTree) throw Error('GitHub built a different tree than the one that was reviewed; nothing was published');
    const checkHead = async (head: string) => {
      const commit = object(await this.request('GET', `/git/commits/${head}`));
      if (sha(object(commit.tree).sha) !== expectedTree || !Array.isArray(commit.parents) || commit.parents.length !== 1 ||
        object(commit.parents[0]).sha !== base.commit || !String(commit.message).includes(marker)) throw Error('Existing proposal head does not match the pinned base and verified changes');
    };
    const existing = await this.request('GET', `/pulls?state=all&head=${encodeURIComponent(this.config.repository.split('/')[0] + ':' + branch)}&per_page=10`);
    if (!Array.isArray(existing)) throw Error('GitHub PR list must be an array');
    if (existing.length) {
      const pr = object(existing[0]);
      if (existing.length !== 1 || !String(pr.body).includes(marker) || pr.state !== 'open' || object(pr.base).ref !== this.config.baseBranch) throw Error('Proposal branch already has a conflicting or closed PR');
      await checkHead(sha(object(pr.head).sha));
      return { number: Number(pr.number), url: text(pr.html_url, 'PR URL', 500), head: sha(object(pr.head).sha), branch };
    }
    const ref = await this.request('GET', `/git/ref/heads/${encodeURIComponent(branch)}`, undefined, true);
    let head: string;
    if (ref) {
      head = sha(object(object(ref).object).sha); await checkHead(head);
    } else {
      const commit = object(await this.request('POST', '/git/commits', { message: title + '\n\n' + marker, tree: expectedTree, parents: [base.commit] }));
      head = sha(commit.sha);
      // An uncertain create is reconciled by its exact tree and parent on the next
      // explicit attempt. No branch is force-pushed and no write is blindly retried.
      await this.request('POST', '/git/refs', { ref: `refs/heads/${branch}`, sha: head });
    }
    const pr = object(await this.request('POST', '/pulls', { title, head: branch, base: this.config.baseBranch,
      body: body + '\n\n' + marker, draft: false }));
    return { number: Number(pr.number), url: text(pr.html_url, 'PR URL', 500), head, branch };
  }
}
