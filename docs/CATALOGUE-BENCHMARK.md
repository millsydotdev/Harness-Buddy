# Catalogue search benchmark

Reproduce from the repository with:

```sh
npm run benchmark
```

The script creates a temporary SQLite FTS5 catalogue, inserts synthetic records in one transaction, then runs 20 warmed trusted searches capped at 25 results. Every record contains the same broad-match terms; one in five records is untrusted. This deliberately measures a dense worst-case query. It times synthetic index creation and the SQL search path, not full registry validation, package import, resolver ranking, memory use, or context rendering.

Latest reproduced on 3 December 2026:

| Entries | Synthetic index build | Query p50 | Query p95 | Results |
|---:|---:|---:|---:|---:|
| 10,000 | 45.41 ms | 9.00 ms | 9.57 ms | 25 |
| 100,000 | 484.09 ms | 91.71 ms | 94.93 ms | 25 |
| 1,000,000 | 5,218.51 ms | 945.78 ms | 980.38 ms | 25 |

The million-entry result shows bounded output, not constant query time: FTS5 still scores many matching rows before it can return the best 25. The weighted FTS rank column avoids a second full sort by name and ID. A typical query should match fewer rows; these measurements do not establish a production latency target. Full ingestion and resolver benchmarks remain open.
