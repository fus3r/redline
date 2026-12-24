"""Install this checkout for the current user."""

import json
import os
from pathlib import Path
import plistlib
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile

from . import cli, server, store

ROOT = Path(__file__).resolve().parents[1]
COMMAND = ROOT / "redline"
BIN = Path.home() / ".local/bin/redline"
MARKET = ROOT / "integrations"
PLUGIN = "redline@redline-local"
AGENTS = {"claude": "@anthropic-ai/claude-code", "codex": "@openai/codex"}
LABEL = "io.github.fus3r.redline"
PLIST = Path.home() / "Library/LaunchAgents" / (LABEL + ".plist")
UNIT = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "systemd/user/redline.service"
SYSTEMCTL = ["systemctl", "--user"]
DATA = Path(store.HOME).absolute()
RECEIPT = DATA / "install.json"
# What redline keeps in its folder. Uninstalling with --data deletes these names and nothing else.
OWN = ("redline.db*", "install.json", "agents.json", "key", "helper.json", "helper.log", "open.html", "*.lock", "notes", "runs")
CONNECTION = Path(server.EXTENSION).absolute() / "connection.json"
SERVE = [sys.executable, str(COMMAND), "serve"]


def run(argv, dry=False, *, check=True):
    if dry:
        print(shlex.join(argv))
        return True
    result = subprocess.run(argv, capture_output=True, text=True)
    if result.returncode and check:
        reason = (result.stderr or result.stdout).strip()
        duplicate = argv[0] in AGENTS and argv[-2] in ("add", "install") and "already" in reason.lower()
        if not duplicate:
            raise ValueError("%s failed. %s" % (shlex.join(argv), reason))
    return not result.returncode


def systemd(dry=False):
    return bool(shutil.which("systemctl")) and run(SYSTEMCTL + ["show-environment"], dry, check=False)


def login_config():
    env = {"PATH": os.environ.get("PATH", os.defpath)}
    for key in ("REDLINE_HOME", "REDLINE_EXTENSION", "REDLINE_NOTES", "REDLINE_PORT"):
        if os.environ.get(key):
            env[key] = os.environ[key] if key == "REDLINE_PORT" else os.path.abspath(os.environ[key])
    if sys.platform == "darwin":
        log = str(DATA / "helper.log")
        return PLIST, plistlib.dumps(dict(Label=LABEL, ProgramArguments=SERVE, RunAtLoad=True,
                                         EnvironmentVariables=env, StandardOutPath=log, StandardErrorPath=log,
                                         KeepAlive={"SuccessfulExit": False}, ThrottleInterval=15, Umask=0o077))

    # Both directives expand % specifiers. Only ExecStart also expands $ variables.
    def quote(value):
        return json.dumps(value, ensure_ascii=False).replace("%", "%%")

    lines = ["[Unit]", "Description=redline helper", "", "[Service]", "UMask=0077"]
    lines.extend("Environment=" + quote(k + "=" + v) for k, v in env.items())
    lines.extend(["ExecStart=" + " ".join(quote(arg).replace("$", "$$") for arg in SERVE),
                  "Restart=on-failure", "", "[Install]", "WantedBy=default.target", ""])
    return UNIT, "\n".join(lines).encode()


def ours(path):
    """Did redline, from any folder, write this login file?"""
    text = path.read_text(errors="replace")
    return LABEL in text if path == PLIST else "Description=redline helper" in text.splitlines()


def launchctl(action):
    return ["launchctl", action, "gui/%d/%s" % (os.getuid(), LABEL)]


def install_login(dry):
    path, content = login_config()
    mac = path == PLIST
    if not mac and not systemd(dry):
        print("No systemd user session. Run redline start after you sign in.")
        return False
    if dry:
        print("Login file:", path)
    changed = not path.is_file() or path.read_bytes() != content
    if changed and path.is_file() and not ours(path):
        raise ValueError("%s belongs to another program. Move it, or install with --no-login." % path)
    if not dry and (changed or stat.S_IMODE(path.stat().st_mode) != 0o600):
        path.parent.mkdir(parents=True, exist_ok=True)
        store.atomic_write(path, content)
    if mac:
        loaded = run(launchctl("print"), dry, check=False)
        if loaded and changed:
            if dry:
                print("If already loaded:")
            run(launchctl("bootout"), dry)
        if not loaded or changed or dry:
            run(["launchctl", "bootstrap", "gui/%d" % os.getuid(), str(path)], dry)
    else:
        run(SYSTEMCTL + ["daemon-reload"], dry)
        run(SYSTEMCTL + ["enable", "--now", UNIT.name], dry)
    return True


