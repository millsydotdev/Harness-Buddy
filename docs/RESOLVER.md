# Resolver

## Interface

```sh
skill-manager resolve "task description" --json
skill-manager resolve "task description" --harness codex --budget 6000
skill-manager resolve "Plan a PostgreSQL schema migration" --pack database-change --json
```

The output lists package IDs, scores, match reasons, estimated instruction tokens, dependencies and supporting resource paths. Resolution may return no skills. Selection is capped at five packages.

## Ranking and safety

The deterministic local resolver combines name, description, routing-tag, and FTS5 package-text evidence. Trusted resolution unions all-term matches with partial lexical matches before reranking so one topic in a mixed task does not hide another. Name, description, or routing-tag matches can qualify a candidate; package text alone needs at least three matching nonnumeric terms so incidental examples do not trigger a skill. Common prompt filler and action words are ignored. Accessibility and front-end phrasing aliases address common vocabulary mismatches, with added copywriting, security, and RAG aliases for common task phrasings. Short prompts require candidates to score at least half of the strongest match; longer prompts allow down to 30% to retain specialists for multiple intents. Negated phrases remove up to three following terms so exclusions such as “exclude a full security audit” do not act as positive search terms. Harness provenance only adjusts ranking and cannot select an otherwise unrelated skill. User-preferred skills and named packs bias relevant matches; `--pack` selects from one named pack while still requiring task relevance. Short follow-ups can carry forward the latest delivered skills for the same hashed session.

Skills may declare optional routing metadata in `SKILL.md` frontmatter:

```yaml
metadata:
  tags: [postgres, database migrations]
  stage: plan # plan | investigate | implement | verify
  conflicts: [legacy-migration-guide]
```

Tags provide extra retrieval evidence. Stages label selected skills in the delivered context and group them in resolver output. Conflicts prevent incompatible skills from being selected together. These fields are optional; existing skills remain unchanged. Create a local pack from trusted skill IDs with `skill-manager prefer pack database-change --add <id>...`, then resolve a task with `--pack database-change`.

Same-name variants are reduced to the best ranked package. Declared dependencies may be package IDs or names. Cycles are rejected, and a candidate is rolled back if its dependency closure exceeds either the token budget or five-package limit.

Only packages with runtime trust set to `trusted`, an exact matching trust hash, and current package integrity can be selected. Untrusted and quarantined packages are omitted. The Skill-Manager gateway package is excluded from its own results. Runtime context cost includes full rendered instructions and resource-path metadata. The Codex hook fits whole instructions incrementally and uses an integrity-verified discovery path for an oversized skill only when supporting-resource access is allowed; otherwise it records a skip.

## Limits and measurements

Retrieval uses indexed lexical search plus routing metadata and deterministic reranking, not embeddings. It narrows a large catalogue to a bounded candidate set before loading package instructions; context use does not grow with catalogue size. On 15 manually labeled tasks against the 25-package trusted pilot set at the time of evaluation, top-1 was 13/15 and top-5 was 15/15 (see [the Phase 5 status](PHASE-5.md)). This evaluation does not cover the current expanded trusted set or replace a larger owner-labeled evaluation set.

The expanded-library regression benchmark used the same 10 task prompts, 1,610 registry records, and 1,434 runtime-trusted packages before and after indexed filtering. Before optimization, median resolution was 301.18 ms and p95 was 1,660.88 ms. After optimization, following one warm-up per task over 50 measured runs, median was 22.29 ms, p95 was 40.92 ms, maximum was 59.14 ms, with 2.3 selected skills and an average 3,748.8 estimated tokens. Warmed runs avoid counting the initial index metadata refresh. The 10,000-record synthetic indexed-search regression completes in about 108 ms in the test environment; larger 100,000- and 1,000,000-record benchmarks remain scheduled for a later phase.
