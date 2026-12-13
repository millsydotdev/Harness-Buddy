# Universal harness configuration portability

## Audit baseline

This review follows the 2026-12-13 repository state on `codex/hb-shortcut`. The existing system remains a local-first package manager and deterministic retrieval service. It must not become responsible for model selection, prompting, planning, or task execution. The `hb`/`harness-buddy` CLI remains primary; the TUI remains optional. No harness is required to use core package management.

The repository already has:

- Native adapter roots and a per-capability support matrix in `src/harness_adapters.ts` and `src/capabilities.ts`.
- Structured configuration parsing/merging, secret-reference checks, and redaction helpers in `src/native_config.ts` and `src/secrets.ts`.
- A project skill catalogue and exact, expiring publication plans in `src/native_catalogue.ts`.
- Versioned package bundles in `src/bundles.ts`, with component-level scope and destination checks.
- Explicit trust, activation, permission, and sync approval boundaries. Native publication remains an explicit action.
- `harness status`, which reports adapter/configuration status, but does not enumerate project rules, prompt files, agents, MCP files, models, or workflows across harnesses.

The portability gap is therefore a missing configuration inventory/model/conversion workflow, not missing skill package management. Existing adapters cover only a subset of clients, and their common path tables are not a complete description of vendor formats. Native files may encode conditional scope, glob matching, model/provider selection, tool permissions, shell commands, approval rules, secrets, and execution hooks. Converting those as if they were interchangeable text would change behavior and could increase authority.

## Initial implementation

`harness-buddy harness inventory [--project PATH] [--json]` reports known project-local configuration locations across shared Agent Skills, Codex, Claude, Gemini, OpenCode, Cursor, Windsurf, GitHub Copilot, Cline, Continue, Goose, Pi, Antigravity, and VS Code.

The inventory is deliberately observational:

- It reports known paths, their broad resource kind, and whether each is a file, directory, symlink, or other filesystem entry.
- For known resource directories it returns only bounded immediate child names.
- It never reads configuration or instruction contents, follows symlinks, connects to a service, changes files, or asserts that a file is trusted, enabled, loaded, or compatible with the installed client.
- MCP, model, hook, and other configuration locations are metadata-only because they may contain credentials, executable commands, or sensitive routing data.
- Limits are applied to the descriptor set and each listed directory. Missing paths are normal; access failures and wrong path types are reported separately.

This command is a first portable discovery layer. It is not a parser, a semantic compatibility claim, or an export/apply operation.

## Vendor differences that block naive conversion