def remove_login(dry):
    if sys.platform == "darwin":
        if PLIST.is_file() and ours(PLIST):
            if run(launchctl("print"), dry, check=False):
                run(launchctl("bootout"), dry)
            remove(PLIST, dry)
    elif UNIT.is_file() and ours(UNIT):
        available = systemd(dry)
        if available:
            run(SYSTEMCTL + ["disable", "--now", UNIT.name], dry)
        else:
            link = UNIT.parent / "default.target.wants" / UNIT.name
            if link.is_symlink() and link.resolve() == UNIT.resolve():
                remove(link, dry)
        remove(UNIT, dry)
        if available:
            run(SYSTEMCTL + ["daemon-reload"], dry)


def plugin_state(agent, dry=False):
    argv = [agent, "plugin", "list", "--json"]
    if dry:
        print(shlex.join(argv))
        return None
    result = subprocess.run(argv, capture_output=True, text=True, timeout=10)
    if result.returncode:
        raise ValueError("Could not check plugins. Run " + shlex.join(argv))
    rows = json.loads(result.stdout)
    if isinstance(rows, dict):
        rows = rows.get("installed", rows.get("plugins"))
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        raise ValueError("Unexpected plugin list. Run " + shlex.join(argv))
    for row in rows:
        ident = row.get("id") or row.get("pluginId") or row.get("name")
        local = ident == "redline" and row.get("marketplaceName", "redline-local") == "redline-local"
        if (ident == PLUGIN or local) and row.get("installed", True):
            return bool(row.get("enabled", True))
    return None


def installed():
    try:
        return json.loads(RECEIPT.read_bytes())
    except FileNotFoundError:
        return {}


def link(dry):
    if BIN.is_symlink() and BIN.resolve() == COMMAND:
        return
    if (BIN.exists() or BIN.is_symlink()) and not (
        BIN.is_symlink() and BIN.resolve().name == "redline" and (BIN.resolve().parent / "redlinelib/store.py").is_file()
    ):
        raise ValueError("Move the existing file at %s before you install redline." % BIN)
    if not dry:
        BIN.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=BIN.parent) as tmp:
            new = Path(tmp) / "redline"
            new.symlink_to(COMMAND)
            os.replace(new, BIN)


def install(a):
    print("Command: %s -> %s" % (BIN, COMMAND))
    link(a.dry_run)
    if str(BIN.parent) not in os.environ.get("PATH", "").split(os.pathsep):
        print('~/.local/bin is not on your PATH. Run export PATH="$HOME/.local/bin:$PATH"')
    if a.dry_run:
        for path in (RECEIPT, store.DB, server.LOCK, server.STATE, server.KEY, DATA / "helper.log",
                     CONNECTION.parent / "manifest.json", CONNECTION):
            print(path)
        print(shlex.join(SERVE))
    else:
        store.ensure_home()
    settings = installed()
    problems = []
    settings["login"] = not a.no_login
    if not a.no_login:
        try:
            settings["login"] = install_login(a.dry_run)
        except (OSError, ValueError) as err:
            problems.append(str(err))
    if not a.dry_run:
        cli.start()
    if a.agents:
        settings["agents"] = [agent for agent in AGENTS if shutil.which(agent)]
        for agent in settings["agents"]:
            action = "install" if agent == "claude" else "add"
            try:
                run([agent, "plugin", "marketplace", "add", str(MARKET)], a.dry_run)
                run([agent, "plugin", action, PLUGIN], a.dry_run)
            except (OSError, ValueError) as err:
                problems.append(str(err))
    if not a.dry_run:
        store.atomic_write(RECEIPT, json.dumps(settings).encode())
    print("1. Open chrome://extensions and turn on Developer mode.")
    print("2. Click Load unpacked.")
    print("3. Select %s and reload your article." % CONNECTION.parent)
    for problem in problems:
        print(problem, file=sys.stderr)
    return int(bool(problems))


