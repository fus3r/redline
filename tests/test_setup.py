import json
import os
from pathlib import Path
import plistlib
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from redlinelib import __version__, cli, server, setup, store

ROOT = Path(__file__).resolve().parents[1]
LABEL = "io.github.fus3r.redline"
FAKE = '''
import json, os, sys
from pathlib import Path

tool, args = Path(sys.argv[0]).name, sys.argv[1:]
home = Path.home()
with (home / "calls").open("a") as out:
    print(tool, *args, file=out)
state = home / (tool + ".installed")
if tool == "launchctl":
    if args[0] == "print":
        sys.exit(int(not state.exists()))
    if args[0] == "bootstrap":
        state.touch()
    elif args[0] == "bootout":
        state.unlink()
        helper = Path(os.environ["REDLINE_HOME"], "helper.json")
        if helper.exists():                     # the real one ends the program that it started
            os.kill(json.loads(helper.read_text())["pid"], 15)
elif tool == "systemctl":
    assert args[0] == "--user"
    if (home / "offline").exists():
        sys.exit(1)
    if args[1] == "enable":
        state.touch()
    if args[1] == "is-enabled":
        sys.exit(int(not state.exists()))
    if args[1] == "disable":
        state.unlink()
else:
    assert args[0] == "plugin"
    if args[1] == "list":
        key = "id" if tool == "claude" else "pluginId"
        rows = [{key: "redline@elsewhere"}]
        if state.exists():
            rows.append({key: "redline@redline-local", "enabled": state.read_text() != "off"})
        print(json.dumps(rows if tool == "claude" else {"installed": rows, "available": []}))
    if args[1] in ("install", "add"):
        state.touch()
    if args[1] in ("uninstall", "remove"):
        state.unlink()
'''


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class Setup(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(temp.name).resolve()
        self.home = base / 'home %u "quoted"'
        self.data = base / "data"
        self.extension = base / "extension"
        shutil.copytree(ROOT / "extension", self.extension, ignore=shutil.ignore_patterns("connection.json"))
        self.bin = self.home / "fake bin"
        self.bin.mkdir(parents=True)
        for tool in ("launchctl", "systemctl", "claude", "codex"):
            exe = self.bin / tool
            exe.write_text("#!" + sys.executable + "\n" + FAKE)
            exe.chmod(0o700)
        # Apple's Python keeps its compiled files in the home folder, which these tests compare.
        self.env = dict(os.environ, HOME=str(self.home), REDLINE_HOME=str(self.data), REDLINE_NOTES="", PYTHONDONTWRITEBYTECODE="1",
                        REDLINE_EXTENSION=str(self.extension), REDLINE_PORT=str(free_port()), XDG_CONFIG_HOME="",
                        PATH=str(self.bin) + os.pathsep + os.environ["PATH"])
        self.link = self.home / ".local/bin/redline"
        self.plist = self.home / "Library/LaunchAgents" / (LABEL + ".plist")
        self.unit = self.home / ".config/systemd/user/redline.service"
        self.calls = self.home / "calls"
        self.addCleanup(self.command, "stop")

    def command(self, *args, platform=None, status=0):
        argv = [sys.executable, str(ROOT / "redline")]
        if platform:
            argv = [sys.executable, "-c", "import sys; from redlinelib import cli, setup; "
                    "sys.platform = sys.argv[1]; sys.exit(cli.main(sys.argv[2:]))", platform]
        result = subprocess.run([*argv, *args], env=self.env, cwd=ROOT, capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, status, result.stderr + result.stdout)
        return result.stdout

    def test_version(self):
        self.assertEqual(self.command("--version"), "redline " + __version__ + "\n")
        for path in ("extension/manifest.json", "package.json", "integrations/plugins/redline/.claude-plugin/plugin.json",
                     "integrations/plugins/redline/.codex-plugin/plugin.json"):
            self.assertEqual(json.loads((ROOT / path).read_bytes())["version"], __version__, path)

    def test_unsupported_systems_exit_before_fcntl(self):
        for setting, text in (('sys.platform = "win32"', "macOS and Linux"), ("sys.version_info = (3, 8)", "Python 3.9")):
            code = ('import sys, runpy; sys.modules["fcntl"] = None; ' + setting
                    + '; runpy.run_path("redline", run_name="__main__")')
            result = subprocess.run([sys.executable, "-c", code], cwd=ROOT, env=self.env, text=True, capture_output=True)
            self.assertEqual(result.returncode, 1)
            self.assertEqual(len(result.stderr.splitlines()), 1)
            self.assertIn(text, result.stderr)

    def test_a_second_helper_never_takes_over(self):
        self.command("start")
        begun = time.monotonic()
        self.assertEqual(self.command("serve"), "")
        self.assertLess(time.monotonic() - begun, 5)
        waiting = subprocess.Popen([sys.executable, str(ROOT / "redline"), "serve"], env=self.env, stderr=subprocess.DEVNULL)
        self.assertIn("stopped", self.command("stop"))
        self.assertEqual(waiting.wait(10), 0)
        self.assertIn("not running", self.command("stop"))

    def test_unrelated_files_survive(self):
        self.link.parent.mkdir(parents=True)
        self.link.write_text("a different command")
        self.command("install", "--no-login", status=1)
        self.data.mkdir()
        (self.data / "article.md").touch()
        self.command("uninstall", "--data", status=1)
        self.assertTrue((self.data / "article.md").is_file())
        self.command("uninstall")
        self.assertEqual(self.link.read_text(), "a different command")

    def test_dry_runs_are_read_only(self):
        before = set(self.home.parent.rglob("*"))
        preview = self.command("install", "--dry-run", "--agents", platform="darwin")
        for item in (self.link, self.plist, self.extension / "connection.json", self.data / "helper.log",
                     "launchctl bootstrap", "claude plugin install", "codex plugin add", "redline serve"):
            self.assertIn(str(item), preview)
        self.assertNotIn("AGENTS.md", preview)
        self.assertEqual(set(self.home.parent.rglob("*")), before)

    def test_login_and_plugins(self):
        self.command("install", "--agents", platform="darwin")
        first = self.plist.stat().st_mtime_ns
        self.command("install", platform="darwin")
        self.assertEqual(first, self.plist.stat().st_mtime_ns)
        job = plistlib.loads(self.plist.read_bytes())
        self.assertEqual(job["Label"], LABEL)
        self.assertEqual(job["ProgramArguments"], [sys.executable, str(ROOT / "redline"), "serve"])
        self.assertTrue(job["RunAtLoad"])
        self.assertEqual(job["EnvironmentVariables"]["PATH"], self.env["PATH"])
        self.assertEqual(Path(job["StandardErrorPath"]).parent, self.data)
        self.assertEqual(self.calls.read_text().count("launchctl bootstrap"), 1)
        for path in (self.plist, self.extension / "connection.json", self.data / "helper.log", self.data / "install.json"):
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        report = self.command("doctor", platform="darwin")
        for name in ("claude", "codex"):
            self.assertIn("[ok] " + name + " plugin", report)
        (self.home / "claude.installed").write_text("off")
        (self.home / "codex.installed").unlink()
        report = self.command("doctor", platform="darwin", status=1)
        self.assertIn("claude plugin enable redline@redline-local", report)
        self.assertIn("./redline install --agents", report)
        (self.home / "codex.installed").touch()
        self.command("uninstall", platform="darwin")
        self.assertFalse(self.plist.exists())
        self.assertFalse(list(self.home.glob("*.installed")))
        self.assertIn("codex plugin remove redline@redline-local", self.calls.read_text())
        self.assertIn("claude plugin uninstall redline@redline-local", self.calls.read_text())

    def test_systemd_and_fallback(self):
        preview = self.command("install", "--dry-run", platform="linux")
        self.assertIn("systemctl --user enable --now redline.service", preview)
        self.assertFalse(self.calls.exists())
        self.command("install", platform="linux")
        self.assertEqual(self.unit.stat().st_mode & 0o777, 0o600)
        unit = self.unit.read_text()
        self.assertIn('Environment=' + json.dumps("PATH=" + self.env["PATH"]).replace("%", "%%"), unit)
        self.assertIn('ExecStart="' + sys.executable + '" "' + str(ROOT / "redline") + '" "serve"', unit)
        self.assertIn("[ok] helper at login", self.command("doctor", platform="linux"))
        self.command("uninstall", platform="linux")
        self.assertIn("systemctl --user disable --now redline.service", self.calls.read_text())
        self.assertFalse(self.unit.exists())
        (self.home / "offline").touch()
        self.assertIn("redline start", self.command("install", platform="linux"))
        self.assertFalse(self.unit.exists())
        self.command("doctor", platform="linux")

    def test_the_key_lives_as_long_as_the_helper(self):
        connection, key = self.extension / "connection.json", self.data / "key"
        self.command("start")
        first = json.loads(connection.read_bytes())["key"]
        self.assertEqual(first, key.read_text())
        self.command("stop")
        self.assertFalse(connection.exists())
        self.command("start")
        self.assertNotEqual(json.loads(connection.read_bytes())["key"], first)
        self.assertEqual(connection.stat().st_mode & 0o777, 0o600)
        self.assertNotIn("open.html", self.command("review", "--print"))

    def test_files_of_others_are_left_alone(self):
        for platform, file in (("linux", self.unit), ("darwin", self.plist)):
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text("[Unit]\nDescription=Another program\n")
            self.command("install", platform=platform, status=1)
            self.command("uninstall", platform=platform)
            self.assertIn("Another program", file.read_text())
        (self.data / "mine.txt").write_text("not of redline")
        (self.data / "photos").mkdir()
        self.assertIn("stay in", self.command("uninstall", "--data"))
        self.assertEqual(sorted(p.name for p in self.data.iterdir()), ["mine.txt", "photos"])

    def test_no_login_and_uninstall(self):
        out = self.command("install", "--no-login")
        self.assertIn("not on your PATH", out)
        self.assertIn(str(self.extension), out)
        self.assertTrue(self.link.is_symlink())
        self.assertEqual(self.link.resolve(), ROOT / "redline")
        self.assertFalse(self.calls.exists())
        checks = json.loads(self.command("doctor", "--json"))["checks"]
        self.assertFalse(any("plugin" in c["check"] or "login" in c["check"] for c in checks))
        self.assertIn("claude plugin", self.command("doctor", "--agents", status=1))
        before = self.calls.read_bytes()
        self.assertIn(str(self.link), self.command("uninstall", "--data", "--dry-run"))
        self.assertEqual(self.calls.read_bytes(), before)
        self.assertTrue(self.link.is_symlink())
        self.assertIn("running on", self.command("status"))
        self.assertIn(str(self.data), self.command("uninstall"))
        self.assertFalse(self.link.exists())
        self.assertTrue((self.data / "redline.db").exists())
        self.assertIn("not running", self.command("status"))
        self.link.symlink_to(ROOT / "package.json")
        self.command("uninstall", "--data")
        self.command("uninstall", "--data")
        self.assertFalse(self.data.exists())
        self.assertEqual(self.link.resolve(), ROOT / "package.json")


class Platform(unittest.TestCase):
    def test_linux_listeners(self):
        with tempfile.TemporaryDirectory() as d, patch.object(sys, "platform", "linux"), patch.object(server, "PROC", Path(d)):
            proc = Path(d)
            (proc / "net").mkdir()
            (proc / "1/fd").mkdir(parents=True)
            (proc / "1/fd/0").symlink_to("socket:[123]")
            cwd = proc / "article"
            folder = cwd / 'with "quotes" and spaces'
            folder.mkdir(parents=True)
            pid = proc / "22"
            (pid / "fd").mkdir(parents=True)
            (pid / "fd/4").symlink_to("socket:[123]")
            (pid / "cwd").symlink_to(cwd)
            args = ["python", "-m", "http.server", "--directory", folder.name, ""]
            (pid / "cmdline").write_bytes(("\0".join(args) + "\0").encode())
            self.assertEqual(server.argv_of(22), args)
            for name, addr in (("tcp", "0100007F"), ("tcp6", "0" * 24 + "01000000")):
                port = free_port()
                table = proc / "net" / name
                row = f"0: {addr}:{port:04X} {addr}:0000 0A 0:0 00:0 0 1000 0 123\n"
                table.write_text(row.replace(" 0A ", " 01 "))
                self.assertEqual(server.served_by(port), (None, None))
                table.write_text(row)
                self.assertEqual(server.served_by(port), (str(folder), str(cwd)))
                table.unlink()

    def test_quoted_login_arguments(self):
        argv = ["/bin/python3", '/article path/%u "name" $file/redline', "serve"]
        with patch.object(setup, "SERVE", argv):
            with patch.object(sys, "platform", "darwin"):
                self.assertEqual(plistlib.loads(setup.login_config()[1])["ProgramArguments"], argv)
            with patch.object(sys, "platform", "linux"):
                self.assertIn(r'ExecStart="/bin/python3" "/article path/%%u \"name\" $$file/redline" "serve"',
                              setup.login_config()[1].decode())

    def test_stopping_a_helper_that_is_closing(self):
        with patch.object(server, "pid", side_effect=[None, 41, 41]), patch("os.kill") as kill, \
                patch.object(server, "alive", side_effect=[True, True, True, True, False]), patch("builtins.print"):
            self.assertEqual(cli.main(["stop"]), 0)
        kill.assert_called_once_with(41, signal.SIGTERM)

    def test_browser_fallback(self):
        with tempfile.TemporaryDirectory() as home, patch.object(store, "HOME", home), \
                patch.object(cli, "start", return_value={"port": free_port()}), patch.object(server, "ask") as ask:
            url = "http://localhost:%d/" % free_port()
            ask.return_value = {"url": url}
            for platform, opener in (("darwin", "subprocess.run"), ("linux", "webbrowser.open")):
                with patch.object(sys, "platform", platform), patch(opener, side_effect=FileNotFoundError) as run:
                    with patch("builtins.print") as output:
                        self.assertEqual(cli.main(["open", url]), 0)
                    run.assert_called_once()
                    self.assertEqual(output.call_args_list[0].args, (url,))
                    self.assertIn("--print", output.call_args.args[0])
