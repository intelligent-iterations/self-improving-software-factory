# Changelog

Notable changes to this project. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow [Semantic Versioning](https://semver.org/). Before 1.0, a minor
version can change settings or behavior; its notes will say so.

## [Unreleased]

## [0.1.0]

The first public release.

### Added

- Turns a GitHub issue or a task file into a pull request: triage, an optional spec,
  build, verify and review, each in a fresh container.
- Agents work on a full Git checkout and can add, edit and delete files in the folders
  you allow.
- Runs on Codex or a built-in agent, with an OpenAI API key or a ChatGPT sign-in.
- A judge that scores finished work, and a daily improver that proposes edits to the
  factory's own instructions when different tasks fail for the same reason.
- An audit of past Codex and Claude Code sessions.
- A spending cap for every stage, and a local dashboard.
- Docker workers with no network and no credentials, or Fleet workers.

### Security

- On Docker, the coordinator runs each check itself, in a container no agent has used.
- Issue and model text can't mention people, close issues or hide links on GitHub.
- Only owners, members and collaborators can add to a task by commenting.

### Known limits

- Not yet run live: Codex with an OpenAI API key, a run started from a GitHub issue,
  and self-improvement with Codex. [What we've checked](VERIFICATION.md)

[Unreleased]: https://github.com/intelligent-iterations/self-improving-software-factory/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/intelligent-iterations/self-improving-software-factory/releases/tag/v0.1.0
