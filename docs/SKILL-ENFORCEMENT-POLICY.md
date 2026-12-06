# Skill enforcement policy foundation

Modes are product proposals, not universal capabilities:

| Mode | Contract | Status |
| --- | --- | --- |
| Native only | Use ordinary harness-native discovery and activation | Supported by published native packages |
| Guided | Recommend relevant skills and surface managed retrieval failures | Guidance and activity foundation implemented |
| Enforced | Check owner-configured required prerequisites before supported protected operations | Adapter-specific work continues in Phase 6N.2 |
| Strict | Block explicitly protected operations when prerequisites cannot be established, only where a harness can enforce this | Not implemented; never the default |

The project native catalogue records explicit required packages. Lexical relevance never creates a requirement. A required designation does not grant trust, resource permission or activation. Any future gate must name protected operations, preserve native skill-loading and recovery operations, and terminate after a bounded decision instead of retrying or deadlocking.

The initial fixture is the project catalogue schema (`required: true`) and `evaluateRequiredSkillPolicy` in `src/native_catalogue.ts`. It reports `ready`, `missing` or `unknown` from observed exact package identities. Guided mode remains advisory; enforced/strict only return `block` when the caller declares the adapter supports enforcement. Skill-loading operations always continue. Unknown native activation stays unknown. No harness is described as hard-enforced until a protected operation was observed being blocked in that harness.
