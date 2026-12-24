"""Private helper state for the benchmarks. Call before importing redlinelib."""
import os
from pathlib import Path
import shutil
import socket
import sys

ROOT = Path(__file__).resolve().parents[2]


def isolate(home):
    home = home.resolve()
    home.mkdir(exist_ok=True)
    for name in ("launchctl", "systemctl", "claude", "codex", "redline"):
        fake = home / name
        fake.write_text("#!/bin/sh\nexit 127\n")
        fake.chmod(0o700)
    extension = home / "extension"
    shutil.copytree(ROOT / "extension", extension, ignore=shutil.ignore_patterns("connection.json"))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    if 47410 <= port <= 47429:
        raise RuntimeError("Reserved port")
    os.environ.pop("REDLINE_NOTES", None)
    os.environ.update(HOME=str(home), REDLINE_HOME=str(home / "state"), REDLINE_PORT=str(port),
                      REDLINE_EXTENSION=str(extension), PATH=str(home) + os.pathsep + os.environ["PATH"])
    sys.path.insert(0, str(ROOT))
