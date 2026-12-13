#!/usr/bin/env python3
"""Capture the actual Ink TUI in tmux and render its ANSI cells to a PNG."""

from __future__ import annotations

import argparse
import html
import os
import shutil
import subprocess
import tempfile
import time
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = Path(__file__).resolve().parent
DEFAULT_FG = "#eeeeef"
DEFAULT_BG = "#0a0a0d"


def tmux(socket: str, *args: str, check: bool = True) -> str:
    result = subprocess.run(["tmux", "-L", socket, "-f", "/dev/null", *args],
                            cwd=ROOT, text=True, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, check=False)
    if check and result.returncode:
        raise RuntimeError(result.stderr.strip() or result.stdout.strip())
    return result.stdout


def char_width(character: str) -> int:
    category = unicodedata.category(character)
    if category in {"Mn", "Me", "Cf"}:
        return 0
    return 2 if unicodedata.east_asian_width(character) in {"W", "F"} else 1


def parse_ansi_rows(data: str, columns: int, rows: int):
    screen = []
    fg, bg, bold = DEFAULT_FG, DEFAULT_BG, False
    for raw_line in data.splitlines()[:rows]:
        cells = []
        index = 0
        while index < len(raw_line) and len(cells) < columns:
            if raw_line[index] == "\x1b" and index + 1 < len(raw_line) and raw_line[index + 1] == "[":
                end = index + 2
                while end < len(raw_line) and not ("@" <= raw_line[end] <= "~"):
                    end += 1
                if end >= len(raw_line):
                    break
                final = raw_line[end]
                params = raw_line[index + 2:end]
                if final == "m":
                    values = [int(value or "0") for value in params.split(";") if value.isdigit() or value == ""]
                    cursor = 0
                    while cursor < len(values):
                        code = values[cursor]
                        if code == 0:
                            fg, bg, bold = DEFAULT_FG, DEFAULT_BG, False
                        elif code == 1:
                            bold = True
                        elif code in {21, 22}:
                            bold = False
                        elif code == 39:
                            fg = DEFAULT_FG
                        elif code == 49:
                            bg = DEFAULT_BG
                        elif code in {38, 48} and cursor + 4 < len(values) and values[cursor + 1] == 2:
                            color = "#%02x%02x%02x" % tuple(values[cursor + 2:cursor + 5])
                            if code == 38:
                                fg = color
                            else:
                                bg = color
                            cursor += 4
                        cursor += 1
                index = end + 1
                continue
            character = raw_line[index]
            index += 1
            width = char_width(character)
            if width == 0:
                if cells:
                    old, old_fg, old_bg, old_bold = cells[-1]
                    cells[-1] = (old + character, old_fg, old_bg, old_bold)
                continue
            cells.append((character, fg, bg, bold))
            if width == 2 and len(cells) < columns:
                cells.append(("", fg, bg, bold))
        cells.extend((" ", DEFAULT_FG, DEFAULT_BG, False) for _ in range(columns - len(cells)))
        screen.append(cells)
    screen.extend([[(" ", DEFAULT_FG, DEFAULT_BG, False)] * columns for _ in range(rows - len(screen))])
    return screen


def svg_for_screen(screen, columns: int, rows: int, cell_w: int = 10, cell_h: int = 20) -> str:
    width, height = columns * cell_w, rows * cell_h
    parts = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}">',
             f'<rect width="100%" height="100%" fill="{DEFAULT_BG}"/>',
             '<g font-family="Noto Sans Mono, DejaVu Sans Mono, monospace" font-size="15" xml:space="preserve">']
    for y, row in enumerate(screen):
        x = 0
        while x < columns:
            bg = row[x][2]
            end = x + 1
            while end < columns and row[end][2] == bg:
                end += 1
            if bg != DEFAULT_BG:
                parts.append(f'<rect x="{x*cell_w}" y="{y*cell_h}" width="{(end-x)*cell_w}" height="{cell_h}" fill="{bg}"/>')
            x = end
        x = 0
        while x < columns:
            character, fg, bg, bold = row[x]
            if not character or character == " ":
                x += 1
                continue
            start = x
            run = []
            while x < columns:
                current, current_fg, current_bg, current_bold = row[x]
                if not current or (current_fg, current_bg, current_bold) != (fg, bg, bold):
                    if not current:
                        x += 1
                    break
                run.append(current)
                x += max(1, char_width(current[0]))
            text = html.escape("".join(run))
            weight = "700" if bold else "400"
            parts.append(f'<text x="{start*cell_w}" y="{y*cell_h+15}" fill="{fg}" font-weight="{weight}">{text}</text>')
    parts.append('</g></svg>')
    return "\n".join(parts)


