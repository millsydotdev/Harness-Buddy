# Integration acceptance

## Phase 6D.2A.2 evidence

The packed verifier installs the tarball under a temporary prefix and invokes the installed CLI and MCP server as separate processes. Its synthetic retrieval workflow covers exact logical scope, root-only partial closure, an eight-package closure with a shared transitive dependency, same-name packages from two approved namespaces, permitted and denied resources, Unicode paging, JSON resource bytes, permission revocation, and receipt close. Same-name alternatives are checked through packed CLI discovery and exact scoped selection. Codex dynamic handlers and continuation invalidation after a registry revision change are not exercised in the packed process.

| Scenario | Evidence | Status |
| --- | --- | --- |
| Same-name logical packages and shared content relationships | Resolver/service fixtures and packed CLI acceptance | Same-name namespaces and exact selection are packed; shared immutable aliases remain unit covered |
| Semantic routing preserves exact identity and structured dependency roles | Resolver/routing fixtures in `src/skills.test.ts` | Unit covered |
| Exact scoped CLI reads and MCP read parity | Packed verifier `managedRetrievalWorkflow` | Covered for the fixture's one eligible root |
| Exact requirement closure and incomplete root-only receipt | Packed MCP subprocess and `src/skills.test.ts` | Covered; packed closure has eight packages and one shared transitive dependency |
| Large plan continuation and stale registry revision | Service continuation fixtures in `src/skills.test.ts` | Unit covered; not packed |
| Bounded status sections and current authorization checks | Receipt/service unit cases in `src/skills.test.ts` | Unit covered; no maximum-size packed status case |
| Permission-filtered resources and denied executable | Packed CLI/MCP fixture | Covered |
| Resource JSON cannot impersonate delivery metadata | Typed receipt unit and packed JSON resource fixture | Covered |
| Unicode resource continuation | Packed MCP subprocess | Covered |
| Revocation after requirement registration | Packed MCP subprocess | Covered for runtime instruction trust revocation |
| Codex dynamic-tool handler parity | Shared-service adapter and in-process fixtures | Not exercised as a packed handler subprocess |
| Node 24 packed installation | `npm run test:package` | Passed on Node 24.22.3; output recorded in the phase report |

## Remaining acceptance limits

The full fixture catalogue from the milestone brief has not been driven through all three transports. In particular, selected/pinned/archived alternatives, oversized packed plans, and Codex dynamic handler parity lack one common packed acceptance run. Session lifecycle bounds are unit-tested in-process; they do not promise identifier history across server restart. These gaps keep Phase 6D.2A.2 acceptance open.

The local command set is `npm ci`, `npm run build`, `npm test`, `npm run test:package`, `npm audit --audit-level=high`, `npm pack --dry-run --json`, and `git diff --check`, on supported Node 24 or 26. Hosted CI is reported separately and must not be treated as local certification. See [Phase 6D.2A.2](PHASE-6D.2A.2.md) for the current result.
