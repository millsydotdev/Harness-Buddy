# Harness handoff verifier

Optional, deterministic adapter-side helper for the workflow review's source-to-evidence contract. It does not orchestrate an agent, execute commands from the contract, change configuration, upload reports, or verify that an evidence reference itself is genuine. Reviewers supply independent facts; the gate prevents a local test, wrong revision, unresolved blocker, or missing evidence from being presented as a completed candidate.

Run `node check-handoff.mjs example.json`. Exit 0: every required proof has a passing record on the candidate SHA. Exit 1: work remains (e.g., missing, blocked, or stale proof). Exit 2: invalid or ambiguous contract. Run unit tests with `node --test check-handoff.test.mjs`. A report intentionally omits commands, paths and free text from its output. Keep actual evidence local and redacted.

Harness Buddy guidance applied: `handoff--a71d7a72b05d4f27`.
