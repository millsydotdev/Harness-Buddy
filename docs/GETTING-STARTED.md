# Getting started

Harness Buddy stores packages locally and resolves skills deterministically. It does not need a model, cloud account, or harness for core workflows.

## Requirements

- Node.js 24.15.0 or Node.js 26.x; see the [supported matrix](PLATFORM-SUPPORT.md).
- Git is only needed for Git-backed sources and private repository sync.

## Install from a prepared package

From a checkout or a trusted package tarball:

```sh
npm ci
npm run build
npm pack
npm install --global ./harness-buddy-1.0.0.tgz
harness-buddy --version
harness-buddy doctor
```

For a development checkout, use `npm link` only when you want the global command to follow that working tree. A packed install is isolated from later checkout edits.

## First run

Preview core-only setup first. It makes no persistent changes:

```sh
harness-buddy setup --guided --core-only
```

Review the plan ID in the output, then repeat the same options with `--apply --plan-id <id>` to create the local data home. You can add selected local roots with repeatable `--library <path>`, a project with `--project <path>`, or explicitly select a supported harness with `--harness <name>`. Imports stay untrusted and setup does not grant package permissions.

The established `harness-buddy init` command remains available. It discovers configured skill roots and imports valid packages. It configures a harness only when one is uniquely detected or explicitly selected; no detection means no harness configuration. Use `init --dry-run` to inspect its effects before applying them.

## Everyday commands

```sh
harness-buddy status
harness-buddy search "database migration"
harness-buddy packages list
harness-buddy packages show <logical-id-or-unambiguous-name>
harness-buddy doctor
```

When stdout is a terminal, object results are presented in a readable summary. Redirected commands retain their previous output contract; object results remain JSON, while commands that historically print text keep doing so. Pass `--json` explicitly in scripts. See the [CLI user guide](CLI-USER-GUIDE.md) and [troubleshooting guide](TROUBLESHOOTING.md).

For an existing installation, use `harness-buddy doctor --installations --json` to check the selected CLI and duplicate PATH entries. `harness-buddy doctor --skill-manager-mcp --json` reports only the configured Codex Harness Buddy command and arguments; it does not prove that an MCP server is running. Stage updates in an isolated prefix before changing any existing installation or MCP configuration. See [Upgrade and Compatibility](UPGRADE-AND-COMPATIBILITY.md).
