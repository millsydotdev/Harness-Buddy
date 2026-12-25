# Platform support

The declared minimum is Node.js 24.15.0. The supported release lines are Node 24 LTS (24.15.0 or later) and Node 26 LTS. Node 22 and earlier, Node 25, and non-LTS development lines are unsupported. Node's built-in SQLite implementation is used directly; SQLite became a release candidate in Node 24.15 and remains a runtime dependency of core storage.

| OS | Architecture | Node 24 | Node 26 |
|---|---|---|---|
| Ubuntu 24.04 | x64 | Required CI job | Required CI job |
| macOS 15 | arm64 | Required CI job | Required CI job |
| macOS 15 Intel | x64 | Required CI job | Required CI job |
| Windows 2025 | x64 | Unsupported | Unsupported |

Ubuntu 24.04 x64 and macOS 15 arm64/x64 on Node 24 and 26 are supported only when all corresponding jobs in `.github/workflows/ci.yml` pass. The workflow runs install, TypeScript build, the complete regression suite, high-severity audit, companion governance, pack dry run, and isolated packed-install/CLI/core API/MCP checks. It additionally tests the exact 24.15.0 minimum on Ubuntu and verifies each packed smoke receipt against the run commit, resolved Node version and architecture. The stable `test-linux` check fails unless the whole matrix succeeds. These receipts are not signed package attestations, native harness endpoint proof, or permission to publish. Do not treat an unrun, skipped, or failed matrix entry as certified. Windows is unsupported: its current full regression run fails on archive path handling, POSIX process-kill and permission assumptions, and native harness command shims. Synthetic tests exercise Windows PATH delimiters and PATHEXT lookup, but that is not Windows platform certification. Other OS versions and architectures are not yet verified. Windows ARM64 and Linux ARM64 are outside the current support claim.

The package requires Git for Git-backed source acquisition and private repository synchronization. Harness-specific operations additionally require that harness executable or SDK. Neither is required for package storage, search, dependency resolution, or MCP serving. Native harness wiring is platform-dependent; test only the harness/platform combinations listed by the capability status.

Atomic replacement and crash guarantees are filesystem-dependent. Registry recovery is journaled and tested in the CI matrix; the project does not promise recovery from power loss, filesystem corruption, or failing storage hardware. See [transactions and recovery](TRANSACTIONS-AND-RECOVERY.md).

Compatibility references checked 5 December 2026: [Node.js release status](https://nodejs.org/en/about/previous-releases), [Node.js SQLite API and stability](https://nodejs.org/api/sqlite.html), and [GitHub-hosted runner labels and architectures](https://docs.github.com/en/actions/how-tos/write-workflows/choose-where-workflows-run/choose-the-runner-for-a-job). The CI uses `actions/checkout@v6` and `actions/setup-node@v7` as listed in the current [checkout](https://github.com/actions/checkout/releases) and [setup-node](https://github.com/actions/setup-node/releases) release histories.