| Product | Useful project-level formats | Portability constraint |
| --- | --- | --- |
| Windsurf | Workspace rules/workflows and `.windsurf/hooks.json` | Hook commands execute at lifecycle points; pre-hooks can block actions. Hook input can include prompts, file changes, commands, MCP arguments/results, or conversation-derived data. Treat hook import/export as executable policy and sensitive data. [Windsurf Cascade Hooks](https://docs.windsurf.com/de/windsurf/cascade/hooks) |
| GitHub Copilot | `.github/copilot-instructions.md`, path-scoped `.github/instructions/*.instructions.md`, prompt files, agents, and MCP configuration | Availability and semantics differ by Copilot surface (VS Code, Visual Studio, CLI, GitHub.com, JetBrains, etc.). Path-specific instruction frontmatter and cloud repository MCP settings are not equivalent to IDE workspace files. [Copilot customization comparison](https://docs.github.com/en/copilot/reference/customization-cheat-sheet), [Copilot MCP](https://docs.github.com/en/copilot/concepts/customizations/mcp) |
| Cline | `.cline/` project configuration, legacy `.clinerules/`, project `AGENTS.md`, project skills | Global provider settings and MCP settings live outside the project. The documented project layout explicitly warns to keep secrets out of committed `.cline/` files. [Cline configuration](https://github.com/cline/cline/blob/main/docs/getting-started/config.mdx) |
| Continue | `.continue/rules`, `.continue/models`, `.continue/mcpServers`, workspace/local YAML config | Models, rules, and tools are distinct blocks; local/workspace/shared configuration scopes and secret references matter. Copying a model or MCP block can carry provider credentials or change access. [Continue configuration guide](https://docs.continue.dev/guides/configuring-models-rules-tools), [configuration reference](https://docs.continue.dev/customize/deep-dives/configuration) |

These product names represent several clients and surfaces, not a single config target. Current vendor documentation must be rechecked before adding or changing format support. The paths above are discovery hints, not promises that every version/client loads them.

## Priority gaps

| Priority | Gap | Required outcome |
| --- | --- | --- |
| P0 | Discovery cannot describe all project-local native resources, and status conflates some file presence with connection state | Keep inventory, configured, loaded, trusted, and live-verified as distinct evidence states. Inventory must remain read-only and must not inspect secret values. |
| P0 | There is no canonical harness-neutral representation for rules, prompts, agents, workflows, MCP servers, model profiles, or permissions | Define a versioned neutral schema with explicit scope, activation/permission semantics, provenance, source format/version, lossiness, and unsupported fields. Preserve source bytes for unknown fields where safe. |
| P0 | Converting instructions can silently broaden or narrow their scope | Preserve glob/path applicability and always-on/manual/conditional behavior; otherwise mark conversion lossy and require review. |
| P0 | MCP portability risks leaking credentials or changing authority | Represent secret references only; never export resolved values. Preserve transport, tool permission, trust, and approval requirements. Do not auto-start servers. |
| P1 | Cross-harness comparison and reconciliation do not exist for native configuration | Compare stable identities, scopes, content hashes, and semantic fields; explain conflict and unsupported behavior before proposing changes. |
| P1 | Bundles currently target one harness and focus on managed package components | Extend bundle planning to multiple targets and native resource types only after neutral semantics and per-target preview/unsupported reporting exist. |
| P1 | Existing `sync` is package-oriented, not native-config synchronization | Add a separate opt-in configuration sync mode with explicit paths, exact preview, secret filtering, ownership tracking, backups, and stale-plan rejection. Never infer that package sync authorizes configuration sync. |
| P2 | Actual-client/version/platform compatibility evidence is uneven | Maintain versioned adapter contracts and synthetic plus real-client acceptance receipts per surface and OS; configuration presence alone is not a live verification. |

## Delivery phases

1. **Read-only inventory (implemented in this change).** Known project paths across the target clients, explicit limits, symlink safety, no content reads, metadata-only classification for sensitive configuration.
2. **Neutral resource schema and evidence model.** Model resource kinds, applicability, scope, activation, permissions, secret references, provenance, source/target versions, and conversion loss. Make unsupported states first-class.
3. **Read-only parsers and comparison.** Parse each documented format independently; redact secrets; compare source and target semantics; generate a loss report and an immutable preview. Parser failure must never result in a partial write.
4. **Explicit single-target conversion.** Convert only semantically supported resources. Require a reviewed exact plan, preserve unknown source data, write transactionally with backups/rollback, refuse foreign collisions, and never elevate tool/hook/model permissions.
5. **Multi-target bundle/deploy.** Plan all target adapters in one report, but keep per-target previews and independent unsupported/conflict status. Apply must bind source hashes, target state, versions, scope, selected components, and user approval.
6. **Opt-in project-config sync and reconciliation.** Keep separate from the existing skill/package `sync`; use explicit inclusion/exclusion, secret references only, ownership manifests, stale-state detection, and recoverable rollback.
7. **Compatibility and release acceptance.** Test Linux, macOS, Windows, and WSL path handling and at least the supported local-client surfaces. Report client/version, evidence source, tested operations, limitations, and unverified features.

## Security and architecture invariants

- No AI service, model, cloud account, harness SDK, or harness executable is required for core features.
- CLI is the stable primary interface; the TUI consumes the same APIs and remains optional.
- Discovery and preview are read-only. No parse, comparison, or conversion runs imported scripts or starts MCP servers.
- Trust, runtime activation, sync approval, and destination ownership remain separate states.
- Never export secret values, private conversation/memory, or machine-specific absolute paths by default.
- Do not silently enable hooks, tools, agents, model providers, permissions, or automatic approval during conversion.
- Writes are exact-plan, target-specific, conflict-checked, backed up, and recoverable. An unsupported or lossy conversion stays visible and unapplied.
- A project file's presence is not proof that the consuming harness loaded it or that its content is trusted.

## Validation still required

The new inventory has focused tests for metadata-only behavior, bounded directory listings, and symlink handling. It does not establish that every listed location is consumed by every client/version. The complete suite and platform CI remain the acceptance gates; the repo's pre-existing local TUI changes are tracked separately from this portability work.
