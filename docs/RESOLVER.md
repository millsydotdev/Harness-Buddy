# Resolver

## Interface

```sh
skill-manager resolve "task description" --json
skill-manager resolve "task description" --harness codex --budget 6000
```

The output lists package IDs, scores, match reasons, estimated instruction tokens, dependencies and supporting resource paths. Resolution may return no skills. Selection is capped at five packages.

## Ranking and safety

The deterministic local resolver combines name and description matches with FTS5 evidence from package text. Common prompt filler and action words are ignored. Accessibility and front-end phrasing aliases address common vocabulary mismatches, and explicit negation terms downrank excluded domains. Package-text search and harness provenance only adjust ranking and cannot select an otherwise unrelated skill. User-preferred skills and named packs bias relevant matches; short follow-ups can carry forward the latest delivered skills for the same hashed session.

Same-name variants are reduced to the best ranked package. Declared dependencies may be package IDs or names. Cycles are rejected, and a candidate is rolled back if its dependency closure exceeds either the token budget or five-package limit.

Only packages with runtime trust set to `trusted`, an exact matching trust hash, and current package integrity can be selected. Untrusted and quarantined packages are omitted. The Skill-Manager gateway package is excluded from its own results. Runtime context cost includes full rendered instructions and resource-path metadata. The Codex hook fits whole instructions incrementally and uses an integrity-verified discovery path for an oversized skill only when supporting-resource access is allowed; otherwise it records a skip.

## Limits and measurements

Ranking remains lexical, not semantic. On 15 manually labeled tasks against the 25 currently runtime-trusted packages from the personal library, report top-1 and top-5 relevance separately in [the Phase 5 status](PHASE-5.md). This evaluation measures only the approved candidate subset; it does not measure the other 1,585 untrusted packages or replace a larger owner-labeled evaluation set.
