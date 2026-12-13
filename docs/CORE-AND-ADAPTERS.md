# Core and optional adapters

Harness Buddy core stores, validates, resolves, and serves Agent Skill packages. It does not infer, plan tasks, execute skills, or require credentials. Core operations work without any installed harness. Import `harness-buddy` for the core API or use the installed CLI/MCP server.

The shared runtime does not require a harness executable or provider SDK. `@openai/codex-sdk` is optional and is loaded only for explicit Codex task execution. Codex CLI App Server operations use the Codex executable; other adapters retain their own native configuration and capabilities. Missing Codex tooling affects only the explicitly selected Codex operations.

Codex CLI configuration and executable-only operations are separate from the SDK. Generic MCP `serve` works without a harness executable. The runtime MCP tool surface is read-only; administrative tools require `mcp serve --admin`. The server never launches a model. See [the harness integration contract](HARNESS-INTEGRATION-CONTRACT.md).

`PRODUCT_VERSION` is read from the package manifest and is used by the CLI, MCP server, and compatibility response. The core entry point is `dist/core.js`; it does not import the optional Codex adapter.

CLI/MCP installation identity also includes a package-embedded build ID. It combines a source revision and digest of compiled JavaScript, survives packed installation, and requires no Git call at runtime. The ordinary MCP status response does not expose the installation path.
