# Skill enforcement policy foundation

Modes are product proposals, not universal capabilities:

| Mode | Contract | Status |
| --- | --- | --- |
| Native only | Use ordinary harness-native discovery and activation | Supported by published native packages |
| Guided | Recommend relevant skills and surface managed retrieval failures | Guidance and activity foundation implemented |
| Enforced | Check owner-configured required prerequisites before supported protected operations | Adapter-specific work continues in Phase 6N.2 |
| Strict | Block explicitly protected operations when prerequisites cannot be established, only where a harness can enforce this | Not implemented; never the default |

The project native catalogue records explicit required packages. Lexical relevance never creates a requirement. A required designation does not grant trust, resource permission or activation. Any future gate must name protected operations, preserve native skill-loading and recovery operations, and terminate after a bounded decision instead of retrying or deadlocking.

The current fixture is the project catalogue schema (`required: true`) and `evaluateRequiredSkillPolicy` in `src/native_catalogue.ts`. It reports `ready`, `missing` or `unknown` from caller-supplied exact content IDs. Missing and unknown results are advisory in every mode. The legacy `enforcementSupported` argument is ignored; caller assertions cannot enable blocking. Skill-loading operations always continue. This fixture does not yet load an approved, project-scoped policy or authenticate delivery evidence, and no protected operation is wired to it. No harness is described as hard-enforced until an adapter capability is verified internally and an actual protected operation is observed being blocked.
