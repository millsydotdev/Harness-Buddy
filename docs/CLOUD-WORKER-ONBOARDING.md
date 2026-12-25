# Connect a real cloud worker to Harness Buddy

This is the procedure for a **reviewed package and a selected local or cloud harness**. The package acceptance proves the installed CLI, core API, stdio and loopback Streamable HTTP using authored disposable fixtures. It does not prove your external host is connected, approve a resource, authenticate a model provider, or grant a worker network permissions.

## 1. Install the exact reviewed package

Use a dedicated non-root account, absolute checkout and private data directory; never share server access keys, resource approval state or token files with unrelated projects. Check the supported OS/Node matrix before choosing a machine. Node 24.15+ (24 line) and 26 are the supported runtime lines; an actual hosted matrix pass is required for a release.

From a reviewed checkout, run:

    npm ci
    npm run build
    npm test
    npm run test:package

For a hosted build, use the `hb-verified-*` artifact from the successful CI job matching the intended server platform and runtime. It contains the exact archive exercised by the installed-package gate, not a later repack, and a receipt binding the SHA-256 to the full commit, run ID and attempt. Require every supported-runtime job and the aggregate `test-linux` check to pass on that same commit before using the archive; an individual successful job is not release approval. If locally building, set `HB_VERIFIED_PACKAGE_PATH` to an unused private absolute path before running `npm run test:package` and retain that actual tested archive; do not substitute the later `npm pack` output. Do not install an unreviewed archive. Verify the SHA-256 of the intended package out of band. The package is built with the canonical npm-shrinkwrap and four bundled production roots, not a required Codex SDK. The isolated package gate verifies exact installed dependency versions, registry tarball integrities, all bundled file digests and original notices. On Linux, after replacing the two variables with the verified archive path and digest:

    printf '%s  %s\n' "$PINNED_PACKAGE_SHA256" "$REVIEWED_PACKAGE" | sha256sum -c -
    npm install --global --prefix "$HOME/.local/harness-buddy" --ignore-scripts --offline --no-audit --no-fund "$REVIEWED_PACKAGE"
    export HARNESS_BUDDY_HOME="$HOME/.local/share/hb-kinora"
    export PATH="$HOME/.local/harness-buddy/bin:$PATH"
    harness-buddy --version --json
    harness-buddy init --dry-run
    harness-buddy init
    harness-buddy doctor --json

The offline installation is intended for the self-contained reviewed bundle; package acceptance uses a disposable isolated prefix. The global prefix above is per-user, not a system-wide sudo install. Stop if the exact archive fails verification, the build ID is wrong or the doctor reports incompatible state/recovery.

## 2. Bind stdio to one project

Use an explicitly chosen project checkout and data home for each worker or project. On a Linux server, create your own executable wrapper at an absolute private path such as ~/.local/bin/hb-kinora-mcp. Replace both sample absolute paths with your reviewed checkout and actual absolute Node executable from command -v node; the wrapper must never print diagnostic banners to stdout.

    #!/bin/sh
    set -eu
    umask 077
    export HARNESS_BUDDY_HOME="$HOME/.local/share/hb-kinora"
    cd /srv/kinora/reviewed-checkout
    exec /absolute/path/to/node "$HOME/.local/harness-buddy/lib/node_modules/harness-buddy/dist/cli.js" mcp serve

Why the cd matters: product_status identifies the package/build, and project_status is evaluated at the MCP server working directory. Starting under a login home would bind the wrong project. The selected wrapper must fail on an absent checkout. Never add --admin to normal worker access. Keep the file private and executable (chmod 0700), and account/data directories private.

For a harness on the same machine, set its stdio command to the absolute wrapper path, with no arguments. For a different machine, verify a dedicated SSH host key beforehand, create a host alias such as hb-cloud, and use a project-specific SSH key under the host's least-privilege policy.

    ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes hb-cloud 'exec "$HOME/.local/bin/hb-kinora-mcp"'

This opens a protocol stream, not an interactive shell. The host must not request a password or print other text. Close the test stream if it waits for JSON-RPC. For a remote Codex client, register the exact command:

    codex mcp add harness-buddy-cloud -- ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes hb-cloud 'exec "$HOME/.local/bin/hb-kinora-mcp"'
    codex mcp list

This is a registration operation. It does not prove connection. For hosts with the supported JSON mcpServers shape, merge a single named entry using the selected host's normal configuration UI:

    {
      "mcpServers": {
        "harness-buddy-cloud": {
          "command": "/usr/bin/ssh",
          "args": ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "hb-cloud", "exec \"$HOME/.local/bin/hb-kinora-mcp\""]
        }
      }
    }

