# Skill activity contract

Activity format version 2 separates these events: discovered, recommended, selected, native activation observed, instructions partially/completely delivered, resource partially/completely delivered, required dependency missing, permission denied, retrieval failed, application reported and task outcome verified. `instructions-delivery-unverified` and `resource-delivery-unverified` represent transports that do not expose completeness.

Only complete instruction and resource delivery events count as delivered in skill-use evaluation. Discovery, recommendation, metadata cards, partial pages and unverified transfers do not count. An assistant claim is not independently verified application; application and task outcomes require a separate observable source.

Historical rows migrated from the prior trace table have `activityVersion: 1` and `event: legacy-ambiguous`. They are retained for diagnostics but excluded from delivery success metrics. Traces contain exact content IDs, tool/harness, bounded resource paths, event type and budget totals; prompts and skill contents are not stored.

Native activation and native resource access are recorded only if the harness exposes evidence. Absence of an event means unknown, not zero. Receipts verify complete transfer coverage only for observed managed reads; they do not prove comprehension or task outcome.
