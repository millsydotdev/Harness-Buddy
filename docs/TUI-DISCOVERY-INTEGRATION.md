# TUI discovery integration contract

This document records the backend boundary needed to extend Discover without
placing resource acquisition, verification, or lifecycle rules in the Ink UI.

## Current boundary

`src/tui/discovery.ts` calls `searchApprovedSources` and `searchPackCatalogs`.
The first path returns Agent Skill candidates from explicitly approved sources;
the second reads local signed pack catalogues. `src/tui/app.ts` can install an
exact skill candidate as runtime-untrusted or preview/install a signed pack.
It cannot search arbitrary GitHub repositories, GitHub collections, or the MCP
Registry. It also cannot import a generic rule, command, plugin, agent, hook, or
MCP definition from a repository result.

The UI already reads non-skill entries in the private registry and can request
hash-bound capability trust, activation approval, and a wiring preview. These
operations do not establish that a server is connected or a process is running.
The TUI must continue to call the CLI-owned functions for those transitions.

## CLI-owned provider operations

The CLI layer should expose typed operations with these inputs and outputs:

1. **Search** — query, selected resource kinds, optional source/repository
   scope, page size, and opaque cursor. Return candidates, source identity,
   revision/commit, declared license (or explicitly unknown), format, detected
   resource kind, compatibility evidence, verification state, and next cursor.
   A failed or truncated source must be reported separately from zero matches.
2. **Inspect** — exact candidate identity plus observed source revision. Return
   bounded content preview, provenance, file manifest and hashes, declared and
   inferred permissions, dependencies/bundled resources, license evidence,
   compatibility evidence, and review findings. Do not return secret values.
3. **Import preview** — exact candidate identity and requested target library.
   Return the proposed package identity, destination class, hash bindings,
   duplicate matches, unsupported items, size/resource-limit result, and the
   approval required to apply. Preview must not write or grant trust.
4. **Import apply** — the immutable preview ID/hash and explicit confirmation.
   Store inert content with provenance. Return imported/unchanged/skipped
   records and their new library state. Imported code remains inactive.
5. **Install/wire preview and apply** — package identity/hash, target harness,
   scope, and explicit operation. Return exact paths/config changes,
   dependencies, conflicts, permissions, and rollback token. Apply only after
   confirmation and preserve unrelated configuration.
6. **Status check** — resource or harness identity and check kind. Return an
   observed result, evidence source, and timestamp. Unknown, unsupported,
   stale, failed, and verified must remain distinct. Never infer a connection
   from configuration presence.

The TUI should render these results and collect user choices. It should not
clone GitHub acquisition, archive extraction, license parsing, hashing,
deduplication, trust, compatibility, or configuration-writing logic.

## Universal identity and accounting

The provider must model a plugin/collection as a parent with child resources,
not count the same child again as an independent package when reporting bundled
totals. Preserve original format and provenance when a conversion is supported.
Represent unsupported target harnesses explicitly. Deduplicate by stable source
identity plus path/version and content hash; display-name equality is only a
review hint.

The result model must keep these independent fields: catalogue availability,
library import, harness installation, enablement/activation approval, runtime
trust, configuration, connection, verification, update state, review state,
error, and unknown. Include evidence and last-check time for observed statuses.
