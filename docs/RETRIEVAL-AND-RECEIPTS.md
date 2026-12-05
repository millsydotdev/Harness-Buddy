# Retrieval and receipts

`src/tool_catalog.ts` provides MCP schemas and profiles and `src/guidance.ts` generates capability-subset workflow instructions. The CLI, MCP runtime, MCP admin mode and Codex dynamic adapter retain transport-specific entry points. Retrieval authorization is centralized in `src/skills.ts`; exact dependency planning remains in `src/dependency_service.ts` and `src/dependencies.ts`.

Instruction and resource reads can be paged. `SkillSessions` records exact read identity, hash, delivered character ranges, and current authorization status. Its status result distinguishes no reads, partial transfer, completed recorded reads, revoked/identity-changed reads, closed receipts and expired receipts. It proves transfer coverage only; it does not prove comprehension, execution or task success. Session IDs are tombstoned in-process after close/expiry to prevent ambiguous reuse.

## Known contract gaps

Receipts do not yet accept validated selected roots or record their exact dependency closure. A session with complete reads therefore means all reads recorded in that receipt arrived; it does not mean all dependencies required by the task were selected or delivered. Semantic candidates do not preserve all logical package identities, and resolver output still contains content-based deduplication. Search, dependency plans and every administrative response do not yet share one continuation implementation or stable structured error envelope. Current bounded request parsing and instruction/resource paging do not close those gaps.

Relevant tests include `skill receipt sessions reject untracked reads and report gaps until every page arrives`, `MCP receipts verify complete paged skill and resource delivery and project registration`, dynamic Codex page checks, and dependency conflict/cycle/version cases in `src/skills.test.ts`. See the open finding ledger in [Phase 6D.2A.1](PHASE-6D.2A.1.md).
