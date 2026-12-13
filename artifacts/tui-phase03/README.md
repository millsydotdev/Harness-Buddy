# TUI Phase 03 & 04 evidence

These PNGs were captured from the running `node dist/cli.js tui` process in real tmux PTYs. `capture.py` reads the coloured terminal cells with `tmux capture-pane -p -e` and rasterizes each cell at a fixed monospace grid; the images are not browser mockups.

The capture process uses a fresh temporary `HARNESS_BUDDY_HOME` so the library and activity panes contain no personal registry data. Harness availability is read from the host configuration because that is the application’s existing detection API. The workspace label and product version are real.

## Captures

- `home-160-160x50.png` — wide dashboard
- `home-120-120x40.png` — wide dashboard
- `home-100-100x30.png` — standard dashboard
- `home-80-80x24.png` — compact dashboard
- `home-62-62x18.png` — minimal dashboard
- `selected-harness-160x50.png` — selection moved to a second harness, with its inspector
- `search-100x30.png` — universal fuzzy search
- `actions-100x30.png` — command palette
- `loading-100x30.png` — first-frame loading state
- `error-100x30.png` — local registry read error

Each PNG has a matching `.ansi` file containing the tmux-captured terminal cells.

## Reproduce

From the repository root:

```sh
npm run build
python3 artifacts/tui-phase03/capture.py dashboard --width 160 --height 50 --action home
python3 artifacts/tui-phase03/verify_runtime.py
```

Capture helper requirements are `tmux` and ImageMagick (`magick`). The runtime verification script uses Python’s PTY support.

## Launch

```sh
npm run build
node dist/cli.js tui
```

Keyboard: `↑/↓` move, `Enter` inspect, `Tab` change focus, `1–6` or `←/→` change sections, `/` search, `Ctrl+P` actions, `r` refresh, `q` quit. Mouse events are not exposed by Ink’s public input hook; the TUI remains keyboard-first without private APIs or input hacks.

The dashboard reports detected harnesses, configured resource routes, verification state, trusted skills, other registered capabilities, local configuration drift, and latest recorded activity where available. It does not claim a harness is currently running. The current backend does not provide version-update or compatibility-advisory data to the TUI, so those controls and indicators are not shown.
