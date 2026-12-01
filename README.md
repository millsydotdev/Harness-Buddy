# Skill-Manager

Local-first registry for Agent Skills packages. Canonical package files and source provenance live under `~/.local/share/skill-manager`; the Git repository contains the manager itself. Imported skills are not added to Git until reviewed and approved.

## Requirements

- Node.js 22.13 or newer (uses the built-in `node:sqlite` module with FTS5)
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

`skill-manager` supports `init`, `scan`, `import --all`, `list`, `search <query>`, `get <skill-id>`, `install <source>`, `validate`, `doctor`, `sync`, and `review <skill-id> --approve`. Add `--json` for machine-readable output.

`install` accepts a local skill or skill directory, a Git repository URL, or a GitHub repository/tree URL. Install does not execute package scripts. Imports with invalid manifests or credential-like content are excluded. Imported packages require `review --approve` before `sync`; sync verifies the configured GitHub repository is private, verifies package hashes, and pushes only approved package files.

## Development

```sh
npm test
```

See [ARCHITECTURE.md](ARCHITECTURE.md), [docs/CODEX-INTEGRATION.md](docs/CODEX-INTEGRATION.md), [docs/INVENTORY.md](docs/INVENTORY.md), and [docs/PROGRESS.md](docs/PROGRESS.md).
