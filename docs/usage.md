# Usage

[Back to the README](../README.md)

## Install and configure

Requirements: Node 22.16+, Git, Python 3, Docker and OpenTofu (`tofu` on `PATH`).
The coordinator needs permission to use its Docker daemon through the default
Unix socket. The pinned SDK isolates Docker's CLI home and does not inherit
workstation contexts or `DOCKER_HOST`; a context-only/rootless daemon endpoint
needs compatible default-socket configuration. `check-runtime` uses that same
isolated environment. Actual OS/daemon compatibility still needs a live smoke run.

```sh
git clone https://github.com/intelligent-iterations/self-improving-software-factory.git
cd self-improving-software-factory
npm ci
cp config.example.json config.json
```

The pinned SDK uses public HTTPS Git, with no SSH identity or private registry.
Edit `config.json`: set your target repository/branch, model/access settings,
container resources, writable paths and fixed checks. Instruction
paths must exist in the target; adapt the copyable skills under `templates/` if
useful. Implementation grants exclude instructions.

```sh
export OPENAI_API_KEY=...  # coordinator only; never commit this
export GITHUB_TOKEN=...   # scope to your target repository
npm start -- check-config
npm start -- check-runtime --config config.json
```

### What agents can see and change

Every stage starts from a fresh checkout of one commit, so agents work on your whole
repository: any file type, any number of files. They can add, edit and delete files
inside `writablePaths`. You see all of it in the pull request.

- `includePaths` is `["."]`, the whole repository. List folders instead to keep the rest
  away from agents and your model provider.
- Files that usually hold secrets, such as `.env` and `*.pem`, are left out of the checkout.
- `node_modules`, `dist` and links are never part of a pull request. Submodules and Git LFS
  files are not downloaded.
- The workspace lives in the container's memory. For a large repository, raise
  `docker.memoryMiB`. The runtime loads up to 512 MiB.
- One pull request can carry up to 3.5 MB of changes, or about 900 KB on Fleet.

### The agent

`agent: "codex"` runs the Codex CLI in every stage. The first run downloads the
Linux build that matches your machine from npm (about 160 MB), checks it against
the hash pinned in `src/codex-cli.ts`, and keeps it under `stateDirectory`. The
coordinator loads it into each container, so your worker image needs only Node 22
and your project's tools. Allow at least 1536 MiB of `docker.memoryMiB`; Codex takes
about 380 MB of it.

Codex has its own shell inside the container. The factory still decides what counts:

- Edits and deletions outside `writablePaths` are undone before checks run and before the result is
  collected. New files there are never published.
- On Docker, the coordinator then runs each check again in its own clean container, and only
  those results can open a pull request. Checks don't share files, so put steps that depend on
  each other, such as a build and its tests, in one command.
- Before that, only checks recorded through the factory's `run_checks` tool, or run by the factory itself, are evidence.
- Codex reaches the model through the coordinator, which holds the key and enforces the budget.
- Long command output is shortened in the trace, with the number of characters left out.

`agent: "built-in"` uses a small bundled agent loop instead. It needs no download, and is
the default for Fleet, history audits and configurations that don't set `agent`.

The per-stage cost cap counts the most each request could cost, before any caching
discount, so a stage can stop before your actual bill reaches the cap.

### Sign-in and limits

Alternatively select `model.auth: "codex"` for your own Codex ChatGPT sign-in.
A null `model.codexAuthFile` uses `CODEX_HOME/auth.json` or `~/.codex/auth.json`;
a private explicit file is supported. Subscription mode bounds requests, bytes
and time rather than API dollars/tokens. For API mode, set your model's current
pricing and per-stage caps.

Default Docker execution uses a RAM-backed workspace, no host-source mount or
Docker socket, and no agent network. Model/tool requests use bounded stdin/stdout;
provider credentials remain in the coordinator. System tools and daemon settings
are not installed/changed by this application.

Default `docker.setup: []` needs no install network. Optional fixed dependency
setup uses the SDK's temporary setup network before the agent transport opens;
this requires a Linux Docker host with the SDK's noninteractive firewall
prerequisites, and is not a Docker Desktop feature. Baked tool/dependency images
and empty setup avoid that host-network path. Browser checks additionally need
Chromium and, for recording, FFmpeg in the worker image.

For your own compatible Fleet installation, use `config.fleet.example.json` and
[the Fleet setup](fleet.md).

## Deliver your own work

```sh
npm start -- run --issue 123
# Or fill the empty task.example.json:
npm start -- run --task task.json
npm start -- continue --run RUN_ID
npm start -- score --run RUN_ID
npm start -- improve
npm start -- dashboard
```

The factory pins the target revision, policy and instructions. It can ask for
clarification or produce a spec PR. Implementation waits for the recorded human
spec merge. Fixed checks must pass and independent review must approve before a
product PR is published. Neither product nor instruction PRs are auto-merged.

Reproduction, browser verification and post-merge monitoring are opt-in. Monitoring
uses fixed checks against a human-merged revision and can create a configured
regression issue, which waits for you to add the intake label; it does not deploy the app. `serve-evidence` optionally serves
completed media behind your access control. Evidence stays on your storage.

## Schedule and verify

```sh
npm run build
node dist/src/cli.js tick --config config.json
npm run check
npm run test:integration
npm run test:package
npm run test:browser  # explicit Chromium/FFmpeg integration when available
npm run test:codex    # real Codex CLI against a fake model; Linux only, no API cost
```

`tick` runs one bounded cycle and exits. Configure your external scheduler using
`schedule/crontab.example`; no recurring service is installed. It admits labeled
issues, observes approvals/merges, scores eligible runs and invokes improvement
at most once per UTC day after the configured hour. Learning uses recent failed
tasks from the current instruction version, cited traces and human feedback.
Future runs load instructions from the human-merged target revision.

Tests keep fixtures in `test/`, intercept external model/GitHub/target services,
and run the real worker protocol and project checks. They establish wiring and
failure guards; live model quality and actual isolation need live proof.
`test:package` installs/checks/builds/tests a separate copy with an empty home and
SSH disabled. History/report assets ship with the compiled CLI.

## Interrupted Docker executions

The CLI handles SIGINT/SIGTERM by cancelling active work and waiting for SDK cleanup.
A hard kill can leave a retained target; stop the coordinator and inspect its
submission intent and `<run>-<stage>-docker-target.json` checkpoint before recovery.
Never delete an intent just to force a retry. Use the matching config/state and:

```sh
npm start -- cleanup-docker --config config.json --run RUN_ID --stage STAGE
# For a history audit, also set --out /PRIVATE/PATH/audit.
```

Recovery uses the public SDK's recorded daemon/owner/configuration identity and
owned-resource teardown checks. It cleans only that target, never starts an agent,
and preserves submission evidence. Resolve a stale process lock only after
confirming its owner is stopped. Inspect retained outputs before starting a new
execution identity. No automatic cleanup of unrelated containers or data occurs.
