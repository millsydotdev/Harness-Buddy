# Phase 02 PTY captures

These are text captures parsed from real pseudo-terminal output of `node dist/cli.js tui` using `@xterm/headless`.

The launch used an isolated temporary `HOME` and application data directory, so the captures do not expose the user's private registry. The displayed harness status reflects that empty profile and is not a representation of the user's configured environment. Color is omitted by the text-buffer export. The PTY itself emitted RGB ANSI sequences.

- `home-100x30.txt`: initial view at 100 columns by 30 rows.
- `search-100x30.txt`: search overlay at 100 by 30 after keyboard navigation.
- `search-62x18.txt`: same view after resizing to a compact terminal.

The raw PTY session also exercised Escape, quit, and normal alternate-screen restoration; a separate SIGTERM run confirmed terminal restoration on abnormal exit.
