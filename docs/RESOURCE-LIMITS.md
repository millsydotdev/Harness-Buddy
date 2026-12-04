# Resource limits

Local skill discovery and package verification use bounded, non-executing reads. Defaults are enforced in `src/skills.ts` and exported as `PACKAGE_LIMITS` for review:

| Resource | Limit |
|---|---:|
| Manifest (`SKILL.md`) | 512 KiB |
| One package file | 2 MiB |
| One package total | 8 MiB |
| Package files | 256 |
| Directory entries | 2,048 |
| Directory depth | 24 |
| Relative path length | 1,024 characters |
| Root traversal entries | 50,000 |
| Root traversal time | 60 seconds |
| Aggregate bytes read during one scan | 64 MiB |
| Indexed skill text | 100,000 characters per package |

Files are opened and read in bounded chunks; the file descriptor's identity, size, and modification time are checked before and after the read. Package links and malformed UTF-8 text are rejected. Binary assets are hash-bound in format 2 but withheld from text resource delivery; unknown file types are also withheld. Limit violations make the discovered package invalid and include an exclusion reason; import does not register it.

New skill records use package format 2. Each file records a normalized executable bit and one of `instructions`, `documentation`, `text-reference`, `template`, `binary`, `executable`, or `unknown`; both fields participate in the package identity hash. Classification is deterministic from the canonical instruction path, file extension, and normalized mode. Unknown formats fail closed for resource reads. Legacy records retain their original IDs and hash algorithm; executable-resource access stays denied for legacy packages because their mode was not hash-bound.

These limits apply to local package scan and verification. Archive extraction has separate compressed and expanded-size limits in `src/archive.ts`; public HTTPS/npm transfers have byte and timeout bounds in `src/sources.ts`. Git clone and sparse checkout are capped at 25 MB of temporary files and 120/30 seconds. The quota is sampled every 100 ms, so a fast transfer can exceed the ceiling briefly before termination. Filesystem race guarantees are limited to Node's descriptor checks and the host OS.

The policy permits 512 KiB instruction manifests because receipt paging supports larger complete skill transfers. A future policy change should retain explicit ceilings and fixtures for both the byte boundary and growth-during-read case.
