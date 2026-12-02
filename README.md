# Skill-Manager

Local-first registry for Agent Skills packages. Canonical package files and source provenance live under `~/.local/share/skill-manager`; the Git repository contains the manager itself. Imported skills are not added to Git until reviewed and approved.

## Requirements

- Node.js 22.23.1 or newer (uses the built-in `node:sqlite` module with FTS5)
- Git
- GitHub CLI only for the private GitHub `sync` command
- Codex CLI for native Codex discovery and SDK execution

## Start

```sh
npm install
npm run build
npm link
skill-manager init
skill-manager scan --json
skill-manager import --all --json
```

The library defaults to `~/.local/share/skill-manager`. Set `SKILL_MANAGER_HOME` to move it. Additional scan roots can be supplied with `SKILL_MANAGER_SKILL_ROOTS` using the platform path separator.

## CLI

`skill-manager` supports repeatable `setup`, `init`, `scan`, `import --all`, `list`, `search`, `resolve`, `explain`, local hook `activity`, integrity-checked `get`, `validate`, static review, trust controls, Codex SDK execution, harness management, and portable GitHub sync. Add `--json` for machine-readable output.

`resolve "task" --json` returns at most five relevant runtime-trusted packages. Newly imported packages are runtime-untrusted and not sync-approved. Use `review report`, then explicitly approve a package or a reviewed hash-bound group with `review group <id> --trust` and, separately, `--sync`. `policy show <id>` displays the package's exact-hash permissions; `policy set <id> <instructionLoading|supportingResources|executableResources|privateGithubBackup> allow|deny` changes one permission. Instruction trust does not grant executable-resource or GitHub-backup approval. Use `prefer skill <id> --add` or `prefer pack <name> --add <trusted-id>...` to bias relevant results. Instruction trust does not execute imported scripts.

Codex commands include `codex run`, `codex resume`, `codex doctor`, and an opt-in experimental `codex run --dynamic-tools`. `harness connect codex` adds a reversible managed block to `~/.codex/AGENTS.md`; this is an instruction-based gateway and selection is not guaranteed. The hook packs skills within its full rendered-context budget and logs local records without prompt text; inspect them with `activity [limit]`. `explain "task"` shows selected skills and reasons. `harness consolidate codex --dry-run` reports every proposed native skill disable. `--apply` is a separate explicit action and `harness restore codex` uses its local restoration manifest.

`skill-manager mcp serve` exposes the same library over stdio MCP with bounded search, resolution, trusted instruction loading, and permission-checked resource reads. It supports the 2025 handshake versions and the 2026 stateless discovery version. The server is read-only: trust and permission changes remain local CLI actions.

`install` accepts a local skill or skill directory, a Git repository URL, or a GitHub repository/tree URL. Install does not execute package scripts. `sync` defaults to a dry run; `sync --push` and `sync --pull` use the configured private repository (`SKILL_MANAGER_GITHUB_REPOSITORY`, default `millsydotdev/Skill-Manager`). Portable manifests omit source paths. Package files are staged only after hash verification and privacy checks.

## Development

```sh
npm test
```

See [ARCHITECTURE.md](ARCHITECTURE.md), [docs/PHASE-2.md](docs/PHASE-2.md), [docs/PHASE-5.md](docs/PHASE-5.md), [docs/PHASE6-HARNESSES.md](docs/PHASE6-HARNESSES.md), [docs/RESOLVER.md](docs/RESOLVER.md), [docs/TRUST-REVIEW.md](docs/TRUST-REVIEW.md), [docs/CONSOLIDATION.md](docs/CONSOLIDATION.md), [docs/HARNESS-COMPATIBILITY.md](docs/HARNESS-COMPATIBILITY.md), and [docs/PROGRESS.md](docs/PROGRESS.md).
