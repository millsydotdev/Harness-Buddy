# Activation benchmark

## Method

The replay used the same 20 ordinary prompts as Phase 2. A is the saved Phase 2 run with the original native catalog and user configuration. B and C were fresh, ephemeral read-only Codex sessions on `gpt-6-luna`. They used the same eight synthetic, hash-trusted fixture skills because the real library has no runtime approvals.

- **A — Original configuration:** 20 saved `codex exec` sessions with the original native catalog.
- **B — Reduced catalog plus gateway:** 20 ordinary `codex exec` sessions in a temporary `HOME` and `CODEX_HOME`, with eight synthetic native skills and the supported `UserPromptSubmit` hook. The hook's own test command was run with hook-trust bypass only in this disposable configuration; sandbox mode stayed read-only.
- **C — SDK-managed:** 20 `harness-buddy codex run` sessions using deterministic pre-turn resolution from the same eight trusted fixtures.

All three conditions completed 20/20 turns and returned non-empty responses. B and C stayed read-only. I inspected the responses for relevance but did not assign a formal task-quality score. Workspace-write mode is available with on-request approvals, but the replay did not exercise file edits.

## Results

| Measure | A: original | B: hook + reduced catalog | C: SDK pre-resolution |
|---|---:|---:|---:|
| Substantial prompts with a relevant skill | 2/15 | 15/15 | 15/15 |
| Trivial prompts with a skill selected | 0/5 | 0/5 | 0/5 |
| Relevant skill instruction sections selected | 6 native reads in 3 sessions | 16 | 16 |
| Average input tokens | 57,942 | 17,178 | 26,106 |
| Context/catalog overflow reported | 20/20 | 0/20 | 0/20 |
| Completed turns | 20/20 | 20/20 | 20/20 |
| Resolver latency | Model-directed | Hook resolution, local | 10.6 ms median; 12.19 ms p95 |

B used about 70% fewer input tokens than A; C used about 55% fewer. B and C used eight synthetic skills, not the user's unapproved personal packages. The fixture result therefore tests activation mechanics, not quality or coverage of the full personal library.

The ordinary-session condition emitted 18 MCP startup errors across the 20 turns, including failed authentication handshakes, and 20 temporary-path alias warnings. None stopped a turn. Those warnings show that the isolated user home did not remove every environment-level MCP startup attempt. The SDK condition emitted no corresponding startup errors. A also had its original configuration's integrations and native-catalog overflow.

## Selection by prompt

| # | Task | B/C selected fixture |
|---:|---|---|
| 1 | TypeScript function edge-case review | `code-review` |
| 2 | Accessible settings checklist | `accessibility-design` |
| 3 | Urban heat research brief | `research-planning` |
| 4 | Password-reset threat model | `security-review` |
| 5 | CLI README outline | `technical-writing` |
| 6 | Resolver boundary tests | `test-design` |
| 7 | SQLite FTS5 tradeoffs | `database-search` |
| 8 | Parser refactoring plan | `refactoring` |
| 9 | Mobile checkout accessibility audit | `accessibility-design` |
| 10 | Private GitHub sync security checks | `security-review` |
| 11 | Registry migration checklist | `technical-writing` |
| 12 | CLI path-argument tests | `test-design` |
| 13 | Authentication versus authorization | None |
| 14 | Days in a week | None |
| 15 | Family-friendly joke | None |
| 16 | String-array function review and tests | `code-review`, `test-design` |
| 17 | Password-reset security audit | `security-review` |
| 18 | Urban heat source comparison | `research-planning` |
| 19 | Japan's capital | None |
| 20 | Family-friendly joke | None |

There were 16 relevant skill sections across the 15 substantial prompts. Prompt 16 selects two because it asks for both code review and tests. No selected section was unrelated in this fixture run.

## Exact prompts

1. Review this TypeScript function for edge cases and suggest the smallest fix. Do not edit files: `function total(xs: number[]) { return xs.reduce((a, b) => a + b) }`.
2. Draft a concise design checklist for a settings panel that works with keyboard navigation and screen readers. Do not write code.
3. Plan a short research brief on urban heat islands: identify useful primary sources, evidence to compare, and citation details.
4. Create a small threat model for a password reset flow and list three defensive checks. Do not edit files.
5. Write a concise README outline for a command-line tool that imports and validates packages.
6. Design four boundary tests for a resolver that follows dependencies and enforces a context budget. Do not write code.
7. Explain the main tradeoffs of SQLite FTS5 for local search and when a developer might choose another approach.
8. Suggest a minimal refactoring plan for a parser that currently validates paths and writes records in the same function.
9. Outline an accessibility audit for a mobile checkout flow, focusing on keyboard, focus, and error handling.
10. List security checks for a private GitHub synchronization command that uploads reviewed files.
11. Create a short migration checklist for changing a JSON registry schema while retaining user data.
12. Give four tests for a command-line argument that accepts local file paths and Git URLs. Do not write code.
13. What is the difference between authentication and authorization? Answer in two sentences.
14. How many days are in a standard week? Answer with the number.
15. Tell me one brief, family-friendly joke.
16. Review this function for edge cases and suggest tests. Do not edit files: `function first(xs: string[]) { return xs[0].toUpperCase() }`.
17. Outline how to audit a password reset flow for security, including abuse cases and logging boundaries. Do not edit files.
18. Draft a short research plan comparing two primary sources on urban heat risk.
19. What is the capital of Japan? Answer in one word.
20. Tell me a brief family-friendly joke.

## Interpretation

The supported hook and deterministic SDK resolver reached the activation target in this synthetic replay and avoided trivial selections. The real gateway is still absent, every personal package remains runtime-untrusted, and the actual native catalog still has 1,249 enabled entries. The isolated reduced-catalog result is not evidence that the user's normal sessions will stop overflowing before the owner reviews the pilot and any consolidation plan.
