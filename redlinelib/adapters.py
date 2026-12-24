"""Managed CLI adapters. Only the helper picks commands and parses provider events."""

import json
import os
from pathlib import Path
import select
import selectors
import shutil
import signal
import subprocess
import time

SCHEMA = Path(__file__).resolve().with_name("report-schema.json")
STARTING, QUIET, LIMIT, GRACE = 60, 180, 1200, 2
TIMEOUT = "Time limit reached."
INVALID = "Invalid report. Check the note IDs, revisions and result fields."
QUOTA = "Quota reached. Check the provider's usage limits."
AUTH = "Sign in to the selected CLI and try again."
FAILED = "Agent failed. Check the CLI and model access."


class Failure(Exception):
    """Only fixed, readable errors leave the adapter."""


def environment():
    # Use the CLI's normal sign-in. Do not pass an enclosing agent session, API keys or helper settings.
    env = {k: os.environ[k] for k in ("HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR") if k in os.environ}
    # A relative PATH entry would let the article supply an executable.
    paths = os.environ.get("PATH", os.defpath).split(os.pathsep)
    paths.extend([str(Path.home() / ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"])
    env["PATH"] = os.pathsep.join(dict.fromkeys(p for p in paths if os.path.isabs(p)))
    return env


def executable(provider):
    return shutil.which(provider, path=environment()["PATH"])


def failure(message):
    text = str(message).lower()
    if any(s in text for s in ("quota", "usage limit", "usage_limit", "rate_limit", "rate limit", "out of credits",
                              "hit your limit", "credit balance", "429")):
        return QUOTA
    if any(s in text for s in ("authenticat", "unauthorized", "not logged in", "login", "sign in",
                              "api key", "401")):
        return AUTH
    return FAILED


class Events:
    def __init__(self):
        self.completed = False
        self.error = None
        self.session = None
        self.usage = {}
        self.result = None
        self.edits = []
        self.journal = None

    def edit(self, path, old=None, new=None, replace_all=False, source="tool"):
        """Journal only edit evidence. The helper can die before the final message."""
        if not self.journal or not isinstance(path, str) or not path or "\0" in path:
            return
        entry = dict(path=path, source=source)
        if isinstance(old, str) and isinstance(new, str):
            entry.update(old=old, new=new, all=replace_all is True)
        self.edits.append(entry)
        fd = os.open(self.journal, os.O_APPEND | os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "a", encoding="utf-8") as out:
            out.write(json.dumps(entry) + "\n")

    def resume(self):
        if self.journal and self.journal.exists():
            for line in self.journal.read_text().splitlines():
                try:
                    self.edits.append(json.loads(line))
                except ValueError:
                    break

    def consume(self, raw):
        try:
            event = json.loads(raw)
        except (ValueError, UnicodeError):
            return False
        return isinstance(event, dict) and self.event(event)

    def record(self, event, session_key):
        if isinstance(event.get(session_key), str):
            self.session = event[session_key]
        usage = event.get("usage")
        if isinstance(usage, dict):
            self.usage.update({k: v for k, v in usage.items() if k.endswith("_tokens") and type(v) is int})
        if type(event.get("total_cost_usd")) in (int, float):
            self.usage["total_cost_usd"] = event["total_cost_usd"]


class Claude(Events):
    def __init__(self):
        super().__init__()
        self.pending = {}

    @staticmethod
    def argv(profile, folder, output, editing=False):
        args = [executable("claude"), "-p"]
        if profile["model"]:
            args += ["--model", profile["model"]]
        if profile["effort"]:
            args += ["--effort", profile["effort"]]
        tools = ["Read", "Edit"] if editing else ["Read"]
        return args + ["--input-format", "text", "--output-format", "stream-json", "--verbose",
                       "--restricted", "--strict-mcp-config", "--permission-mode", "dontAsk",
                       "--permission-prompts", "none", "--tools", *tools, "--allowedTools", *tools]

    def event(self, event):
        kind = event.get("type")
        if kind not in ("system", "assistant", "user", "stream_event", "result", "error"):
            return False
        self.record(event, "session_id")
        if self.journal and kind in ("assistant", "user"):
            for block in (event.get("message") or {}).get("content") or []:
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "tool_use" and block.get("name") == "Edit":
                    self.pending[block.get("id")] = block.get("input") or {}
                elif block.get("type") == "tool_result":
                    # A blocked or failed Edit is not evidence that Claude changed a file.
                    args = self.pending.pop(block.get("tool_use_id"), None)
                    if args and not block.get("is_error"):
                        self.edit(args.get("file_path"), args.get("old_string"), args.get("new_string"),
                                  args.get("replace_all"))
        if kind == "error" or kind == "result" and (event.get("is_error") or event.get("subtype") != "success"):
            self.error = failure(event)
        elif kind == "result":
            self.completed = True
            self.result = event.get("result")
        return True

    def report(self, output):
        return self.result


class Codex(Events):
    @staticmethod
    def argv(profile, folder, output, editing=False):
        from . import store
        args = [executable("codex"), "-a", "never", "exec", "--ignore-user-config", "-C", folder]
        if profile["model"]:
            args += ["-m", profile["model"]]
        if profile["effort"]:
            args += ["-c", 'model_reasoning_effort="%s"' % profile["effort"]]
        if editing:
            args += ["-c", "sandbox_workspace_write.network_access=false", "-c", 'web_search="disabled"']
        elif not store.git_root(folder):
            args.append("--skip-git-repo-check")
        schema = SCHEMA.with_name("change-report-schema.json") if editing else SCHEMA
        return args + ["--sandbox", "workspace-write" if editing else "read-only", "--json",
                       "--output-schema", str(schema), "-o", str(output), "-"]

    def event(self, event):
        kind = event.get("type")
        if kind not in ("thread.started", "turn.started", "item.started", "item.updated", "item.completed",
                        "turn.completed", "turn.failed", "error"):
            return False
        self.record(event, "thread_id")
        if self.journal and kind == "item.completed":
            item = event.get("item") or {}
            if item.get("type") == "file_change" and item.get("status") != "failed":
                for change in item.get("changes", []):
                    self.edit(change.get("path"), change.get("old_string"), change.get("new_string"))
            elif item.get("type") == "agent_message":
                # Some Codex versions include only paths in file_change. Retain the
                # requested exact replacements if announced before cancellation.
                try:
                    message = json.loads(item.get("text", ""))
                except (ValueError, TypeError):
                    message = None
                if isinstance(message, dict) and isinstance(message.get("redline_edits"), list):
                    for e in message["redline_edits"]:
                        if isinstance(e, dict):
                            self.edit(e.get("path"), e.get("old"), e.get("new"), source="plan")
        if kind in ("turn.failed", "error"):
            self.error = failure(event)
        elif kind == "turn.completed":
            self.completed = True
        return True

    def report(self, output):
        try:
            return output.read_text(encoding="utf-8")
        except (OSError, UnicodeError):
            raise Failure(INVALID) from None


PROVIDERS = {"claude": Claude, "codex": Codex}


def stop_group(pid, process=None):
    """The leader can exit before a child that still holds a pipe."""
    try:
        os.killpg(pid, signal.SIGTERM)
        # Keep the leader unreaped through the grace period so its PID stays reserved.
        time.sleep(GRACE)
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    except PermissionError:
        # macOS can return EPERM for a group with only an exited leader.
        if process is None or process.poll() is None:
            raise
    if process:
        process.wait()


def execute(job, progress, cancelled):
    """Multiplex all three pipes so even a blocked stdin cannot prevent a timeout or cancel."""
    events = job.events
    start = time.monotonic()
    recent = None
    status = "Starting"
    pending = memoryview((job.prompt + "\n").encode())
    line, errors = b"", b""
    with subprocess.Popen(job.argv, cwd=job.folder, env=environment(), shell=False, start_new_session=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
        try:
            progress(status, proc.pid)
            with selectors.DefaultSelector() as pipes:
                pipes.register(proc.stdin, selectors.EVENT_WRITE)
                pipes.register(proc.stdout, selectors.EVENT_READ)
                pipes.register(proc.stderr, selectors.EVENT_READ)
                while pipes.get_map() or proc.poll() is None:
                    now = time.monotonic()
                    if cancelled():
                        raise Failure("Cancelled")
                    if now - start >= LIMIT:
                        raise Failure(TIMEOUT)
                    if recent is not None:
                        next_status = "Working" if now - recent < QUIET else "No recent activity"
                    else:
                        next_status = ("No recent activity" if now - start >= QUIET else
                                       "Still starting" if now - start >= STARTING else "Starting")
                    if next_status != status:
                        status = next_status
                        progress(status, proc.pid)
                    for key, _ in pipes.select(.15):
                        pipe = key.fileobj
                        if pipe is proc.stdin:
                            try:
                                pending = pending[os.write(key.fd, pending[:select.PIPE_BUF]):]
                            except BrokenPipeError:
                                pending = b""
                            if not pending:
                                pipes.unregister(pipe)
                                pipe.close()
                            continue
                        chunk = os.read(key.fd, 65536)
                        if not chunk:
                            pipes.unregister(pipe)
                        if pipe is proc.stderr:
                            errors = (errors + chunk)[-8192:]
                            continue
                        parts = (line + (chunk or b"\n")).split(b"\n")
                        line = parts.pop()
                        for raw in parts:
                            if events.consume(raw):
                                recent = time.monotonic()
                                if events.error:
                                    raise Failure(events.error)
        except BaseException:
            stop_group(proc.pid, proc)
            if job.editing:
                # A cancel can race the last successful tool result in the pipe.
                os.set_blocking(proc.stdout.fileno(), False)
                for raw in (line + (proc.stdout.read() or b"")).splitlines():
                    events.consume(raw)
            raise
        finally:
            job.exit_code = proc.poll()
    if job.exit_code:
        raise Failure(failure(errors))
    if not events.completed:
        raise Failure("No completion event from the agent.")
    return events.report(job.output)
