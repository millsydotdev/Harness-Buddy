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

- [ ] Keep one central package store, index, memory, context engine, and trust policy
- [ ] Define shared adapter contracts for discovery, bounded context, resource permissions, and telemetry
- [ ] Keep harness-owned and project-local capabilities intact; avoid duplicating package contents

### Phase 4 — Scale and acquisition

- [ ] Incrementally index local packages and remote metadata records
- [ ] Store package versions by content hash; fetch full contents only on install or activation
- [ ] Bound database search, ranking, dependency expansion, caches, and context output
- [ ] Benchmark synthetic catalogues at 10,000, 100,000, and 1,000,000 entries
- [ ] Discover and install from GitHub, GitLab, registries, websites, archives, and local sources
- [ ] Detect missing capabilities and propose acquisition from approved sources
- [ ] Create and evaluate a custom skill when approved sources have no suitable capability

### Phase 5 — Memory and continuous improvement

- [ ] Add persistent, scoped memory and reusable knowledge with explicit privacy boundaries
- [ ] Compose skills into packs, dependency graphs, and reusable workflows
- [ ] Evaluate capabilities against task suites; capture user feedback and successful outcomes
- [ ] Recommend version updates and improvements without changing trust or permissions
- [ ] Automate maintenance, backup, and restoration with auditable reversible operations

### Phase 6 — Universal harness integration

- [x] Build a read-only stdio MCP surface for bounded search, resolution, trusted instruction loading, and permission-checked resources
- [ ] Implement Claude Code native skills and hooks, with MCP for shared library operations
- [ ] Implement Gemini CLI skills and hooks; package an Antigravity-native plugin where required
- [ ] Verify Melvu's native skills and MCP support against its installed app
- [ ] Add OpenAI Agents SDK integration through its supported local skills and MCP interfaces
- [ ] Check detected compatible harnesses (OpenCode, Pi, Goose, and Aider) and use native skills or MCP/CLI as supported
- [ ] Run real-session delivery and permission checks for each adapter before marking it verified
- [ ] Keep one content-addressed package library, scoped memory, context engine, and trust policy across adapters

See [Phase 6 harness findings and adapter sequence](docs/PHASE6-HARNESSES.md).

### Final deployment — Safe self-hosting

- [ ] Install a completed, tested stable runtime globally, separate from the development checkout
- [ ] Configure supported Codex-native discovery and hooks, then restart Codex
- [ ] Use Skill-Manager's own trusted capabilities to identify gaps, acquire or create skills, and improve the project
- [ ] Keep stable runtime and development builds isolated; never self-grant permissions or replace stable with untested changes

## Constraints

- No desktop GUI or web dashboard.
- The full catalogue is never injected into agent context. Discovery metadata, retrieved instructions, and supporting resources have separate bounded paths.
- Imported scripts are never executed by scanning, review, resolution, or synchronization.
- Runtime trust, resource permissions, and backup approval remain separate and hash-bound.
