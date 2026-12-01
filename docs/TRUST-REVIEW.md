# Trust review

Imported packages begin with four independent facts: imported, integrity-checkable, runtime-untrusted, and not approved for private sync. The registry stores runtime trust and sync approval separately, each tied to the current package hash. A changed package no longer matches its previous approval.

## Static checks

`skill-manager review report` examines instructions and supporting files as text. Checks flag credential patterns, destructive shell commands, network access, prompt-injection phrases, shell/script execution, unknown licensing, and project-specific provenance. It never runs imported scripts.

The report groups by source harness and risk, and gives each group a short ID derived from package IDs and content hashes. It recommends review work; it does not approve packages. Use `skill-manager review group <group-id> --trust` for runtime trust or `--sync` for GitHub approval. These approvals are separate. A stale group ID must be regenerated after package contents change.

Individual controls are `review <skill-id> --trust`, `--approve`, and `--quarantine`. `get` also verifies package integrity before returning content. Runtime loading requires trust; sync requires a matching sync approval hash and private repository verification.

## Limits

Static patterns can produce false positives and miss indirect or obfuscated behavior. License findings indicate unknown licensing, not a legal conclusion. Review group approval is a human action and must be based on inspecting the listed packages and findings.

## Current library report

The current registry contains 1,610 packages in 21 source/risk groups. Deduplicated by package and assigned its highest detected risk: 0 critical, 47 high, 1,533 medium, and 30 low. These are static pattern classifications, not manual reviews or proof of safety. No packages are runtime-trusted, quarantined, or approved for sync. Existing packages and provenance remain in the local registry.
