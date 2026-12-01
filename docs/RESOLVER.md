# Resolver

## Interface

```sh
skill-manager resolve "task description" --json
skill-manager resolve "task description" --harness codex --budget 6000
```

The output includes each selected package ID, relevance score, reasons, estimated instruction tokens, declared dependency IDs, and supporting resource paths. Default selection is at most five packages. An empty selection is valid.

## Ranking and safety

The local resolver uses FTS5 over names, descriptions and indexed package resources, plus exact name matches, partial name matches, and token overlap with descriptions. Harness provenance gives a small compatibility adjustment. Same-name variants are reduced to the best ranked package. No remote model, embedding service, API key or vector store is required.

Only packages whose runtime trust is `trusted`, whose trust hash matches the registry hash, and whose current files pass integrity verification can be selected. Quarantined and untrusted packages are omitted. The `skill-manager` gateway package is never imported into or resolved from its own library.

Declared dependencies can be listed as `dependencies` in YAML frontmatter or `metadata.dependencies`. Dependencies may be package IDs or names. Resolution tracks visited IDs, rejects cycles, and rolls back a candidate if its dependency closure cannot fit the context budget or five-package limit.

Token estimates use the registered size of `SKILL.md` divided by four and rounded up. Supporting resources are listed but not charged until a caller chooses to load them. This is a planning estimate, not model tokenizer accounting.

## Limits

Ranking is lexical and deterministic. It does not infer intent semantically and can miss a useful package whose wording differs from the task. The resolver avoids filling unused slots with low-scoring candidates.

On the current 1,610-package local registry, 30 local resolver runs measured 22.79 ms median and 31.34 ms p95. No results were selected because all packages remain runtime-untrusted. Estimates cover only `SKILL.md`; they do not measure actual tokenizer usage or dynamically read resources.
