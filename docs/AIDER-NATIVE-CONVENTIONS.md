# Aider native conventions

Aider 0.86.0 documents explicit read-only convention files through `aider --read CONVENTIONS.md` and `/read`. Harness Buddy does not claim native Aider MCP, skills, plugins, hooks, agents, or LSP integration.

After importing a locally reviewed non-executable Markdown rule and approving exact trust and native activation:

```text
harness-buddy aider-rule plan RULE_ID --project /absolute/project --json
harness-buddy aider-rule verify RULE_ID --project /absolute/project --plan-id PLAN_ID --json
```

Use the returned `argv` array as separate arguments to the installed Aider binary immediately after verification. It contains an exact approved library file; do not convert the array into shell source. The plan is read-only and starts no process, does not modify Aider configuration, does not transmit the rule or invoke a model, and does not claim host loading. A stale plan does not authorize access after trust is withdrawn or rule bytes change. Aider itself owns read-only context semantics; a plan is not an OS sandbox.

Native host evidence is separate: verify the intended installed binary/version and actual `--read` startup membership in an isolated authorized test, without provider/model access. User or project config remains untouched.

Official conventions: https://aider.chat/docs/usage/conventions.html

Official configuration precedence: https://aider.chat/docs/config/aider_conf.html
