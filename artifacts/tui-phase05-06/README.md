# Harness Buddy TUI — Phases 05–06

This delivery adds the harness explorer, resource library, discovery view, contextual management actions, and terminal runtime acceptance for the interactive TUI.

## Run

```sh
npm run build
node dist/cli.js tui
```

The TUI is an interactive terminal interface. `node dist/cli.js tui --snapshot` remains available for non-interactive snapshots.

## Navigation

- `1`–`7` opens Home, Harnesses, Library, Discover, Doctor, Goals, and Replay.
- Arrow keys move through the focused list or inspector; `Tab` changes focus; `Enter` inspects the selected item.
- In Library, `f` edits a fuzzy name/description filter, `t` cycles resource kinds, `c` cycles harness compatibility, and `s` cycles sort order.
- In Discover, type a query to search registered approved sources and locally verified signed pack catalogues. Searches begin only after a query is entered.
- `m` opens contextual management. Mutating actions show a review and require explicit confirmation; wiring first previews the target and verifies that it has not changed.
- `/` opens workspace search, `Ctrl+P` opens the action palette, `r` refreshes local status, and `q` exits.

## Management and trust

The TUI calls existing package and capability APIs. Installing an approved-source skill checks the selected candidate hash and leaves it untrusted. Installing a signed pack leaves its components untrusted. Trust, capability activation, and harness wiring are separate actions. Wiring requires preview, target freshness validation, and confirmation. Discovering results does not install, trust, activate, or wire them.

The harness explorer defaults to detected or installed harnesses with declared support, plus any harness with explicit connection or MCP client-configuration evidence. MCP-only SDK/custom entries that only have an available server are omitted from the user-facing list; the underlying capability contracts and server-availability diagnostics remain available to development.

## Captures and checks

`capture.py` drives keyboard routes and management previews through tmux, then captures real terminal frames to PNG and ANSI files. It can use an isolated empty registry by default or a caller-supplied local registry with `--data-home`. `verify_runtime.py` exercises the shipped CLI in PTYs for startup, live resize, `NO_COLOR`, version/snapshot compatibility, and signal-driven alternate-screen restoration.

The screenshots in this directory are review artifacts. They can be regenerated after building with commands such as:

```sh
python3 artifacts/tui-phase05-06/capture.py dashboard --width 160 --height 50 --action home
python3 artifacts/tui-phase05-06/capture.py library --width 120 --height 40 --action library
python3 artifacts/tui-phase05-06/capture.py discovery --width 120 --height 40 --action discover
```

## Data limits

- Version values appear only when the live verification record provides one; the current status API does not offer a harness update catalogue.
- The status API reports configuration observations and compatibility contracts, not a live inventory of running agent processes or MCP client sessions. An available MCP server does not establish that a client is configured.
- Resource counts are derived from registry source attribution. They do not prove that a harness has loaded a resource.
- Approved-source discovery refreshes and searches registered sources only after the user enters a query. This is read-only network discovery; installation remains a separate confirmed action. Signed pack catalogues are searched locally.
- The library shows stored metadata, trust, permissions, hashes, scope, and compatibility. It does not parse every resource's dependency closure during list rendering.
- This phase adds no new harness installation/update mechanism and no settings UI for editing approved sources or catalogue registrations.
