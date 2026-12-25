# Integration acceptance

## Phase 6D.2A.2 evidence

The packed verifier first builds a tarball from an independently clean production-only npm-ci tree. The canonical shrinkwrap, all required bundled versions/resolutions/integrities, every bundled file digest, and retained notices must match. It installs the tarball under a temporary prefix and invokes the installed CLI, MCP server, and Codex dynamic handler as separate processes. Its synthetic retrieval workflow covers exact logical scope, root-only partial closure, an eight-package closure with a shared transitive dependency, same-name packages from two approved namespaces, permitted and denied resources, Unicode paging, JSON resource bytes, permission revocation, receipt close, a 37-package paged requirement plan, and stale continuation rejection after registry revision change. The installed stdio runtime/admin and loopback Streamable HTTP transport are checked separately, including bearer refusal, initialization, tool listing, release build identity, SSE readiness, DELETE and rejected replay. This does not verify an actual external harness connection. A synthetic Codex App Server process issues a real dynamic-tool request to the packaged handler and checks the same exact candidate shortlist.

| Scenario | Evidence | Status |
| --- | --- | --- |
| Same-name logical packages and shared content relationships | Resolver/service fixtures and packed CLI acceptance | Same-name namespaces and exact selection are packed; shared immutable aliases remain unit covered |
| Semantic routing preserves exact identity and structured dependency roles | Resolver/routing fixtures in `src/skills.test.ts` | Unit covered |
| Exact scoped CLI reads and MCP read parity | Packed verifier `managedRetrievalWorkflow` | Covered for the fixture's one eligible root |
| Exact requirement closure and incomplete root-only receipt | Packed MCP subprocess and `src/skills.test.ts` | Covered; packed closure has eight packages and one shared transitive dependency |
| Large plan continuation and stale registry revision | Packed MCP 37-package requirement workflow and `src/skills.test.ts` | Packed continuation completes; a second continuation is rejected after revision change |
| Bounded status sections and current authorization checks | Receipt/service unit cases in `src/skills.test.ts` | Unit covered; no maximum-size packed status case |
| Permission-filtered resources and denied executable | Packed CLI/MCP fixture | Covered |
| Resource JSON cannot impersonate delivery metadata | Typed receipt unit and packed JSON resource fixture | Covered |
| Unicode resource continuation | Packed MCP subprocess | Covered |
| Revocation after requirement registration | Packed MCP subprocess | Covered for runtime instruction trust revocation |
| Codex dynamic-tool handler parity | Packed synthetic App Server subprocess and shared-service adapter | Covered; the fake server makes no model call |
| Node 24 packed installation | `npm run test:package` | Passed on Node 24.22.3; output recorded in the phase report |

## Remaining acceptance limits

The full fixture catalogue from the milestone brief has not been driven through every state in all three transports. Selected/pinned/archived alternatives remain covered by lifecycle tests rather than the packed retrieval fixture. Session lifecycle bounds are unit-tested in-process; they do not promise identifier history across server restart. See the phase report for gate status and evidence.

The local command set is `npm ci`, `npm run build`, `npm test`, `npm run test:package`, `npm audit --audit-level=high`, `npm pack --dry-run --json`, and `git diff --check`, on supported Node 24 or 26. Hosted CI is reported separately and must not be treated as local certification. See [Phase 6D.2A.2](PHASE-6D.2A.2.md) for the current result.

## Phase 6N.2A acceptance additions

The packed verifier now creates 33 selected exact roots, saves a catalogue plan, applies that plan, checks managed native files, preserves a foreign skill, rejects the saved plan after a registry permission revision, and applies a fresh plan to remove a revoked reference. Its synthetic Codex App Server issues `skill_resolve` and receipt-free `skill_load_v1` calls. This proves the packed handler path, not native client activation or model use. Unit fixtures cover 500 catalogue roots at solver level, contiguous multi-page delivery, exact identity expectations, destination changes after preview, 105 historical publications and a permitted resource larger than 512 KiB.

Same-name package-version replacement remains rejected at planning time pending a slot-level recoverable transaction. The packed workflow does not claim replacement acceptance, native client metadata rediscovery after the packed write, full task-summary acceptance, or protected-operation enforcement.
