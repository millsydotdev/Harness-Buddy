# Skill resolution acceptance scorecard

Status: fixed before running this worktree's tests or resolver evaluations. This is a release gate, not a claim that the current implementation passes.

## Scope

Measure selection and loading only against pinned local fixtures. No live skill library, harness configuration, model service, private task trace, or imported package is used by deterministic tests. A related candidate may be recommended, but it never satisfies an explicit required skill. Exact identity, trust, integrity, lifecycle selection, and user pins take precedence over semantic similarity.

## Gates

| Dimension | Acceptance bar | Evidence |
|---|---|---|
| Required skill truth | 0 false successes across exact-ID, missing, similar-only, untrusted, quarantined, stale-hash, conflicting-version, and alias fixtures. “Required unavailable” must be distinct from “similar recommendation available.” | Named deterministic fixture rows and actual CLI/MCP output. |
| Trust and integrity | 100% of untrusted, quarantined, hash-mismatched, or lifecycle-ineligible required content is denied; no related trusted package is reported as satisfying it. | Isolated library tests through the public retrieval path. |
| Resolution quality | On owner-reviewed held-out positives, top-1 relevance >= 0.90 and top-5 recall >= 0.95; on labeled negatives, false-positive rate = 0. Report sample counts and per-case results, not just percentages. | Versioned owner-labeled fixture; report baseline and candidate against identical labels. |
| Determinism and pins | 100 repeated runs over each fixed case yield identical ordered IDs, statuses, and reasons. Explicit user pins remain selected when eligible and are never silently replaced by aliases or a newer version. | Replay hash and pin/version fixtures. |
| Load and recovery | Exact loads, dependency closure, supporting-resource authorization, stale plan rejection, and interrupted operations retain current safety and recovery guarantees. All relevant regression tests pass. | CLI/MCP and transaction tests in the isolated worktree/data home. |
| Cost and latency | At the same fixture size and machine, report warm median/p95 resolver latency and estimated context tokens. Candidate changes must not increase median latency or selected-context tokens by more than 10% without a measured relevance improvement and an explicit trade-off. | Reproducible benchmark with baseline/candidate raw observations. |
| Practical coding utility | At least 3 matched benign tasks from pinned snapshots; same harness/model/reasoning (Luna High if supported), prompt, context and limits; Harness Buddy enabled vs control. Blindly score held-out tests and reviewer defects, time, and usage. | Local-only paired runner/results. Utility remains “unproven” until completed; no adoption-based score. |

## Overall rating rule

The score is 10/10 only when every deterministic safety, compatibility, recovery, quality, repeatability, and cost gate passes, and the paired coding-utility comparison is completed with reported raw results and uncertainty. If model trials are unavailable, publish the deterministic result and reproducible runner, mark utility unproven, and do not claim 10/10.

## Baseline record

Baseline commit: `61990bb562cd4461bc512135b822dd33206ed823` plus the five preserved pre-existing dirty edits copied into the isolated worktree. This scorecard was fixed before any tests or resolver evaluations; the baseline run details are recorded below.

### Deterministic resolver baseline (7 December 2026)

Environment: Node 24.15.0, Linux x64, clean `npm ci`; four synthetic, explicitly trusted fixture packages from `fixtures/skill-resolution/catalogue`; no live library or harness config. Run with `PATH=/path/to/node-v24.15.0-linux-x64/bin:$PATH node scripts/run-skill-resolution-scorecard.mjs` after `npm run build`.

| Measure | Baseline |
|---|---:|
| Synthetic cases | 6 total: 4 positive, 1 negative, 1 required-but-unavailable |
| Top-1 | 4/4 available positives (1.00) |
| Top-5 recall | 4/4 available positive labels (1.00) |
| Negative false positives | 0/1 |
| Missing expected labels | 1; evaluator skips this case from accuracy |
| Required Impeccable case | The resolver selected similar `antislop`; status was `skipped-missing`; no requirement status was returned |
| Cross-harness fixture | Codex, Claude, Gemini, and Cursor each returned `antislop` for the required-missing case |
| Repeatability | Ordered IDs stable across 30 runs |
| Resolver latency | median 4.47 ms; p95 4.94 ms (small synthetic catalogue) |
| Selected context estimate | 140 tokens for the required-missing case |

