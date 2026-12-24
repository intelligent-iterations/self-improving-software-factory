# Security

Report a vulnerability privately to security@intelligentiterations.com, or through
GitHub's **Report a vulnerability** button when it is available. Please don't open
a public issue.

Fixes go into the latest release. Older versions don't get separate patches.

## What the factory protects

- GitHub and model credentials stay in the coordinator process. Agents get neither.
- The default Docker worker has no network, no Docker socket and no mount of your
  files. It talks to the coordinator over stdin and stdout.
- Product changes can touch only `writablePaths`. Separate pull requests can add
  specs under `specs/` or edit the instruction files you list. Scoring rubrics and
  the factory's own permissions are out of reach.
- With Docker, the coordinator runs your checks itself, each in a separate
  container that no agent has used. Those results decide whether a pull request opens.
- Issue and model text is defused before it goes on GitHub, so it can't mention
  people, close issues or hide links.
- A person merges every pull request, including changes to instructions.

## What it does not protect

- The coordinator is trusted, and it can use your Docker daemon.
- Docker containers share the host kernel. Use a dedicated machine or VM for
  repositories you don't trust.
- Repository code runs beside the agent in its container, so hostile code could
  mislead the agent's own verdict or summary. Checks are only as honest as the tests
  in the repository, which the agent may be allowed to edit.
- Spec pull requests contain the agent's Markdown files as written. Links inside
  them are not defused.
- Fleet workers report their own check results; the separate check container is
  Docker only.
- Anyone who can edit an issue can change the task until the run starts. Read the
  issue before you add the intake label, and don't let issue templates add it.
  Comments count only from owners, members and collaborators.
- Agents can read everything in `includePaths`, which is the whole repository by default.
  What they read, and the task text, goes to your model provider.
- Model scores are judgments. Read the change before you merge it.