def capture(name: str, width: int, height: int, action: str, wait: float, out: Path, data_home_override: str | None) -> None:
    if not shutil.which("tmux") or not shutil.which("magick"):
        raise RuntimeError("This capture helper requires tmux and ImageMagick's magick command.")
    socket = f"hbtui{os.getpid()}"
    profile = Path(tempfile.mkdtemp(prefix="harness-buddy-tui-home-"))
    error_file = profile / "not-a-directory"
    if action == "error":
        error_file.write_text("intentionally invalid registry home", encoding="utf-8")
    data_home = error_file if action == "error" else Path(data_home_override) if data_home_override else profile
    tmux(socket, "start-server", check=False)
    tmux(socket, "set-option", "-g", "default-terminal", "xterm-256color", check=False)
    tmux(socket, "set-option", "-ga", "terminal-overrides", ",*:Tc", check=False)
    try:
        tmux(socket, "new-session", "-d", "-s", "tui", "-x", str(width), "-y", str(height), "-c", str(ROOT),
             "-e", f"HARNESS_BUDDY_HOME={data_home}", "-e", "FORCE_COLOR=3", "-e", "COLORTERM=truecolor",
             "-e", "LANG=en_GB.UTF-8", "--", "node", "dist/cli.js", "tui")
        ready_marker = b"Reading local environment" if action == "loading" else b"Local environment could not be read" if action == "error" else "Harnesses ·".encode()
        frame = ""
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            frame = tmux(socket, "capture-pane", "-p", "-e", "-t", "tui", check=False)
            if ready_marker.decode() in frame:
                break
            time.sleep(0.04)
        else:
            raise RuntimeError(f"TUI did not reach expected state {ready_marker!r}; last frame length={len(frame)}")
        if action in {"home", "selected", "search", "palette", "error"} and wait:
            time.sleep(wait)
        route_actions = {"harnesses": ("2", "Harnesses ·"), "library": ("3", "Resources ·"), "discover": ("4", "Discovery ·")}
        if action in route_actions or action == "harness-detail":
            key, marker = route_actions["harnesses"] if action == "harness-detail" else route_actions[action]
            tmux(socket, "send-keys", "-t", "tui", key)
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                frame = tmux(socket, "capture-pane", "-p", "-e", "-t", "tui", check=False)
                if marker in frame:
                    break
                time.sleep(0.05)
            else:
                raise RuntimeError(f"TUI did not reach route {action!r}; last frame length={len(frame)}")
            if action == "harness-detail":
                tmux(socket, "send-keys", "-t", "tui", "Enter")
                time.sleep(0.15)
        elif action == "management":
            tmux(socket, "send-keys", "-t", "tui", "3")
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                frame = tmux(socket, "capture-pane", "-p", "-e", "-t", "tui", check=False)
                if "Resources ·" in frame:
                    break
                time.sleep(0.05)
            else:
                raise RuntimeError("TUI did not open the resource library for management capture.")
            found = False
            for _ in range(80):
                tmux(socket, "send-keys", "-t", "tui", "m")
                time.sleep(0.08)
                frame = tmux(socket, "capture-pane", "-p", "-e", "-t", "tui", check=False)
                if "No management operation" not in frame and "Contextual management" in frame:
                    tmux(socket, "send-keys", "-t", "tui", "Enter")
                    time.sleep(0.12)
                    found = True
                    break
                tmux(socket, "send-keys", "-t", "tui", "Escape", "Down")
                time.sleep(0.04)
            if not found:
                raise RuntimeError("No reviewable management operation was available in the current library.")
            time.sleep(0.15)
        elif action == "library-filter":
            tmux(socket, "send-keys", "-t", "tui", "3")
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                frame = tmux(socket, "capture-pane", "-p", "-e", "-t", "tui", check=False)
                if "Resources ·" in frame:
                    break
                time.sleep(0.05)
            else:
                raise RuntimeError("TUI did not open the resource library for filter capture.")
            tmux(socket, "send-keys", "-t", "tui", "f")
            for character in "cod":
                tmux(socket, "send-keys", "-l", "-t", "tui", character)
                time.sleep(0.04)
            tmux(socket, "send-keys", "-t", "tui", "Enter")
            time.sleep(0.15)
        elif action == "selected":
            tmux(socket, "send-keys", "-t", "tui", "Down")
        elif action == "search":
            tmux(socket, "send-keys", "-l", "-t", "tui", "/")
            time.sleep(0.08)
            for character in "cod":
                tmux(socket, "send-keys", "-l", "-t", "tui", character)
                time.sleep(0.06)
        elif action == "palette":
            tmux(socket, "send-keys", "-t", "tui", "C-p")
        elif action not in {"loading", "error", "home"}:
            raise ValueError(f"Unknown action: {action}")
        if action in {"search", "palette"}:
            overlay_marker = "Search workspace" if action == "search" else "Refresh local environment"
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline:
                frame = tmux(socket, "capture-pane", "-p", "-e", "-t", "tui")
                if overlay_marker in frame:
                    break
                time.sleep(0.04)
            else:
                raise RuntimeError(f"TUI did not open {overlay_marker!r}")
            if action == "search":
                time.sleep(0.15)
        elif action == "selected":
            time.sleep(0.15)
            frame = tmux(socket, "capture-pane", "-p", "-e", "-t", "tui")
        else:
            frame = tmux(socket, "capture-pane", "-p", "-e", "-t", "tui")
        out.mkdir(parents=True, exist_ok=True)
        ansi_path = out / f"{name}-{width}x{height}.ansi"
        ansi_path.write_text(frame, encoding="utf-8")
        screen = parse_ansi_rows(frame, width, height)
        svg_path = out / f"{name}-{width}x{height}.svg"
        png_path = out / f"{name}-{width}x{height}.png"
        svg_path.write_text(svg_for_screen(screen, width, height), encoding="utf-8")
        subprocess.run(["magick", str(svg_path), str(png_path)], check=True, stdout=subprocess.DEVNULL)
        svg_path.unlink()
        print(f"{png_path} ({width}x{height} cells)")
    finally:
        tmux(socket, "kill-server", check=False)
        shutil.rmtree(profile, ignore_errors=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("name")
    parser.add_argument("--width", type=int, default=160)
    parser.add_argument("--height", type=int, default=50)
    parser.add_argument("--action", choices=["home", "selected", "search", "palette", "loading", "error", "harnesses", "harness-detail", "library", "library-filter", "discover", "management"], default="home")
    parser.add_argument("--wait", type=float, default=0.8)
    parser.add_argument("--out", type=Path, default=OUT)
    parser.add_argument("--data-home", help="Use an existing local Harness Buddy registry for genuine non-empty resource captures.")
    args = parser.parse_args()
    capture(args.name, args.width, args.height, args.action, args.wait, args.out, args.data_home)


if __name__ == "__main__":
    main()
