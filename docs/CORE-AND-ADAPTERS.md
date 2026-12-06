# Core and optional adapters

Skill-Manager core stores, validates, resolves, and serves Agent Skill packages. It does not infer, plan tasks, execute skills, or require credentials. Import `skill-manager` for the core API or use the installed CLI/MCP server.

The core runtime dependencies are `semver` and `yaml`. `@openai/codex-sdk` is a development dependency only; it is absent from the published runtime dependency graph and no peer is declared, because npm automatically installed optional peers in the isolated package check. To use explicit Codex task execution, install the SDK separately alongside Skill-Manager: `npm install --global @openai/codex-sdk@^0.172.0` for a global install, or add the same package to the local prefix/project where Skill-Manager is installed. Only `codex run` and `codex resume` need the SDK. Codex CLI App Server operations such as `codex doctor`, dynamic tools, native skill listing, and consolidation use the installed Codex executable and protocol without requiring the SDK. Missing SDK errors are isolated to explicit task execution.

Codex CLI configuration and executable-only operations are separate from the SDK. Generic MCP `serve` works without a harness executable. The runtime MCP tool surface is read-only; administrative tools require `mcp serve --admin`. The server never launches a model. See [the harness integration contract](HARNESS-INTEGRATION-CONTRACT.md).

`PRODUCT_VERSION` is read from the package manifest and is used by the CLI, MCP server, and compatibility response. The core entry point is `dist/core.js`; it does not import the optional Codex adapter.

CLI/MCP installation identity also includes a package-embedded build ID. It combines a source revision and digest of compiled JavaScript, survives packed installation, and requires no Git call at runtime. The ordinary MCP status response does not expose the installation path.
