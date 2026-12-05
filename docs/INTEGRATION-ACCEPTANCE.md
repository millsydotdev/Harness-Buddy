# Integration acceptance suite

## Current reusable evidence

`src/skills.test.ts`, `src/cli-ux.test.ts`, `src/project.test.ts`, `src/dependencies.test.ts`, `src/compatibility.test.ts`, and `scripts/verify-packed-install.mjs` contain synthetic integration coverage. The suite uses model-free stdio requests and disposable data/config roots. The same full catalogue is not yet run through every harness adapter.

| Scenario | Existing evidence | Status |
| --- | --- | --- |
| No relevant skill | Resolver no-match and negative cases | Covered synthetically |
| One or multiple relevant skills | Resolver and routing fixtures | Covered synthetically |
| Dependency closure | Dependency solver, transitive and >5 package fixtures | Covered synthetically; receipt association to requested closure remains missing |
| Same-name/different-source and shared content | Package identity/dependency fixtures | Covered synthetically |
| Selected/pinned version | Package lifecycle tests | Covered synthetically |
| Untrusted/quarantined | Trust and MCP rejection fixtures | Covered synthetically |
| Permitted and denied supporting resources | MCP, Codex resource and native wiring fixtures | Covered; new regression ensures native output omits a denied resource |
| Denied executable resource | Classification and permission fixtures | Covered synthetically |
| Large paged instruction/resource | MCP page/Unicode tests | Covered synthetically |
| Permission revoked after planning | Integrity and lifecycle/permission tests | Covered across operations; not all route pairs are equivalence-tested |
| Receipt after server restart | Process-local semantics and receipt unit coverage | Stale read fails by design; broad reference-client restart sequence remains incomplete |
| Unsupported tool | Runtime/admin allowlist tests | Covered synthetically |
| Invalid project context | New malformed-guidance retrieval regression | Covered for `skill_session_start` and load; explicit client workspace context remains absent |
| Old configured build / unsupported Node | Compatibility report and setup fixtures | Partial; no live client process certification |
| Source/dependency conflict | Source and solver tests | Covered synthetically |
| Partial/interrupted delivery | Paging, range-gap and receipt tests | Covered synthetically; no durable receipt across restart |

## Required local acceptance command set

Run on supported Node 24 or 26: `npm ci`, `npm run build`, `npm test`, `npm run test:package`, `npm audit --audit-level=high`, `npm pack --dry-run --json`, and `git diff --check`. Separately validate a clean detached checkout and actual packed installation. Report the actual runtime used; Node 22 is unsupported by the package engine.

Hosted CI is a separate gate. The previous phase recorded a billing/spending-limit blocker; that is not a passing CI result. Do not alter billing or release gates.

No current evidence in this document is a model session, real private package test, live universal harness certification, or hosted matrix pass.
