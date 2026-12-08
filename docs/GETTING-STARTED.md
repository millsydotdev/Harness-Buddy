# Getting started

Skill-Manager stores packages locally and resolves skills deterministically. It does not need a model, cloud account, or harness for core workflows.

## Requirements

- Node.js 24.15.0 or Node.js 26.x; see the [supported matrix](PLATFORM-SUPPORT.md).
- Git is only needed for Git-backed sources and private repository sync.

## Install from a prepared package

From a checkout or a trusted package tarball:

```sh
npm ci
npm run build
npm pack
npm install --global ./skill-manager-0.1.0.tgz
skill-manager --version
skill-manager doctor
```

For a development checkout, use `npm link` only when you want the global command to follow that working tree. A packed install is isolated from later checkout edits.

## First run

Preview core-only setup first. It makes no persistent changes:

```sh
skill-manager setup --guided --core-only
```

Review the plan ID in the output, then repeat the same options with `--apply --plan-id <id>` to create the local data home. You can add selected local roots with repeatable `--library <path>`, a project with `--project <path>`, or Codex with `--harness codex`. Imports stay untrusted and setup does not grant package permissions.

The established `skill-manager init` command remains available. It has broader effects: it discovers configured skill roots, imports valid packages, and may configure detected harnesses. Use `init --dry-run` to inspect that legacy behavior before applying it.

## Everyday commands

```sh
skill-manager status
skill-manager search "database migration"
skill-manager packages list
skill-manager packages show <logical-id-or-unambiguous-name>
skill-manager doctor
```

When stdout is a terminal, object results are presented in a readable summary. Redirected commands retain their previous output contract; object results remain JSON, while commands that historically print text keep doing so. Pass `--json` explicitly in scripts. See the [CLI user guide](CLI-USER-GUIDE.md) and [troubleshooting guide](TROUBLESHOOTING.md).

For an existing installation, use `skill-manager doctor --installations --json` to check the selected CLI and duplicate PATH entries. `skill-manager doctor --skill-manager-mcp --json` reports only the configured Codex Skill-Manager command and arguments; it does not prove that an MCP server is running. Stage updates in an isolated prefix before changing any existing installation or MCP configuration. See [Upgrade and Compatibility](UPGRADE-AND-COMPATIBILITY.md).
