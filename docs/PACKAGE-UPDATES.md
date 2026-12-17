# Package updates

Update discovery reuses the approved source scanner and immutable package identities. Run `sources refresh <source-id>` to refresh cached metadata, then `packages outdated --source <source-id> [--offset N --limit N]` for a bounded report or `packages outdated --all [--offset N --limit N]` for a bounded page of source outcomes. `sources search <query>` finds exact candidate content IDs. Reports include logical package IDs, installed/selected/pinned content, candidate hash/version/revision when known, verification level, and statuses such as up-to-date, new version available, changed unversioned content, installed but not selected, pinned, conflicting declared version, new package, invalid source content, missing upstream, incomplete discovery, source unavailable, or catalogue-only. Missing-upstream appears only after a complete scan and never removes installed content. Candidate-index truncation is independent of package-page truncation.

## Exact candidate plan

```sh
harness-buddy packages update <logical-id> --source <source-id> --candidate <content-id> --dry-run
harness-buddy packages update <logical-id> --source <source-id> --candidate <content-id> --apply --plan-id <plan-id>
harness-buddy packages update-plan <plan-id>
harness-buddy packages update-diff --plan-id <plan-id> [--offset N --limit N]
harness-buddy packages diff <old-content-id> <new-content-id>
```

The preview requires a complete source scan and writes a private durable plan (maximum 100 active, seven-day lifetime). It records source generation/config revision, exact candidate SHA-256, declared version, Git revision or npm integrity when available, logical package identity, registry revision, installed content IDs, and current selection/pin. Inspecting a plan works in a fresh process. Apply reacquires and verifies the exact candidate, then rechecks authorization and registry revision at publication under the source-state lock before using the journaled package writer. Each package provenance record committed by apply carries the exact plan ID. If the process stops after package commit but before plan-state recording, restart reconciliation marks only that plan applied; another operation that installed matching bytes cannot do so. A source revoke/relocation or registry change makes the plan stale. It does not select or pin the new version and does not transfer runtime trust, resource permissions, quarantine state, or backup approval. Existing selection, pin, and trust records remain bound to their prior content hashes.

`packages diff` compares installed content IDs using the bounded, path-redacted package diff. `packages update-diff --plan-id` reacquires the planned candidate and compares it before installation without publishing or trusting it. Both return bounded metadata/text only; candidate paths remain private.

The legacy `updates <source>` report remains available. `updates <source> --apply` now fails with guidance to create and explicitly apply an exact-candidate plan; it no longer bulk-imports unspecified candidates.

## Source-type coverage and limits

Local directory and archive discovery reports unversioned content hashes. Git update plans bind the discovered commit and fetch that exact commit during apply. npm acquisition supports an exact declared version and verifies SHA-512 archive integrity. Explicit `npm-track:<name>` registrations expose a bounded catalogue, stable/prerelease versions, and mutable dist-tags; default results omit prereleases, and catalogue metadata does not claim verified package content. Exact-version metadata must echo the requested package name/version before its archive URL and SHA-512 are accepted. Reports preserve multiple candidate versions and suppress missing-upstream claims when capped at 1,000. Archive bytes are hashed and extracted within existing limits; publisher authenticity is not established. See the test evidence and remaining limitations in [Phase 6C.2B.2](PHASE-6C.2B.2.md).

There is no dependency solver, lockfile, automatic background update service, or publisher-signature verification in this phase.
