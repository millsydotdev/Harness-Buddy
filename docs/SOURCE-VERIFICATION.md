# Source acquisition verification

On 3 December 2026, the GitHub tree installer fetched the `pdf` Agent Skill from [Anthropic's public skills repository](https://github.com/anthropics/skills/tree/main/skills/pdf) into a disposable `HARNESS_BUDDY_HOME`. It imported one package (`pdf--4fb3bf594df081c9`, SHA-256 `4fb3bf594df081c9e90fb20315c36aea12efef064cbcafaf2cbe31360bbfdb50`), left it runtime-untrusted, and the temporary registry was removed. The package was treated as data; no imported scripts were run.

Unit tests cover local archives, ZIP/tar traversal and link rejection, npm SHA-512 integrity, exact-version validation, update previews, and trust reset when applying an update. npm registry downloads, raw HTTPS archive downloads, and GitLab downloads were not live-tested in this run.

The installed 0.1.0 package also passed a local-source flow in a disposable data home: explicitly approve a temporary source directory, search its metadata through MCP, and import one exact candidate ID. The imported package remained runtime-untrusted; the temporary source and registry were removed afterward.
