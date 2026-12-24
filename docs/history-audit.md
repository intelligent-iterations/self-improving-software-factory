# Audit your own agent conversations

[Back to the README](../README.md)

Collection/rendering use Python's standard library and contact neither models
nor GitHub. Default sources are your own Codex sessions/archived_sessions and
Claude projects, respecting `CODEX_HOME` and `CLAUDE_CONFIG_DIR`. Add archives:

```sh
npm start -- collect-history --out /PRIVATE/PATH/audit --months 3 \
  --codex-root /YOUR/ARCHIVE/codex-sessions \
  --claude-root /YOUR/ARCHIVE/claude-projects
```

Choose a **new private output directory outside Git**. Collection is read-only,
merges archive/live copies and freezes exact timestamps. It never relocates
originals. Default lookback is three calendar months; `--days N` or
`--since ISO --until ISO` are available. The window is `[since, until)` and no
sessions are sampled. Time-zone-free dates are interpreted as UTC. Explicit missing roots, bad/oversized JSONL, skipped symlinks
and changing files are coverage gaps; incomplete collection is not graded.

Only user/assistant narrative is retained. Tool payloads and recognized harness
metadata are excluded. Credential-shaped/credential-related messages and adjacent
context are withheld. Unknown secret formats cannot be exhaustively recognized:
inspect `history-input.json` before model execution. Private `source-index.json`
maps opaque IDs back to original files.

Additional collection flags:

- `--no-default-sources`: scan only explicit roots.
- `--skills-dir PATH`: add skills; defaults use your own `~/.agents/skills`,
  `~/.codex/skills` and `~/.claude/skills`.
- `--no-default-skills`: disable home skill/guidance discovery.
- `--guidance FILE`: add current instructions for review.
- `--probe-request TEXT`: classify an exact initial request as a separate probe
  cohort. No personal probe patterns are built in.

History audits need **no target GitHub repository or GitHub credential**:

```sh
cp audit.example.json audit.config.json
# Set your own model, access method, image and limits.
npm start -- audit-history --config audit.config.json \
  --out /PRIVATE/PATH/audit --plan
```

The plan makes no model calls. **Execution sends redacted narratives and current
instruction snapshots to your configured model.** Run it explicitly:

```sh
# API example: reserve at most 10,000,000 micro-USD (10 USD) across stages.
# Choose a cap for your actual model pricing, plan and scope.
npm start -- audit-history --config audit.config.json \
  --out /PRIVATE/PATH/audit --execute --max-cost-microusd 10000000

# In configured Codex subscription mode, request/byte/time limits apply instead.
npm start -- audit-history --config audit.config.json \
  --out /PRIVATE/PATH/audit --execute
```

The whole-audit API cap reserves the configured maximum per stage, including
retries and analysis. At the cap, work stops with checkpoints; an explicitly
higher cap can resume. Existing results are reused. `--workers 1..4` controls
concurrency; `--max-batches N` limits one invocation while retaining the full
collection plan. Cached grades must match source evidence and cleanup proof.
Uncertain infrastructure submissions are not blindly retried.

```sh
npm start -- render-history --out /PRIVATE/PATH/audit
# Open /PRIVATE/PATH/audit/report.html in your browser.
```

The offline report has scorecards, filters, cited excerpts, skill decisions,
draft diffs, dark mode and local PNG export, with no external assets. Every grade
cites a real non-withheld event in its segment. Parent, child and operator-probe
cohorts remain separate. Code quality is ungraded without artifacts. Compliance
covers requests, not unknown historical policies. Skill associations are hints,
not proof of activation/causation.

Each qualifying editable skill receives up to four complete cited parent examples;
all failed-parent criterion reports enter a bounded map/reduce synthesis. Temporary
outages, existing rules and handoffs of one incident do not establish an instruction
gap. Draft replacements/diffs stay in the private output. Installed skills are
never modified; drafts require substantive human review.

