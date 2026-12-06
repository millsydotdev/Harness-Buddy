# Phase 6UX.1.1 — usability acceptance and installed-runtime diagnosis

## Status

**Implementation work complete.** This milestone closes the Phase 6UX.1 project-setup, package-lifecycle, diagnostic, and packed-install gaps. PR #3's follow-up review findings and separate operational acceptance gates are tracked in [Phase 6UX.2](PHASE-6UX.2.md). It does not change the owner's existing CLI, registry, Node installation, or Codex configuration.

## Owner installation diagnosis

The authorized read-only inspection reproduced the reported `Unsupported skill registry version` error:

- The shell selected one npm-global `skill-manager` installation. Its package version is `0.1.0`, it has no embedded build identity, and it predates the `compatibility` and `doctor` commands.
- That executable is the one configured for the Skill-Manager Codex MCP server, with `mcp serve` arguments.
- It ran under Node `22.23.1`. That runtime meets the old package's declared minimum, but is outside the current supported Node `24.15.0` and `26.x` lines.
- A bounded, read-only metadata check found a regular registry file, valid JSON, schema `4`, and no transaction journal. It did not inspect package instructions/resources or validate package hashes.
- The current build supports schemas `1` through `4`; under Node `24.15.0`, its compatibility report classified this data home as valid, compatible, with no migration or recovery required.

**Cause:** the selected old CLI cannot read the schema-4 registry. Node 22 is an additional compatibility problem for the current release line, but it does not explain the old CLI's schema error because that installed version accepts Node 22. The configured MCP command points at the same old executable. The connected tool environment did not expose a live MCP `product_status` response, so the identity of any already-running server remains unverified. Configuration presence alone is not live connectivity evidence.

No actual installation change or registry mutation was made. The original error is diagnosed, not repaired.

## Implementation and evidence

- Build identity represents the source revision plus a digest of package-declared shipped JavaScript modules, runtime manifest fields, and production dependency lock metadata. Compiled tests and development-only dependencies do not affect the digest. The same embedded identity is read by CLI and MCP; runtime code does not invoke Git. Read the candidate's exact ID from its packed `--version --json` output when comparing installations.
- Bounded compatibility reads use `O_NOFOLLOW` when available, validate the opened descriptor with `fstat`, compare it with the path before/after reading, reject non-regular and oversized files, and loop until all expected bytes are read. Journal presence remains a recovery warning; only the bounded journal envelope and operation shapes are checked. This is not full transaction or package integrity verification.
- `doctor --skill-manager-mcp` reads only the exact Codex Skill-Manager MCP stanza. It returns the configured command and arguments with secret-like argument values redacted; it does not launch Codex or claim a live connection.
- Guided project setup was tested for preview without writes, selected project identity, preservation of unrelated `AGENTS.md` content, one managed block, repeat-run convergence, and stale external edit rejection.
- A deterministic fake Codex command failure after data-home and gateway setup verified exact completed/incomplete reporting, zero trust changes, and safe retry from a fresh plan.
- Common read-only package inspection accepts an unambiguous display name. Ambiguous names return exact identities; lifecycle mutation still requires exact IDs and preview plan IDs.
- Packed update acceptance now covers source discovery, exact plan inspection and diff, acquisition without selection/trust changes, explicit review and instruction-only trust, exact version selection, runtime resolution, and rollback. The earlier immutable content and both packages' trust state remain intact.
- The pack test checks production dependencies for the optional Codex SDK and records stage durations for the synthetic Linux x64 / Node 24.15.0 workflow. These maintainer fixture measurements are not novice onboarding or production-performance claims.

Latest detached-checkout packed run at `b52e0c9`: Linux x64 on Node `24.15.0`, total `6,487 ms`; installation `447 ms`; first core operation `111 ms`; initial library setup `208 ms`; package discovery/inspection `746 ms`; dependency resolution `101 ms`; content review/approval `170 ms`; update acquisition `864 ms`; selection and rollback `762 ms`; selected Codex configuration `173 ms`; project configuration `164 ms`; diagnostics `84 ms`. These are maintainer-run synthetic fixture timings, not novice onboarding or production-performance claims.

The clean detached checkout at `b52e0c9` passed `npm ci`, `npm test` (`249/249`), and `npm run test:package`; the tarball contained no mandatory Codex SDK. `npm audit --audit-level=high` found zero vulnerabilities, and `npm pack --dry-run --json` passed with the new phase report included. At `1adf44e`, both push and PR hosted CI workflows completed all six supported jobs; Phase 6UX.2 review-closure changes require validation at their own final SHA.

## Safe upgrade plan

1. Preserve the existing global CLI, data home, and Codex configuration. Create and verify a local maintenance backup with `skill-manager maintenance backup --json`, `skill-manager maintenance backups --json`, and `skill-manager maintenance verify <backup-id> --json`; do not restore it in place.
2. Build and pack the reviewed candidate. Install the tarball into an isolated npm prefix and run it with Node `24.15.0` or Node `26.x` against a new synthetic `SKILL_MANAGER_HOME`.
3. Verify candidate `--version --json`, build ID, `compatibility --json`, guided core setup, package inspection, and runtime/admin MCP `product_status`. Confirm the production dependency tree has no Codex SDK.
4. Compare the candidate's schema range with the existing registry report. For the diagnosed schema 4, the candidate supports the schema and reports no migration or recovery requirement.
5. Only after separate owner authorization, update the Codex Skill-Manager MCP command to the reviewed candidate executable with `mcp serve`; leave its data-home selection unchanged. Restart Codex and verify the live MCP `product_status` version/build ID and schema report.
6. Keep the old executable until this verification succeeds. If a problem occurs, stop writers and retain all files. Do not run the old binary against a schema it does not support. Roll back the command only while the current data remains compatible with that binary; otherwise restore only into a separate data home and recover deliberately.

The actual upgrade and MCP restart require a separate explicit authorization. The staging and synthetic workflow is covered by `npm run test:package`.

## Acceptance status

| Gate | Result |
|---|---|
| Actual installed CLI cause | Diagnosed: old CLI against schema 4 |
| Real installation remediation | Not performed; separate authorization required |
| Build identity and bounded diagnostic probes | Implemented and tested |
| Guided project setup, stale plan, idempotence | Passed synthetic tests |
| Partial setup failure and retry | Passed deterministic synthetic test |
| Packed update/review/select/rollback | Passed isolated tarball workflow |
| Supported hosted OS/Node combinations at `1adf44e` | Both push and PR workflows passed all six supported jobs; see Phase 6UX.2 for later commit validation |
| Detached clean-checkout validation | Passed at `b52e0c9`: clean install, 249 tests, packed acceptance |
| PR | Existing PR #3 will be updated; no merge or release |

Shell completion, Windows certification, live server observation, novice user research, and real-install remediation remain outside this acceptance evidence.
