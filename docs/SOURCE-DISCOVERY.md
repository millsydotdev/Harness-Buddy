# Approved source discovery

The `sources` command stores a personal allowlist in `approved-sources.json` under the private data home. Approving a source records it locally; it does not fetch or import packages.

```sh
skill-manager sources approve ./my-skills
skill-manager sources approve https://github.com/example/skills/tree/main/skills
skill-manager sources approve npm:@scope/skill-pack@1.2.3
skill-manager sources list
skill-manager sources revoke source--<id>
```

The harness can call MCP `source_search` to scan only those approved locations. Search uses package names and descriptions, returns candidate hashes, and never returns local source paths. `source_install` takes a source ID and exact candidate ID, rescans the source, and imports only that candidate if its content hash still matches. The imported package remains runtime-untrusted; trust and sync approval are not granted by source approval or import.

Local sources must be existing, non-symlink directories. Remote Git sources are limited to public GitHub and GitLab HTTPS URLs; HTTPS archives and exact-version npm packages use the existing public-host and archive-integrity checks. Credentials, query strings, fragments, SSH URLs, and arbitrary Git hosts are refused.

Search is lexical over package names and descriptions. Candidate metadata is cached privately for 15 minutes (up to 1,000 entries per source); revoked sources are removed from the cache. A refresh failure is reported, and install always rescans the approved source and rechecks the selected exact hash, so cached metadata never authorizes stale content. Results are a shortlist for the harness to compare by task meaning, not a trust or quality rating.
