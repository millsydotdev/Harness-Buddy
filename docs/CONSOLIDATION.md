# Codex skill consolidation

`skill-manager harness consolidate codex --dry-run` lists every native Codex skill with its path, category, current enabled state, proposed action and reason. Categories include user-managed, shared Agent Skills, plugin-owned, project-local and system skills.

Only enabled user-managed or shared Agent Skills with an exact source match in the central library and a successful current integrity check are proposed for disabling. Plugin-owned, project-local and system packages are retained. The implementation uses Codex App Server `skills/config/write`; it does not move or delete skill files.

`--apply` writes a permission-restricted restoration manifest before changing any enable flags. `skill-manager harness restore codex` re-enables the previous states from the latest manifest. Setup never applies consolidation.

The code-level planning algorithm is covered with fixture skills. The real-machine dry run listed 1,251 skills: 841 shared Agent Skills (828 proposed disable, 13 keep), 364 user-managed skills (301 proposed disable, 63 keep), 40 plugin-owned skills (keep), and 6 system skills (keep). Total: 1,129 disable proposals and 122 keeps. No real-machine changes were made.

An isolated temporary Codex home verified the actual App Server enable flag cycle for a fixture skill: enabled → disabled → restored (`true → false → true`). It did not run task prompts before and after. The real machine was not changed, as requested; the plan remains unapplied pending explicit approval.
