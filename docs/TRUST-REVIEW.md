# Trust review

The registry separates package integrity, local runtime trust, quarantine and GitHub sync approval. Trust and sync approval are bound to the package hash. A content change invalidates the corresponding approval.

## Static review

`harness-buddy review report` analyzes package text without running imported scripts. It reports credential-like material, prompt-injection phrases, sensitive local paths, destructive commands, dependency manifests, license signals, project-specific origin, executable resources, provenance class and local-runtime eligibility. Ordinary documentation URLs and code examples do not by themselves raise security findings.

Review groups count each package once. They recommend work but do not grant trust. Group runtime trust is limited to eligible, non-high-risk packages; group sync approval requires a permissive license and known provenance. Unknown or restrictive licenses stay out of batch sync approval. Individual approvals remain explicit and hash-bound.

## Current local inventory

The Phase 3 static pass analyzed 1,610 unique packages in 33 groups:

| Measure | Count |
|---|---:|
| Critical risk | 0 |
| High risk | 22 |
| Medium risk | 11 |
| Low risk | 1,577 |
| Documentation-only, with no executable resources | 1,450 |
| Packages with executable resources | 122 |
| Locally runtime-eligible candidates | 1,588 |
| Permissive license signal | 39 |
| Restrictive license signal | 11 |
| Unknown license | 1,559 |
| Other license text | 1 |

Twenty-five of the 1,610 packages are runtime-trusted by exact hash for the local pilot; 1,585 remain untrusted. None is quarantined or approved for sync. Static eligibility is a review aid, not proof of safety or authorship. The 22 high-risk packages remain unavailable to runtime resolution unless individually reviewed and explicitly approved. No source path or provenance detail is included in generated repository documentation.

The 25-package pilot covers development, design, research, testing and documentation. Each candidate is low-risk under these checks, documentation-only and has no executable resources. Most have an unknown-license finding; one has a different, unclassified license text. Their installed-source provenance does not establish author identity. The private owner report contains hashes, findings, source provenance, exact paths and the applied native consolidation plan. Runtime trust is granted for these exact hashes; sync approval is not.

## Limits

Static patterns can miss indirect or obfuscated behavior and do not establish license rights. Unknown license is not a legal conclusion. Inspect the package contents before granting runtime trust. Do not use the static report as a reason to bulk-trust the full library.
