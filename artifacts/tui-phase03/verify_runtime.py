#!/usr/bin/env python3
"""Exercise the real CLI TUI through PTYs, including terminal teardown."""

from __future__ import annotations

import os
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import tempfile
import termios
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
NODE = shutil.which("node") or "node"


class TuiProcess:
    def __init__(self, width: int, height: int, *, no_color: bool = False):
        self.home = tempfile.TemporaryDirectory(prefix="harness-buddy-runtime-")
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            env = os.environ.copy()
            env.update({
                "HOME": self.home.name,
                "HARNESS_BUDDY_HOME": self.home.name,
                "TERM": "xterm-256color",
                "LANG": "en_GB.UTF-8",
            })
            env.pop("NO_COLOR", None)
            if no_color:
                env["NO_COLOR"] = "1"
            else:
                env.update({"COLORTERM": "truecolor", "FORCE_COLOR": "3"})
            os.chdir(ROOT)
            os.execvpe(NODE, [NODE, "dist/cli.js", "tui"], env)
        self.data = bytearray()
        self.resize(width, height)

    def resize(self, width: int, height: int) -> None:
        fcntl_ioctl = __import__("fcntl").ioctl
        fcntl_ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", height, width, 0, 0))
        try:
            os.kill(self.pid, signal.SIGWINCH)
        except ProcessLookupError:
            pass

    def collect(self, timeout: float = 0.1) -> None:
        ready, _, _ = select.select([self.fd], [], [], timeout)
        if not ready:
            return
        try:
            chunk = os.read(self.fd, 65536)
        except OSError:
            return
        self.data.extend(chunk)

    def wait_for(self, marker: bytes, timeout: float = 10) -> None:
        deadline = time.monotonic() + timeout
        while marker not in self.data and time.monotonic() < deadline:
            self.collect(0.05)
        if marker not in self.data:
            raise AssertionError(f"Timed out waiting for {marker!r}; captured {len(self.data)} bytes; tail={self.text()[-500:]!r}")

    def wait_for_tail(self, marker: bytes, timeout: float = 5) -> None:
        deadline = time.monotonic() + timeout
        while marker not in self.text()[-8000:] and time.monotonic() < deadline:
            self.collect(0.05)
        if marker not in self.text()[-8000:]:
            raise AssertionError(f"Timed out waiting for current frame {marker!r}; tail={self.text()[-500:]!r}")

    def send(self, data: bytes) -> None:
        os.write(self.fd, data)

    def text(self) -> bytes:
        return re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", bytes(self.data))

    def finish(self, *, expected_code: int) -> None:
        self.wait_for(b"\x1b[?1049l", timeout=5)
        _, status = os.waitpid(self.pid, 0)
        code = os.waitstatus_to_exitcode(status)
        assert code == expected_code, f"expected exit {expected_code}, got {code}"
        self.home.cleanup()


def main() -> None:
    session = TuiProcess(120, 40)
    session.wait_for("Harnesses ·".encode())
    assert b" routes " in session.text()
    session.send(b"3")
    session.wait_for(b"Resource library")
    session.send(b"/")
    session.wait_for(b"Search workspace")
    for key in b"cod":
        session.send(bytes([key]))
        time.sleep(0.04)
    session.wait_for_tail("⌕ cod".encode())
    session.send(b"\x1b")
    time.sleep(0.12)
    session.send(b"\x1b")
    time.sleep(0.12)
    session.resize(62, 18)
    time.sleep(0.15)
    session.collect(0.2)
    session.send(b"q")
    session.finish(expected_code=0)
    assert b"\x1b[?1049h" in session.data and b"\x1b[?1049l" in session.data
    print("PASS: start, route navigation, universal search, live resize, normal terminal restoration")

    palette = TuiProcess(100, 30)
    palette.wait_for("Harnesses ·".encode())
    palette.send(b"\x10")
    palette.wait_for(b"Refresh local environment")
    palette.send(b"\x1b")
    time.sleep(0.12)
    palette.send(b"q")
    palette.finish(expected_code=0)
    print("PASS: Ctrl+P opens the action palette")

    interrupted = TuiProcess(100, 30)
    interrupted.wait_for("Harnesses ·".encode())
    os.kill(interrupted.pid, signal.SIGTERM)
    interrupted.finish(expected_code=143)
    print("PASS: SIGTERM restores the terminal and exits 143")

    plain = TuiProcess(100, 30, no_color=True)
    plain.wait_for("Harnesses ·".encode())
    assert b"\x1b[38;2;" not in plain.data
    plain.send(b"q")
    plain.finish(expected_code=0)
    print("PASS: NO_COLOR disables true-colour text output")

    env = os.environ.copy()
    with tempfile.TemporaryDirectory(prefix="harness-buddy-cli-") as home:
        env["HARNESS_BUDDY_HOME"] = home
        env["HOME"] = home
        env["NODE_DEBUG"] = "esm"
        version = subprocess.run([NODE, "dist/cli.js", "--version"], cwd=ROOT, env=env,
                                 text=True, capture_output=True, check=True)
        assert version.stdout.strip()
        assert "tui/renderer" not in version.stderr
        snapshot = subprocess.run([NODE, "dist/cli.js", "tui", "--snapshot"], cwd=ROOT, env=env,
                                  text=True, capture_output=True, check=True)
        assert "Overview & Telemetry" in snapshot.stdout
    print("PASS: CLI version stays non-interactive and snapshot output remains available")


if __name__ == "__main__":
    import fcntl  # noqa: E402  (only needed for the PTY helper)
    main()
