# Resolver

## Interface

```sh
skill-manager resolve "task description" --json
skill-manager resolve "task description" --harness codex --budget 6000
```

The output lists package IDs, scores, match reasons, estimated instruction tokens, dependencies and supporting resource paths. Resolution may return no skills. Selection is capped at five packages.

## Ranking and safety

The deterministic local resolver combines name and description matches with FTS5 evidence from package text. Common prompt filler and action words are ignored. A candidate needs a meaningful name or description match; package-text search and harness provenance only adjust ranking and cannot select an otherwise unrelated skill. Weaker matches below 30% of the strongest candidate are dropped.

Same-name variants are reduced to the best ranked package. Declared dependencies may be package IDs or names. Cycles are rejected, and a candidate is rolled back if its dependency closure exceeds either the token budget or five-package limit.

Only packages with runtime trust set to `trusted`, a matching trust hash, and current package integrity can be selected. Untrusted and quarantined packages are omitted. The Skill-Manager gateway package is excluded from its own results. Estimated tokens are based on `SKILL.md` bytes divided by four; supporting resources are listed but loaded only when requested by the caller.

## Limits and measurements

Ranking is lexical, not semantic. The fixed low-signal list and 30% relative-score threshold can miss a useful skill when its description uses different wording. The 20-prompt synthetic fixture evaluation measured 10.6 ms median and 12.19 ms p95 resolver latency. The real personal registry currently has no runtime-trusted packages, so ordinary resolution against that library returns no skills until an owner approves them.