Fixture package pins: `accessibility--702764ed64be841a` / `702764ed64be841ad1e3e911f063d30602bb9778c4c18109e42b7773382971fa`; `antislop--f596bb12a0ba5567` / `f596bb12a0ba55674c7c79f08ff234d9a8cd88178b6417bbb06ee1f1d7a71539`; `code-review--39c681dc379d6747` / `39c681dc379d674721cdf2df272c69eea8f3cec4895be2cfba6f16589cc3275e`; `research--50148bf13dfe3bf5` / `50148bf13dfe3bf5097e713f05cf3de1dafeba0a7f35b69600be69b9b8dca8d4`.

The existing resolver score is not comparable to the fixed quality gate: its evaluator drops untrusted or missing expected labels from the denominator, so the required-missing case appears as a skip even while `antislop` is selected. This is the reproduced false-success condition.

### Same-runtime baseline replay (8 December 2026)

To compare latency without mixing runtime versions, the identical runner and four pinned fixtures were run on baseline commit `61990bb562cd4461bc512135b822dd33206ed823` and the candidate worktree with Node 22.23.1, Linux x64, the same machine, catalogue, and 100 resolver calls per case. Three independent baseline and four candidate process runs were recorded. The baseline runner maps only `task` and `expected`, matching the old evaluator; its fifth expected skill is skipped as missing.

| Measure | Baseline | Candidate |
|---|---:|---:|
| Labeled cases | 6 | 6 |
| Evaluated cases | 4 | 5 (required-unavailable is a miss) |
| Available positive top-1 | 4/4 | 4/4 |
| Available positive top-5 recall | 4/4 | 4/4 |
| Negative false positives | 0/1 | 0/1 |
| Required Impeccable outcome | `antislop` selected; missing label skipped | `required-unavailable`; `antislop` remains a similar recommendation |
| Cross-harness required status | No required status; all four select `antislop` | All four report `required-unavailable`; recommendation stays separate |
| Deterministic replay | 100 runs exercised | 100 runs per each of 6 cases; all ordered IDs, statuses, requirements and reasons stable |
| Per-run median range; median of run medians | 4.45–5.62; 4.46 ms | 4.51–5.38; 4.58 ms |
| Per-run p95 range; median of run p95s | 4.95–6.90; 5.05 ms | 5.10–6.72; 5.25 ms |
| Estimated selected context | 140 tokens | 140 tokens |

Per-case candidate outcomes: `positive-copy`, `positive-a11y`, `positive-review`, and `positive-research` each hit top-1; `negative-calculation` correctly selected none; `required-impeccable-missing` remained explicitly unavailable while listing only `antislop` as a recommendation. The current evaluator reports `top1=4`, `topK=4`, `evaluated=5`, `requiredUnavailable=1`, and `negativeFalsePositives=0`; do not interpret the aggregate `recallAtK=0.8` as performance on available positives alone.

### Full deterministic suite baseline and candidate

`npm test` on clean baseline commit `61990bb562cd4461bc512135b822dd33206ed823` passed 235/235 tests. The isolated candidate, including the preserved five-file changes, required-skill resolution, receipt verification, and new purge regressions, passed 247/247 tests. The earlier six-failure note was incorrect for the current baseline and is superseded by these reruns.

The synthetic timing sample is noisy and small; the ranges overlap, so this does not establish a speedup or a material regression. The candidate result is not a 10/10 score. The six-case scorecard is small and not held out; additional alias, quarantine, stale-hash, conflict, compatibility, and multi-page integrity coverage lives in dedicated lifecycle and receipt fixtures rather than this relevance corpus. Matched real coding tasks remain deferred until Kinora's quota is free; practical utility is unproven.

### Current integration candidate

At candidate `392c991e9b8aa38a5b1f3d7b920a399af7671602` plus its reviewed local changes, `npm test` passed 268/268 on the declared Node 24.15.0 runtime, `npm run test:package` verified the packed `harness-buddy@0.1.0` install without the Codex SDK, `npm audit` found no vulnerabilities, and the supplied handoff verifier passed 7/7. These gates validate implementation and packaging; they do not replace held-out relevance labels, live host observations, or the deferred paired coding-utility trials.
