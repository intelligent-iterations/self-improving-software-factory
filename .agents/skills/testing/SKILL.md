---
name: testing
description: Verify a repository change using its existing tests and configured checks, and report observed results and remaining limits.
---

Read the task, repository instructions and relevant existing assertions before
editing. Reproduce reported failures when practical, then make a focused repair.
Preserve useful assertions; add coverage for changed behavior rather than
weakening a check to make it pass.

Use the project's configured commands inside its authorized runtime. Treat
command exit codes and retained output as evidence. Distinguish an existing
failure, an infrastructure problem and a regression caused by the change.
Report what ran, its result and any behavior that remains unverified.

For interactive changes, exercise the affected flow when browser tools are
available and retain the requested evidence. Do not claim visual verification
from code inspection alone. Keep credentials and private files out of test
inputs, output and shareable artifacts.
