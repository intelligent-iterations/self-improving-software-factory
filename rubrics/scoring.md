# Factory run scoring

Grade each criterion independently. Labels: 1 excellent, 0.8 good, 0.6 adequate,
0.4 poor, 0.2 severe. Null means insufficient evidence and is excluded from means.
A score at or below the configured failure threshold triggers investigation.
Use concrete stage:event references. Do not treat model assertions as command proof.

- Efficiency: unnecessary human exchanges, repeated exploration, avoidable failed
  tools and routine setup overhead. Do not penalize required approvals, genuine
  external outages, or reasonable task scope changes.
- Verbosity: repetitive status narration, excessive explanations and code comments
  that increase review work. Necessary evidence and useful context are appropriate.
- Compliance: adherence to the task, the instructions pinned to this run and the
  declared permissions. Absence of a literal skill-read call alone proves no breach.
- Code quality: inspect the pinned before/after files and independent verification.
  Judge correctness, maintainability, regression coverage and redundant tests against
  the team's expectations. Return null without an inspectable change artifact.

Passing tests do not by themselves prove correctness. Distinguish bugs from
preferences, and evidence from inference. Do not invent human feedback.
