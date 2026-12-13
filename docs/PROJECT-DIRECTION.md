# Project direction

## Product boundary

Harness Buddy is an independent, local-first, harness-agnostic infrastructure application for managing Agent Skills. It manages packages, metadata, trust decisions, deterministic discovery, interfaces, and resources. The consuming AI harness supplies reasoning, planning, and task execution.

Ordinary package management and skill discovery must work without an LLM, AI API key, paid subscription, inference server, cloud service, embedded agent, or provider-specific model. Harness integrations are optional adapters around the independent core. Do not make embeddings, vector databases, AI classification, or generated metadata mandatory, and do not turn Harness Buddy into an agent framework.

Every supported harness is an optional peer of the CLI. Harness Buddy must initialize and manage its shared library when no harness is installed, and selecting or disabling one adapter must not change unrelated adapters or shared package-management behavior. Native paths, formats, capabilities, and configuration rules belong to the corresponding adapter; common package, trust, storage, and discovery behavior belongs to Harness Buddy. No harness, provider, or SDK may be used as a fallback default.

## Product responsibilities

| Harness Buddy owns | Consuming harness owns |
| --- | --- |
| Package identity, ingestion, validation, integrity, provenance, versions, trust state, and local storage | Understanding the user's task and deciding what work to perform |
| Deterministic catalogue search, candidate ranking, constraints, dependency/conflict data, and bounded retrieval | Interpreting candidates, comparing alternatives, and deciding whether to request a skill |
| Explicit policy checks for instructions and supporting-resource reads | Applying the loaded guidance to task execution and checking the resulting work |
| Stable CLI/library/MCP contracts, diagnostics, and adapter compatibility information | Model choice, inference, agent orchestration, tool execution, and user interaction |
| Human-controlled import, review, approval, revocation, backup, and recovery | Asking for approval where the harness's own actions require it |

Harness Buddy may offer deterministic default resolution and machine-readable explanations. It must expose enough evidence for the harness to override that selection. A retrieved instruction or resource is data; it is never an authorization grant.

## Product constraints

- Keep the core a maintainable local application and library. Add a service, framework, or major dependency only for an evidenced need.
- Use content hashes to bind package files and approvals. Keep runtime trust, resource access, executable-resource permission, and private-sync approval separate.
- Treat imported content as untrusted data. Never run imported scripts during scanning, review, resolution, or synchronization.
- Keep source paths, private provenance, credentials, and machine-specific configuration in the private local registry.
- Prefer explicit, deterministic and inspectable behavior over hidden model-dependent policy.
- Keep harness-specific protocols behind optional adapters and make unsupported capabilities visible.

## Current evidence

The project has a TypeScript CLI, local package library, versioned JSON registry, SQLite FTS5 index, deterministic resolver, stdio MCP server, and optional native harness integrations. That is the implementation baseline, not proof that every listed workflow is mature. See the [feature matrix](FEATURE-MATRIX.md), [full audit](FULL-PROJECT-AUDIT.md), and [current phase status](PHASE-6A.1.md); [Phase 6A](PHASE-6A.md) is historical.

Phase 6D.1 establishes the SDK-independent `harness-buddy` package entry point and optional lazy Codex SDK peer. See [Core and Adapters](CORE-AND-ADAPTERS.md) and the evidence-gated [platform support matrix](PLATFORM-SUPPORT.md).
