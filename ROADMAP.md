# Roadmap

## Product vision

Skill-Manager is a personal, local-first, autonomous AI capability system. One trusted library serves compatible harnesses through native adapters, with shared scoped memory, context engineering, trust policy, evaluation, feedback, and maintenance. A catalogue may contain millions of records without its size determining the context sent to an agent.

The system will discover, acquire, validate, version, compose, evaluate, back up, and restore capabilities. When a task exposes a capability gap, it can search approved sources and, if no suitable skill exists, help create and evaluate a custom skill. Human approval remains required for trust and external actions. Development and self-hosting happen through Codex. There will be no desktop GUI or web dashboard.

## Phases

### Phase 1 — Local library

- [x] Package discovery, safe import, content hashes, provenance, and resource preservation
- [x] Agent Skills validation, SQLite FTS5 search, and JSON CLI output
- [x] Local, Git, and GitHub-tree installation
- [x] Codex adapter, private-only approved sync, and migration report

### Phase 2 — Trust and Codex runtime

- [x] Versioned registry, package integrity, separate runtime and sync trust
- [x] Bounded resolver, dependency closure, cycle protection, and token budgets
- [x] SDK start/resume and optional App Server dynamic tools
- [x] Reversible Codex gateway and native-skill consolidation/restore
- [x] Static review and hash-bound approval plans
- [x] Portable private-library manifest and dry-run/push/pull/restore
- [x] Revalidate and activate the unchanged eligible runtime plan as one reversible transaction
- [x] Confirm exact-hash runtime totals and ordinary-session instruction delivery with hook telemetry
- [x] Review the fresh exact-hash consolidation proposal and rollback transaction before applying 984 matching disables
- [x] Confirm 242 enabled native skills and preserve the restoration manifest

### Phase 3 — Harness foundation

- [x] Keep one central package store, index, memory, context engine, and trust policy
- [x] Define shared adapter contracts for discovery, bounded context, resource permissions, and telemetry
- [x] Keep harness-owned and project-local capabilities intact; avoid duplicating package contents

### Phase 4 — Scale and acquisition

- [x] Incrementally index imported local packages
- [x] Cache and incrementally refresh approved-source metadata records
- [x] Store package versions by content hash; fetch full contents only on install or activation
- [x] Bound database search, ranking, dependency expansion, caches, and context output
- [x] Benchmark synthetic catalogues at 10,000, 100,000, and 1,000,000 entries
- [x] Discover and install from GitHub, GitLab, npm registry, HTTPS archives, and local sources
- [x] Detect missing capabilities and propose acquisition from user-approved sources
- [x] Let the harness create, statically review, and resolver-test an untrusted custom skill when approved sources have no suitable capability

### Phase 5 — Memory and continuous improvement

- [x] Add persistent, scoped memory and reusable knowledge with explicit privacy boundaries
- [x] Compose skills into packs, dependency graphs, and reusable workflows
- [x] Evaluate capabilities against task suites; capture owner-labeled outcomes and answer-check results
- [x] Recommend and stage source version updates without changing trust or permissions
- [x] Provide local maintenance checks, hash-verified backup snapshots, and restore with a rollback point

### Phase 6 — Universal harness integration

- [x] Build a stdio MCP surface for bounded trusted search, resolution, instruction loading and resources, harness-authored skill creation and review, and approved-source discovery/import
- [x] Implement Claude Code native skills and prompt hooks, with MCP for shared library operations
- [x] Implement Gemini CLI native skills and prompt hooks
- [x] Use Antigravity native skills and stdio MCP for Skill-Manager; a plugin is optional packaging, not required for these routes
- [ ] Verify Melvu's native skills and MCP support in a live installed-app session
- [x] Provide an OpenAI Agents SDK host example using local stdio MCP, a tool allowlist, and untrusted draft authoring
- [x] Verify local MCP handshakes/tool discovery in Claude Code, OpenCode, Pi, and the OpenAI Agents SDK example without model calls
- [x] Check detected compatible harnesses (OpenCode, Pi, Goose, and Aider) and use native skills or MCP/CLI as supported
- [x] Verify Goose MCP delivery and undeclared-resource denial in a live local-model session
- [x] Verify OpenCode MCP skill loading plus allowed and denied resource reads in a live local-model session
- [x] Verify Pi MCP skill loading plus allowed and denied resource reads in a live local-model session
- [ ] Run real-session delivery and permission checks for each remaining adapter with an available authenticated session
- [x] Keep one content-addressed package library, scoped memory, context engine, and trust policy across adapters

See [Phase 6 harness findings and adapter sequence](docs/PHASE6-HARNESSES.md).

### Final deployment — Safe self-hosting

- [x] Install the tested 0.1.0 runtime globally as a package separate from the development checkout
- [x] Run idempotent user setup; native links, Codex gateway/MCP, Claude/Gemini hooks, and seven supported MCP entries were already configured
- [ ] Restart already-running host applications and verify each route refreshes in a live session
- [x] Use Skill-Manager's own trusted resolver and personal guide to operate the library without self-granting permissions
- [x] Keep stable runtime and development builds isolated; never self-grant permissions or replace stable with untested changes

## Constraints

- No desktop GUI or web dashboard.
- The full catalogue is never injected into agent context. Discovery metadata, retrieved instructions, and supporting resources have separate bounded paths.
- Imported scripts are never executed by scanning, review, resolution, or synchronization.
- Runtime trust, resource permissions, and backup approval remain separate and hash-bound.