def remove(path, dry):
    print("Remove", path)
    if not dry:
        path.unlink()


def uninstall(a):
    dry = a.dry_run
    if a.data and DATA.exists():
        target = DATA.resolve()
        known = any((DATA / name).is_file() for name in ("redline.db", "install.json", "agents.json"))
        if (DATA.is_symlink() or store.broad(str(target)) or target in (ROOT, *ROOT.parents)
                or not known and any(DATA.iterdir())):
            raise ValueError("Refusing to delete %s. Check REDLINE_HOME." % DATA)
    settings = installed()
    remove_login(dry)
    if dry:
        print(shlex.join([str(COMMAND), "stop"]))
        print(server.LOCK, server.STATE, server.KEY, sep="\n")
    else:
        cli.cmd_stop(a)
    problems = []
    for agent in AGENTS:
        if not shutil.which(agent):
            continue
        try:
            state = plugin_state(agent, dry)
        except (OSError, ValueError, subprocess.TimeoutExpired) as err:
            if agent in settings.get("agents", ()):
                problems.append(str(err))
            continue
        if dry:
            print("If installed:")
        if dry or state is not None:
            try:
                run([agent, "plugin", "uninstall" if agent == "claude" else "remove", PLUGIN], dry)
                run([agent, "plugin", "marketplace", "remove", "redline-local"], dry)
            except (OSError, ValueError) as err:
                problems.append(str(err))
    if BIN.is_symlink() and BIN.resolve() == COMMAND:
        remove(BIN, dry)
    if a.data:
        mine = sorted({path for name in OWN for path in DATA.glob(name)})
        for path in mine:
            print("Delete", path)
            if not dry:
                shutil.rmtree(path) if path.is_dir() and not path.is_symlink() else path.unlink()
        if not dry and DATA.is_dir():
            if any(DATA.iterdir()):
                print("Files that are not redline's stay in", DATA)
            else:
                DATA.rmdir()
    else:
        if RECEIPT.is_file() and not problems:
            remove(RECEIPT, dry)
        print("Your data stays in", DATA)
    for problem in problems:
        print(problem, file=sys.stderr)
    return int(bool(problems))


def doctor(a):
    state = server.running()
    settings = installed()
    try:
        conn = json.loads(CONNECTION.read_bytes())
        connection = bool(state and conn["port"] == state["port"] and conn["key"] == Path(server.KEY).read_text().strip())
    except (OSError, ValueError, KeyError, TypeError):
        connection = False
    linked = BIN.is_symlink() and BIN.resolve() == COMMAND
    command = "redline" if linked and shutil.which("redline") == str(BIN) else "./redline"
    install = "./redline install" + ("" if settings.get("login", True) else " --no-login")
    start = command + " start"
    checks = [
        ("helper", bool(state), start),
        ("extension connection", connection, command + " stop && " + start if state else start),
        ("command", linked, install),
    ]
    if settings.get("login", True):
        if sys.platform == "darwin":
            checks.append(("helper at login", PLIST.is_file() and run(launchctl("print"), check=False), "./redline install"))
        elif systemd():
            checks.append(("helper at login", UNIT.is_file() and run(SYSTEMCTL + ["is-enabled", UNIT.name], check=False),
                           "./redline install"))
    manual = "In Chrome, load the unpacked extension from %s." % CONNECTION.parent
    for agent in AGENTS:
        requested = agent in settings.get("agents", ())
        if not shutil.which(agent):
            if requested:
                checks.append((agent + " command", False, "npm install -g " + AGENTS[agent]))
            continue
        try:
            enabled = plugin_state(agent)
        except (OSError, ValueError, subprocess.TimeoutExpired):
            enabled = None
        if enabled is not None or requested or a.agents:
            fix = "claude plugin enable " + PLUGIN if agent == "claude" and enabled is False else install + " --agents"
            checks.append((agent + " plugin", bool(enabled), fix))
    info = [{"check": name, "ok": ok, "fix": None if ok else fix} for name, ok, fix in checks]
    if a.json:
        print(json.dumps({"checks": info, "manual": manual}))
    else:
        for row in info:
            print(("[ok] " if row["ok"] else "[  ] ") + row["check"] + ("" if row["ok"] else ". Run " + row["fix"]))
        print(manual)
    return int(any(not item["ok"] for item in info))
