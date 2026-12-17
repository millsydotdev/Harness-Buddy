# Resolver evaluation

Run the included starter set or an owner-labeled query set against the current runtime-trusted library:

```sh
harness-buddy eval ./resolver-eval.json --top 5
```

Each JSON case has a task and one expected skill, an array of relevant skill names, or `null` when no skill should be selected:

```json
[
  { "task": "Review this TypeScript function for code defects and security issues", "expected": ["code-review", "security-review"] },
  { "task": "How many days are in a standard week?", "expected": null }
]
```

Evaluation cases are capped at 500, task text at 2,000 characters, and the file at 1 MB. The evaluator only reads the dataset and library. It never imports packages, changes trust, or sends task text to a model.

The repository's `resolver-eval.json` is a synthetic starter set, not a record of user prompts or a validated gold set. Review its expected labels and add privacy-reviewed examples from real tasks before using its scores to compare ranking changes.

`resolver-eval-user.json` is separate from the synthetic starter set. It contains one sanitized case derived from the user's approved request plus eight authored coverage cases for common workflows and abstention. Their expected-skill labels are provisional and need owner review; this small set is useful for inspecting failures, not as an aggregate quality score.

On 3 December 2026, the current user-labeled set returned top-1 on 5 of 7 positive cases, top-5 on 6 of 7, precision@5 0.2286, recall@5 0.7619, and no false positives on its two `null` cases. These provisional labels are not a release score; inspect the per-case misses and confirm the expected-skill labels before tuning ranking.

`top1` counts positive cases whose first result is relevant. `topK` counts positive cases with at least one relevant result within the requested limit. `precisionAtK` is the macro-average of relevant results divided by `k`; `recallAtK` is the macro-average of retrieved relevant skills divided by the available expected skills for each case. Both are ratios from 0 to 1 and are 0 when there are no evaluated positive cases. The per-case report includes these metrics and `missingExpected` names. Expected names that are not currently instruction-trusted are excluded from that case's metrics; `skippedMissing` counts positive cases with no available expected skills, while the aggregate `missingExpected` counts unavailable labels. `negativeFalsePositives` counts `null` cases that selected any skill. Review individual cases before comparing scores across resolver changes. This is a deterministic routing check, not a measure of whether a model followed the selected instructions.

## Observed skill use

The tool trace is a harness-neutral record of MCP calls and Codex dynamic-tool and prompt-hook calls. It stores no task text, queries, instructions, resource contents, or tool output. It records case/run IDs, harness and tool names, skill IDs, relative resource paths read, success, and the current Harness Buddy context-budget totals. Records stay in the private data home and are capped at 5,000 entries. Existing clients can keep using `skill_load` for plain-text instructions; new clients should use `skill_load_v1` for the versioned JSON contract.

Label a single run with a short opaque case ID, export traces, then evaluate them:

```sh
harness-buddy codex run --dynamic-tools --case-id review-codex-01 "Review the change for security issues"
harness-buddy activity tools 200 > tool-traces.json
harness-buddy eval-use skill-use-cases.json tool-traces.json
```

For a different MCP-connected harness, set `HARNESS_BUDDY_TRACE_CASE_ID` on its Harness Buddy MCP server process before starting the run. Use an isolated MCP process/connection and a unique case ID for each benchmark run. The same evaluator consumes both sources. For integrations that execute harnesses in code, `runSkillUseEvaluation(cases, run)` accepts a callback that receives `{ caseId, task }` and returns `{ answer, traces }`. Implement that callback for any harness; keep answers in memory and return only its summary. The generic runner runs cases sequentially and does not store answer text.

Each case has a unique `caseId`, the task to run, expected skill names, and optional supporting-resource reads:

```json
[
  {
    "caseId": "review-claude-01",
    "task": "Review the change for security issues",
    "expectedSkills": ["security-review"],
    "expectedResources": [{ "skill": "security-review", "path": "references/checklist.md" }],
    "answerChecks": { "mustContain": ["evidence"], "mustNotContain": ["guaranteed"] }
  },
  { "caseId": "plain-question-claude-01", "task": "Tell me a short joke", "expectedSkills": [] }
]
```

The evaluator checks whether expected skills were loaded, expected references were read, and extra skills were loaded; empty `expectedSkills` checks abstention. Literal `answerChecks` are optional and run only when an answer is supplied through the generic callback runner; offline `eval-use` reports them as not evaluated. `fullyPassed` counts cases passing both trace and answer checks. Only matched or failed criteria are returned; the answer itself is not returned or stored. Reusing a case ID across multiple runs is reported as ambiguous. These checks provide basic quality signals, not a model's complete correctness. Review task cases, labels, and criteria before treating results as a quality score.

`skill-use-eval.json` is a small starter corpus labeled against the current trusted library. Review its expected labels and adapt the cases before using it with another library or drawing conclusions from comparisons.

## Answer quality (manual review)

Pair a small, privacy-reviewed set of representative tasks with the tool-use evaluation. For each task, write two to five observable answer criteria before running it, then score the answer locally on correctness, coverage, grounding, and whether the selected instructions helped. Use a 0–2 scale per criterion (missed, partial, met) and compare the same tasks before and after a resolver change. Keep answers and reviewer notes in a private artifact; tool traces intentionally do not store them. This separates retrieval improvements from changes in model behavior and avoids treating successful skill loading as proof of a good answer.

The programmatic runner's phrase checks are string matches, not semantic correctness checks. Use human-reviewed outcome labels for correctness and usefulness.

Do not use the repository's synthetic starter set as a complete answer-quality benchmark. Replace or supplement it with real, privacy-reviewed tasks and criteria before drawing conclusions about user-facing quality.

`harness-buddy activity tools [limit]` exports up to 2,000 trace entries; add `--case-id <id>` to filter. The trace database retains the newest 5,000 tool calls. Tool-trace logging is local and best-effort; a write failure does not block the harness call.

After a user explicitly labels a case as pass or fail, an MCP host can call `skill_feedback` with the case ID, outcome, optional answer, and optional literal phrase checks. The answer and check wording are evaluated in memory and discarded; local feedback stores only IDs, harness, outcome, check status, failure counts, and timestamp. Inspect or remove records with `harness-buddy feedback list [limit]` and `harness-buddy feedback delete <id>`. Feedback remains local and is included in local maintenance backups; it is not part of portable sync.

## Update recommendations

```sh
harness-buddy updates ./skills
harness-buddy updates https://gitlab.com/group/project/-/tree/main/skills/example
harness-buddy updates npm:@scope/package@1.2.3 --apply
```

By default the command compares source packages by skill name and content hash without changing the library. `--apply` imports only changed versions; new names remain available through `install`. Existing versions are retained, and each imported content hash starts untrusted with no inherited permissions, so it needs its own review and approval.