An OpenCode native config has version-dependent flat or nested mcp server containers; the stdio command is a command array in its local type shape. The supported adapter reads both containers. Goose's extension shape uses type stdio, cmd and args. Do not apply the generic JSON shape to those hosts. Pi or Freebuff may need their actual host configuration/plugin and approval flow; Aider is manual MCP-only, not a native automated connector. Use the installed host's documented schema and own approval. Do not create a fictional OpenAI Agents SDK native harness.

Inventory can inspect known configuration files while keeping commands/inline credential values private. For example:

    harness-buddy harness mcp-inventory --project /srv/kinora/reviewed-checkout --harness codex --json
    harness-buddy harness verify-live --harness codex --json

Configuration paths honor CODEX_HOME, CLAUDE_CONFIG_DIR, PI_CODING_AGENT_DIR, OPENCODE_CONFIG and XDG_CONFIG_HOME. Inventory is read-only and never starts a model or a server. Its association is not proof of a live host handshake. The verify-live command probes the Harness Buddy runtime and detects binaries/version; that command always reports host handshake not-observed. Only separately observing an actual tool call from the selected host can establish the host connection.

## 3. Streamable HTTP only over loopback and explicit trust

If the selected host requires Streamable HTTP rather than stdio, use a separate approved server process. Harness Buddy requires a strong bearer supplied via exactly one of --token-env or --token-file. It must bind to loopback. New token files are created exclusively; do not overwrite an existing token file or read someone else's credential.

On the server (same reviewed account and project cwd, private environment set):

    umask 077
    mkdir -p "$HOME/.local/share/hb-kinora/private"
    harness-buddy mcp serve --http --host 127.0.0.1 --port 3847 --token-file "$HOME/.local/share/hb-kinora/private/mcp-token"

The file is private; put the token into the **client's own secret store or environment reference** through the operator's authorized secure process. Do not put it in chat, shell history, repository config, public logs or screenshots. Never reuse across unrelated projects. On client, tunnel the **same port and address**:

    ssh -NT -o BatchMode=yes -o StrictHostKeyChecking=yes -L 127.0.0.1:3847:127.0.0.1:3847 hb-cloud

The client URL is exactly http://127.0.0.1:3847/mcp . The server checks the exact Host and Origin, so an arbitrary different local port, localhost spelling or forwarded public URL is not interchangeable. Use the chosen host's supported bearer environment reference (for example a Codex MCP config has bearer_token_env_var pointing to a private client environment variable), never the literal bearer value. Do not expose the HTTP port publicly, redirect to an external endpoint, or open an unauthenticated listener.

An actual client must perform initialize, use the returned session and protocol, send notifications/initialized, then list/call tools. Close the session on completion. The packaged fixture checks missing bearer, mismatched origin, uninitialized request denial, tool listing, SSE ready state, exact product build, DELETE and rejected replay. It is not evidence that an external host supports this transport or that a third-party OAuth service is connected.

## 4. Require an actual pre-work connection receipt

For each selected worker, first verify the installed CLI version/build in the worker's own isolated data home. From the actual harness, call MCP product_status with the expected clientVersion and clientBuildId taken from the reviewed CLI. Require mode runtime, matching product/build, cliServerBuildMismatch false, compatible registry and no pending recovery. On the server, select the same reviewed checkout and confirm git rev-parse HEAD against the intended revision. Derive its expected project identifier from the real absolute path using the following command (record the identifier, not private paths):

    node --input-type=module -e 'import {createHash} from "node:crypto";import {realpathSync} from "node:fs";console.log(createHash("sha256").update(realpathSync(".")).digest("hex").slice(0,24))'

Require project_status.projectId to equal that identifier and tools/list to include product_status but not the admin skill_create operation. The project identifier is not a Git revision; verify both separately.

Resolve only the current task's approved resource requirements, then use the exact scoped load route. A listed resource is not a trusted or loaded resource. A registration count is not usage. The worker's pre-work receipt should record time, project and reviewed revision, build ID, chosen host and transport, actual observed product_status, exact trusted skill IDs/hash where loaded and scope. Do not record raw prompts, raw session bodies, credentials, configuration values, or private user paths in shared logs. Track blocked selection or absent host explicitly and do not substitute a fake success. An orchestration system must enforce this admission policy on its own workers; merely installing Harness Buddy does not establish that all cloud agents use it.

If a third-party provider needs OAuth or API keys, use that host's own approved authentication flow. Do not transfer provider credentials to Harness Buddy or register/extract a literal token. The managed proxy, native config inventory, and real external host handshake are separate verification boundaries.
