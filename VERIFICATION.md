# Verification

What has been checked, and what hasn't. Each run below used a disposable
container that was removed afterwards.

## December 24, 2026

| Check | Result |
| --- | --- |
| Types and tests | 70 passed; the browser test runs separately |
| Real Codex CLI 0.179.0 against a fake model | 7 passed |
| Workflow integration | 4 passed |
| Clean install with an empty home folder | Passed |
| Chromium page test with screenshot and MP4 | Passed |

Static analysis (Semgrep), dependency (OSV-Scanner) and secret (Gitleaks) scans
reported no findings.

## Live runs with Codex on Docker, December 23, 2026

We gave the factory the same small task twice: add a command to this repository.
Both runs used Codex CLI 0.179.0, `gpt-6-luna` and a ChatGPT sign-in, on the
default Docker setup.

| | First run | Second run |
| --- | --- | --- |
| Time | 1 min 58 s | 2 min 22 s |
| Model requests | 11 | 17 |
| Result | Pull request with a bug | Working pull request |

Both changed only the files they were allowed to change, removed every container
and left no key or token in the saved evidence.

**The first change had a bug.** The new command always reported `config.json` as
invalid. Its tests used a stand-in for reading the file, so they passed, and the
verify and review stages approved it. We found it by running the command.

We then told the builder and verifier to use a change for real, not only test it.
In the second run the builder did, and the command worked in every case we tried
ourselves. The verifier's own attempt failed on a typo in its script, and the pull
request said that nothing beyond the tests had been verified. We then told the
verifier to fix such mistakes and retry.

**A fresh machine.** We ran it a third time in a bare Node container, on a small test
repository, changing only the repository, branch and sign-in in the example config.
It opened a working pull request in 1 min 43 s. The verifier tried the change
itself, and the coordinator's own test run passed in a separate container.

An earlier try stopped at the first model request because our OpenAI key had
expired. Four runs of three small tasks don't measure quality.

## Earlier live runs

In November 2026 an earlier version ran with a real model on our own container
service, not the default Docker setup. One run fixed a bug in a small sample
project and was graded by the judge. Another opened a real one-file pull request
on GitHub, which we closed after checking it.

**A larger repository.** On December 24 we gave it a repository of 1,510 files and
asked it to retire an old module. It moved the remaining code off the module, deleted
the module and its test, and added new tests. The pull request took 2 min 8 s and
worked. This run came just before the last small fixes to the file handling.

## Security review

A separate AI reviewer read the code before release and found six problems, then two gaps in our fixes. It also reviewed the later switch to
Git checkouts and found two serious problems and several smaller ones. The main
ones: code under test could tamper with the verifier's report, and issue text could
mention people or close issues from a pull request. We fixed or documented all of them;
[SECURITY.md](SECURITY.md) lists the limits that remain. No outside firm has audited it.

## Not yet checked

- A live run with an OpenAI API key and Codex.
- A live run started from a GitHub issue. The live runs used task files.
- Grading and self-improvement with Codex and a real model.
- Whether instruction changes improve later runs.

## Run it yourself

```sh
npm ci
npm run check             # types and tests
npm run build
npm run test:integration  # the real worker, with outside services intercepted
npm run test:package      # a clean copy, installed with an empty home folder
npm run test:browser      # real Chromium and FFmpeg
npm run test:codex        # real Codex, fake model; Linux only
```

Tests intercept GitHub, the model and Docker. They cover issue admission, spec
approval, publishing the exact verified change, failed checks overriding an
agent's claims, bounded instruction edits, evidence citations and credential
handling. They don't measure model quality or prove container isolation.
