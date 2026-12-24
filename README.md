<h1 align="center">
  <picture><source media="(prefers-reduced-motion: reduce)" srcset="assets/readme/banner.png"><img src="assets/readme/banner.gif" width="100%" alt="Software Factory: tickets ride a conveyor past four different robots that plan, build, verify and review"></picture>
</h1>

<p align="center">
  <strong>Issues in. Verified pull requests out. It fixes its own instructions.</strong>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="docs/usage.md">Usage</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="https://discord.gg/DEGQX9RVNn">Discord</a>
</p>

Label a GitHub issue. Four agents take it from there, each in its own container, and you get a pull request.

<table>
  <tr>
    <td width="25%"><picture><source media="(prefers-reduced-motion: reduce)" srcset="assets/readme/plan.png"><img src="assets/readme/plan.gif" width="100%" alt="A small blue robot in a beret writes a plan"></picture></td>
    <td width="25%"><picture><source media="(prefers-reduced-motion: reduce)" srcset="assets/readme/build.png"><img src="assets/readme/build.gif" width="100%" alt="A wide yellow robot in a hard hat hammers"></picture></td>
    <td width="25%"><picture><source media="(prefers-reduced-motion: reduce)" srcset="assets/readme/verify.png"><img src="assets/readme/verify.gif" width="100%" alt="A tall green robot with one big eye uses a magnifying glass"></picture></td>
    <td width="25%"><picture><source media="(prefers-reduced-motion: reduce)" srcset="assets/readme/review.png"><img src="assets/readme/review.gif" width="100%" alt="A pink robot in a judge's wig stamps the work"></picture></td>
  </tr>
  <tr>
    <td valign="top"><strong>Plan</strong><br>Reads the issue. Writes a spec if it's vague.</td>
    <td valign="top"><strong>Build</strong><br>Makes the change in the folders you allow.</td>
    <td valign="top"><strong>Verify</strong><br>Runs your tests and uses the change.</td>
    <td valign="top"><strong>Review</strong><br>Approves it, or no pull request.</td>
  </tr>
</table>

- Runs on [Codex](https://github.com/openai/codex), with a ChatGPT subscription or an OpenAI API key.
- By default, containers have no network. They never see your keys. Built on [II Agent Runtime](https://github.com/intelligent-iterations/ii-agent-runtime).
- Nothing merges without you.

## Quick start

You need [Node.js 22.16+](https://nodejs.org/), Git, Docker and [OpenTofu](https://opentofu.org/docs/intro/install/).

```sh
git clone https://github.com/intelligent-iterations/self-improving-software-factory.git
cd self-improving-software-factory
npm ci
cp config.example.json config.json
```

1. In `config.json`, set `repository`, `writablePaths` (what agents may change) and `checks` (your test command).
2. Copy [`templates/.agents`](templates/.agents) into that repository and merge it. These are the instructions the factory follows and improves.
3. Choose how to pay for the model:
   - **ChatGPT subscription:** run `codex login`, then set `model.auth` to `"codex"` and `model.name` to a model your plan includes.
   - **API key:** `export OPENAI_API_KEY=...`. Each stage stops at $2 by default.

```sh
export GITHUB_TOKEN=...     # contents, issues and pull requests on that repository

npm start -- check-config
npm start -- check-runtime --config config.json
npm start -- run --issue 123
```

[All settings](docs/usage.md) · [Run it on a schedule](docs/usage.md#schedule-and-verify) · [Recover an interrupted run](docs/usage.md#interrupted-docker-executions)

## How it improves itself

```mermaid
flowchart LR
  A["A run<br>finishes"] --> B["A judge<br>grades it"] --> C["Same failure<br>in two tasks"] --> D["Pull request<br>to fix the<br>instructions"]
```

You merge the fix, and the next runs use it. It can edit only its instruction files, never the grading rules.

It can also grade your past Codex and Claude Code sessions. [Audit your history](docs/history-audit.md)

---

By [Intelligent Iterations](https://intelligentiterations.com/). [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [Verification](VERIFICATION.md) · [Apache-2.0](LICENSE)
