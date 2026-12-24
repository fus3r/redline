import contextlib
import io
import json
import os
from pathlib import Path
import shlex
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from redlinelib import adapters, agents, cli, notes, review, runner, server, store

ORIGIN = "http://localhost:55196"
CODEX = "codex"
CLAUDE = "claude"


def page(op, **fields):
    return server.answer(ORIGIN, dict(op=op, path="/test", **fields))


def until(condition):
    end = time.monotonic() + 30  # a busy machine or a small CI runner
    while time.monotonic() < end:
        if condition():
            return
        time.sleep(.02)
    raise AssertionError("Timed out waiting for the fake CLI")


class Runs(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        root = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.home, self.project, self.bin = root / "data", root / "article project", root / "bin"
        self.project.mkdir()
        self.bin.mkdir()
        stack.enter_context(patch.multiple(store, HOME=str(self.home), DB=str(self.home / "redline.db")))
        stack.enter_context(patch.object(adapters, "GRACE", .6))
        stack.enter_context(patch.dict(os.environ, {"REDLINE_HOME": str(self.home), "REDLINE_NOTES": "",
                                                   "PATH": str(self.bin) + os.pathsep + os.environ["PATH"],
                                                   "OPENAI_API_KEY": "test-key", "CLAUDE_CODE_SESSION_ID": "parent"}))
        for name in ("claude", "codex"):
            exe = self.bin / name
            exe.write_text("#!" + sys.executable + "\n" + Path(__file__).with_name("fake_agent.py").read_text())
            exe.chmod(0o700)
        self.mode = self.bin / "mode"
        self.mode.write_text("ok")
        self.db = stack.enter_context(contextlib.closing(store.connect()))
        self.db.execute("INSERT INTO maps VALUES(?,?)", (ORIGIN + "/", str(self.project)))
        self.addCleanup(self.stop)

    def stop(self):
        self.db.execute("UPDATE runs SET cancel=1 WHERE ended IS NULL")
        for thread in threading.enumerate():
            if thread.name.startswith("run-"):
                thread.join(4)
                self.assertFalse(thread.is_alive())

    def note(self, intent="question"):
        c = page("save", kind="note", intent=intent, before="We found twelve items.", block={"tag": "p"},
                 note="" if intent == "highlight" else "Unique private note?")["change"]
        return {"id": c["id"], "revision": c["revision"]}

    def prepare(self, *items, profile=CODEX, merge=False):
        selection = dict(items=list(items), agent_id=profile, merge=merge)
        plan = review.api(dict(op="prepare-run", **selection))
        self.assertEqual(plan["count"], 1 if merge else len(items))
        return dict(op="dispatch", **selection, request_id=plan["request_id"],
                    fingerprint=plan["fingerprint"], confirmed=True)

    def wait(self, ident, expected="Done"):
        path = self.home / "runs" / ident / "run.json"
        until(lambda: path.exists() and json.loads(path.read_text())["ended"] is not None)
        record = json.loads(path.read_text())
        self.assertEqual(record["state"], expected, record)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        return record

    def test_exact_profiles_dry_run_and_usage(self):
        config = agents.load()
        self.assertEqual(config["default"], CLAUDE)
        config["profiles"].extend([
            dict(agents.PROFILES[0], id="claude-opus-55", model="claude-opus-5-5"),
            dict(agents.PROFILES[1], id="codex-sol-xhigh", model="gpt-6.2-sol", effort="xhigh"),
            dict(agents.PROFILES[1], id="codex-astra-xhigh", model="gpt-6.3-astra", effort="xhigh"),
        ])
        (self.home / "agents.json").write_text(json.dumps(config))
        for profile in config["profiles"]:
            item = self.note()
            capture = io.StringIO()
            with contextlib.redirect_stdout(capture):
                self.assertEqual(cli.main(["run", "--dry-run", str(item["id"]), "--agent", profile["id"]]), 0)
            preview = capture.getvalue()
            self.assertIn("Return one JSON object", preview)
            self.assertIn("Unique private note?", preview)
            self.assertEqual(store.get(self.db, item["id"])["state"], "saved")
            self.assertFalse(list(self.bin.glob("*.capture")))
            ident, = review.api(self.prepare(item, profile=profile["id"]))["runs"]
            record = self.wait(ident)
            path, = self.bin.glob("*.capture")
            run = json.loads(path.read_text())
            path.unlink()
            self.assertEqual(run["pid"], run["group"])
            self.assertEqual(run["cwd"], str(self.project))
            self.assertEqual(run["env"]["PATH"].split(os.pathsep)[0], str(self.bin))
            self.assertIn('Run ID: "' + ident + '"', run["stdin"])
            self.assertIn("Unique private note?", run["stdin"])
            self.assertFalse({"OPENAI_API_KEY", "CLAUDE_CODE_SESSION_ID", "REDLINE_HOME"} & set(run["env"]))
            self.assertEqual(record["session"], profile["provider"] + "-session")
            self.assertEqual(record["usage"]["input_tokens"], 100)
            if profile["provider"] == "claude":
                self.assertEqual(record["usage"]["total_cost_usd"], .01)
                options = [] if profile["id"] == CLAUDE else ["--model", "claude-opus-5-5"]
                expected = [str(self.bin / "claude"), "-p", *options, "--input-format", "text",
                            "--output-format", "stream-json", "--verbose", "--restricted", "--strict-mcp-config",
                            "--permission-mode", "dontAsk", "--permission-prompts", "none", "--tools", "Read",
                            "--allowedTools", "Read"]
            else:
                model = "gpt-6.2-sol" if profile["id"] == "codex-sol-xhigh" else "gpt-6.3-astra"
                options = [] if profile["id"] == CODEX else ["-m", model, "-c", 'model_reasoning_effort="xhigh"']
                expected = [str(self.bin / "codex"), "-a", "never", "exec", "--ignore-user-config", "-C",
                            str(self.project), *options,
                            "--skip-git-repo-check", "--sandbox", "read-only", "--json", "--output-schema",
                            str(adapters.SCHEMA), "-o", str(self.home / "runs" / ident / "last-message.json"), "-"]
            self.assertEqual(run["argv"], expected)
            dry_id = json.loads(preview.split("Run ID: ")[1].splitlines()[0])
            self.assertEqual(shlex.split(preview.splitlines()[1].replace(dry_id, ident)), expected)
            self.assertEqual(preview.split("Standard input:\n")[1].replace(dry_id, ident), run["stdin"])
            self.assertNotIn("private-event", json.dumps(record))
            self.assertNotIn("Unique private note?", json.dumps(record))
            self.assertEqual(store.get(self.db, item["id"])["seen_by"], profile["provider"])

    def test_missing_cli_and_path(self):
        item = self.note()
        with patch("shutil.which", side_effect=lambda name, path: str(self.bin / name) if name == CODEX else None):
            self.assertEqual(agents.load()["default"], CODEX)
            with self.assertRaisesRegex(ValueError, "claude.*PATH"):
                self.prepare(item, profile=CLAUDE)
        self.assertEqual(store.get(self.db, item["id"])["state"], "saved")
        with patch.dict(os.environ, {"PATH": ".:relative:" + str(self.bin)}):
            self.assertEqual(adapters.environment()["PATH"].split(os.pathsep),
                             [str(self.bin), str(Path.home() / ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"])

    def test_merged_results_in_margin_queue_markdown_and_suggestion_review(self):
        a, b, c = self.note(), self.note("highlight"), self.note("reword")
        request = self.prepare(a, b, c, merge=True)
        ident, = review.api(request)["runs"]
        self.wait(ident)
        self.assertEqual(review.api(request)["runs"], [ident])
        self.assertEqual(len(list(self.bin.glob("*.capture"))), 1)
        for rows in (page("poll")["changes"], page("queue")["items"]):
            answer, skipped, proposal = sorted(rows, key=lambda x: x["id"])
            self.assertEqual(answer["reply"], "The answer is twelve.")
            self.assertEqual(answer["state"], "answered")
            self.assertEqual(skipped["state"], "skipped")
            self.assertEqual(skipped["why"], "No evidence.")
            self.assertEqual(proposal["state"], "review")
            self.assertEqual(proposal["proposal"]["text"], "A shorter passage.")
        for item, text in zip((a, b, c), ("The answer is twelve.", "No evidence.", "A shorter passage.")):
            md = notes.path(item).read_text()
            self.assertIn(text, md)
            self.assertIn(ident, md)
        page("decision", id=c["id"], version=proposal["proposal"]["version"], choice="accept")
        self.assertEqual(store.waiting(self.db, str(self.project))[0]["after"], "A shorter passage.")

    def test_page_boundary_confirmation_and_change_delivery(self):
        item, change = self.note(), self.note("change")
        request = self.prepare(item)
        for op in ("dispatch", "prepare-run", "run-notes", "run-status", "cancel-run", "apply-run", "review-link"):
            with self.assertRaises(server.Refused):
                server.answer(ORIGIN, dict(request, op=op, path="/test"))
        # Exercise the actual HTTP origin gate without needing a listening socket.
        handler = object.__new__(server.Helper)
        handler.server = SimpleNamespace(key="test", server_address=("127.0.0.1", 55195))
        handler.path = "/review-api"
        handler.headers = {"Origin": ORIGIN, "Host": "127.0.0.1:55195", "X-Redline-Key": review.key("test")}
        handler.reply = Mock()
        handler.message = Mock(return_value=request)
        for op in ("dispatch", "undo-run", "redo-run", "apply-run"):
            handler.message.return_value = dict(request, op=op)
            handler.do_POST()
            handler.reply.assert_called_once_with(403, {})
            handler.message.assert_not_called()
            handler.reply.reset_mock()
        for bad in (dict(confirmed=False), dict(agent_id=CLAUDE), dict(argv=["sh"]), dict(merge=True)):
            with self.assertRaises(ValueError):
                review.api(dict(request, **bad))
        for profile in ("other", "sh"):
            agents.validate(dict(default=profile, profiles=[dict(agents.PROFILES[1], id=profile)]))
            with self.assertRaises(ValueError):
                self.prepare(item, profile=profile)
            with contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(cli.main(["run", "--dry-run", str(item["id"]), "--agent", profile]), 1)
        with self.assertRaises(ValueError):
            self.prepare(item, change)
        self.assertEqual(page("send", ids=[change["id"]])["sent"], 1)
        page("revise", ids=[item["id"]], revisions=[1], intent="question", note="Another question?")
        with self.assertRaises(ValueError):
            review.api(request)
        self.assertFalse(list(self.bin.glob("*.capture")))
        self.assertEqual(self.db.execute("SELECT count(*) FROM runs").fetchone()[0], 0)

    def test_reports_are_atomic_and_unknown_events_do_not_finish(self):
        a, b = self.note(), self.note()
        for mode, profile in [("unknown", CLAUDE), ("unknown", CODEX), ("malformed", CLAUDE),
                              ("missing", CODEX), ("duplicate", CLAUDE), ("extra", CODEX),
                              ("revision", CODEX), ("edit", CLAUDE)]:
            self.mode.write_text(mode)
            ident, = review.api(self.prepare(a, b, merge=True, profile=profile))["runs"]
            result = self.wait(ident, "Failed")
            self.assertIn("completion event" if mode == "unknown" else "Invalid report", result["error"])
            for c in page("poll")["changes"]:
                self.assertEqual(c["state"], "saved")
                self.assertNotIn("reply", c)
                self.assertEqual(c["run"]["error"], result["error"])
        self.assertEqual(self.db.execute("SELECT count(result) FROM run_items").fetchone()[0], 0)

    def test_provider_failure_never_retries_or_switches(self):
        for mode, profile, error in (("quota", CLAUDE, adapters.QUOTA), ("auth", CODEX, adapters.AUTH)):
            self.mode.write_text(mode)
            ident, = review.api(self.prepare(self.note(), profile=profile))["runs"]
            result = self.wait(ident, "Failed")
            self.assertEqual(result["error"], error)
            self.assertNotIn("private-error", json.dumps(result))
            path, = self.bin.glob("*.capture")
            self.assertEqual(Path(json.loads(path.read_text())["argv"][0]).name, result["profile"]["provider"])
            path.unlink()

    def test_parallel_progress_cancel_group_and_reservations(self):
        self.mode.write_text("block")
        request = self.prepare(self.note(), self.note())
        first, second = review.api(request)["runs"]
        self.assertEqual(review.api(request)["runs"], [first, second])
        until(lambda: all(c["run"]["state"] == "Working" for c in page("poll")["changes"]))
        self.assertEqual(page("send")["sent"], 0)
        self.assertEqual(store.waiting(self.db, str(self.project)), [])
        with self.assertRaises(server.Refused):
            page("drop", id=request["items"][0]["id"])
        for rid in (first, second):
            until(lambda: (self.bin / (rid + ".child")).exists())
            if rid == first:
                handler = object.__new__(server.Handler)
                handler.reply = Mock()
                msg = dict(path="/test", id=request["items"][0]["id"], run_id=second)
                handler.cancel_page_run(ORIGIN, msg)
                self.assertEqual(handler.reply.call_args.args[0], 400)
                handler.cancel_page_run(ORIGIN, dict(msg, run_id=first))
                self.assertEqual(handler.reply.call_args.args[0], 200)
            else:
                review.api(dict(op="cancel-run", id=rid))
            self.wait(rid, "Cancelled")
            self.assertTrue((self.bin / (rid + ".term")).exists())
            pid = int((self.bin / (rid + ".child")).read_text())
            def stopped():
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    return True
            until(stopped)
        self.assertEqual(len(list(self.bin.glob("*.capture"))), 2)
        self.assertEqual(page("send")["sent"], 2)

    def test_silence_timeout_and_claude_progress(self):
        for mode in ("silent", "block", "stalled"):
            self.mode.write_text(mode)
            with patch.multiple(adapters, STARTING=.10, QUIET=.55, LIMIT=1.1):
                ident, = review.api(self.prepare(self.note(), profile=CLAUDE))["runs"]
                def state():
                    return review.api({"op": "run-status"})["runs"][0]["state"]
                until(lambda: state() == ("Still starting" if mode == "silent" else "Working"))
                until(lambda: state() == "No recent activity")
                record = self.wait(ident, "Failed")
                self.assertEqual(record["error"], "Time limit reached.")
                if mode == "stalled":
                    self.assertEqual(record["partial_results"][0]["message"], "The answer is twelve.")
                    self.assertNotIn("reply", store.get(self.db, record["items"][0]["id"]))
                self.assertEqual(page("send")["sent"], 1)
                if mode == "block":
                    self.assertTrue((self.bin / (ident + ".term")).exists())

    def test_interrupted_after_helper_restart(self):
        item = self.note()
        request = self.prepare(item)
        with patch.object(threading.Thread, "start"):
            ident, = review.api(request)["runs"]
        self.assertEqual(store.get(self.db, item["id"])["state"], "assigned")
        runner.recover(self.db)
        self.wait(ident, "Interrupted")
        self.assertEqual(review.api(request)["runs"], [ident])
        self.assertEqual(store.get(self.db, item["id"])["state"], "saved")
        self.assertFalse(list(self.bin.glob("*.capture")))


class Edits(unittest.TestCase):
    # Reuse the isolated executable pair, page and desk from the read-only tests.
    stop, note, prepare, wait = Runs.stop, Runs.note, Runs.prepare, Runs.wait

    def git(self, *args):
        import subprocess
        return subprocess.check_output(["git", "-c", "core.hooksPath=/dev/null", "-c", "user.name=Test",
                                        "-c", "user.email=test@localhost", *args], cwd=self.project)

    def setUp(self):
        Runs.setUp(self)
        self.file = self.project / "article.md"
        self.other = self.project / "other.md"
        self.body = "We found twelve items.\n\nAnother paragraph.\n\nDirty line.\n"
        self.file.write_text(self.body)
        self.other.write_text("Another page.\n")
        (self.project / ".gitignore").write_text("ignored.txt\n")
        (self.project / "ignored.txt").write_text("Secret.")
        self.git("init", "-q")
        self.git("add", "-A")
        tree = self.git("write-tree").decode().strip()
        head = self.git("commit-tree", tree, "-m", "fixture").decode().strip()
        self.git("update-ref", "HEAD", head)
        self.git("update-ref", "refs/heads/second", head)
        self.git("update-ref", "refs/stash", head)
        self.other.write_text("Staged.\n")
        self.git("add", "other.md")
        self.other.write_text("Unstaged.\n")
        (self.project / "untracked.txt").write_text("Untracked.\n")
        self.edit = dict(path="article.md", old="twelve", new="thirteen")

    def git_state(self):
        git = self.project / ".git"
        branches = {str(p): p.read_bytes() for p in (git / "refs/heads").rglob("*") if p.is_file()}
        return [branches] + [(git / path).read_bytes() for path in ("HEAD", "config", "index", "refs/stash")] + [
            self.git("rev-parse", "HEAD"), self.git("for-each-ref", "refs/heads", "refs/stash")]

    def start(self, *items, scripts=None, profile=CODEX, merge=False, pause=False):
        data = {str(item["id"]): edits for item, edits in zip(items, scripts or [[self.edit]])}
        if pause:
            data["pause"] = items[0]["id"]
        (self.bin / "script.json").write_text(json.dumps(data))
        runs = review.api(self.prepare(*items, profile=profile, merge=merge))["runs"]
        if pause:
            until(lambda: (self.bin / (runs[0] + ".edited")).exists())
        return runs

    def command(self, *args, code=0):
        import subprocess
        env = {k: v for k, v in os.environ.items() if k not in store.SESSIONS.values()}
        r = subprocess.run([sys.executable, str(Path(__file__).resolve().parents[1] / "redline"), *args],
                           env=env, cwd=self.project, capture_output=True, text=True)
        self.assertEqual(r.returncode, code, r.stderr)
        return r.stdout

    def test_dirty_git_scope_desk_cli_and_markdown(self):
        self.file.write_text(self.body + "Uncommitted.\n")
        self.file.chmod(0o640)
        initial = self.git_state()
        item = self.note("change")
        rid, = self.start(item, pause=True)
        self.other.write_text("Owner edit.\n")
        (self.bin / (rid + ".go")).touch()
        record = self.wait(rid)
        argv = json.loads(next(self.bin.glob("*.capture")).read_text())["argv"]
        self.assertEqual(argv[argv.index("-C") + 1], str(self.project))
        self.assertEqual(argv[argv.index("--sandbox") + 1], "workspace-write")
        self.assertIn("--ignore-user-config", argv)
        self.assertIn("sandbox_workspace_write.network_access=false", argv)
        for side in ("before", "after"):
            ref = "refs/redline/runs/%s/%s" % (rid, side)
            self.assertEqual(self.git("rev-parse", ref).decode().strip(), record[side])
            names = self.git("ls-tree", "--name-only", ref)
            self.assertNotIn(b"ignored.txt", names)
            self.assertIn(b"untracked.txt", names)
        self.assertEqual(self.git("show", record["before"] + ":other.md"), b"Unstaged.\n")
        self.assertEqual(self.git("show", record["after"] + ":other.md"), b"Owner edit.\n")
        f, = record["diff"]["files"]
        self.assertEqual((f["path"], f["added"], f["removed"]), ("article.md", 1, 1))
        self.assertEqual(record["diff"]["state"], "applied")
        self.assertEqual(page("queue")["items"][0]["run"]["change_state"], "applied")
        self.assertIn(rid, self.command("history"))
        self.assertEqual(json.loads(self.command("history", "--json")), review.api({"op":"history"})["runs"])
        self.assertIn("+We found thirteen items.", self.command("diff", rid))
        self.file.write_text(self.file.read_text().replace("Dirty", "Owner"))
        self.assertIn("undone", self.command("undo", rid))
        self.assertEqual(self.file.read_text(), self.body.replace("Dirty", "Owner") + "Uncommitted.\n")
        self.assertIn("redone", self.command("redo", rid))
        self.assertEqual(self.file.stat().st_mode & 0o777, 0o640)
        self.assertEqual(self.other.read_text(), "Owner edit.\n")
        self.assertEqual(initial, self.git_state())
        md = notes.path(item).read_text()
        for text in ('outcome: "applied"', "Changed the wording.", "article.md", "+1 -1", "Undo (undone)", "Redo (redone)"):
            self.assertIn(text, md)
        self.assertEqual(review.api(dict(op="run-diff", id=rid))["state"], "redone")
        self.assertEqual(self.wait(rid)["diff"]["files"][0]["diff"], f["diff"])

    def test_owner_edit_leaves_git_alone(self):
        initial = self.git_state()
        old = "Twelve " + "words " * 22 + "here."
        new = "Thirteen " + "words " * 22 + "there."
        self.file.write_text("Préface.\n\n" + old)
        edit = page("save", kind="edit", before=old, after=new)["change"]
        self.command("apply", str(edit["id"]))
        self.assertEqual(self.file.read_text(), "Préface.\n\n" + new)
        rid = store.get(self.db, edit["id"])["run"]["id"]
        self.command("undo", rid)
        self.assertEqual(self.file.read_text(), "Préface.\n\n" + old)
        self.assertEqual(initial, self.git_state())
        self.assertFalse(self.git("for-each-ref", "refs/redline/runs"))

    def test_invalid_report_preserves_real_edits_and_original_line_endings(self):
        (self.project / ".gitattributes").write_text("*.md text eol=lf\n")
        original = self.body.replace("\n", "\r\n").encode()
        self.file.write_bytes(original)
        self.mode.write_text("malformed")
        item = self.note("change")
        rid, = self.start(item)
        record = self.wait(rid, "Failed")
        self.assertIn("Invalid report", record["error"])
        self.assertEqual(store.get(self.db, item["id"])["state"], "saved")
        self.assertEqual(self.git("show", record["before"] + ":article.md"), original)
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(cli.main(["undo", rid]), 1)  # inherited agent session
        self.assertIn(b"thirteen", self.file.read_bytes())
        self.assertEqual(review.api(dict(op="undo-run", id=rid))["state"], "undone")
        self.assertEqual(self.file.read_bytes(), original)

    def test_mixed_and_page_boundary(self):
        item = self.note("change")
        rid, = self.start(item, pause=True, profile=CLAUDE)
        self.file.write_text(self.file.read_text() + "Owner.\n")
        (self.bin / (rid + ".go")).touch()
        diff = self.wait(rid)["diff"]
        self.assertEqual(diff["state"], "mixed")
        self.assertIn("+Owner.", diff["files"][0]["diff"])
        self.assertTrue(diff["files"][0]["evidence"])
        argv = json.loads(next(self.bin.glob("*.capture")).read_text())["argv"]
        self.assertEqual(argv[argv.index("--tools"):], ["--tools", "Read", "Edit", "--allowedTools", "Read", "Edit"])
        self.assertIn("--strict-mcp-config", argv)
        self.assertEqual(argv[argv.index("--permission-mode")+1], "dontAsk")
        for op in ("undo", "redo", "undo-run", "redo-run", "run-diff", "history", "dispatch", "apply", "apply-run"):
            with self.assertRaises(server.Refused):
                page(op, id=rid)
        with self.assertRaises(server.Refused):
            server.extension_edit(dict(op="undo-run", origin=ORIGIN, path="/test",
                                       id=item["id"], run_id=rid))
        with self.assertRaisesRegex(ValueError, "disabled"):
            review.api(dict(op="undo-run", id=rid))
        self.command("undo", rid, code=1)
        self.assertIn("Owner.", self.file.read_text())

    def test_merged_conflict_preflights_every_file_and_retries(self):
        a = self.note("change")
        b = page("save", kind="note", intent="change", before="Unstaged.", block={}, note="Revise.")["change"]
        rid, = self.start(a, dict(id=b["id"], revision=1), merge=True,
                          scripts=[[self.edit], [dict(path="other.md", old="Unstaged", new="Edited", report_only=True)]])
        self.assertEqual(len(self.wait(rid)["diff"]["files"]), 2)
        self.other.write_text("Mine.\n")
        conflict = review.api(dict(op="undo-run", id=rid))
        self.assertEqual(conflict["state"], "conflict")
        self.assertIn("<<<<<<< current", conflict["conflicts"][0]["hunks"])
        self.assertIn("Mine.", self.command("diff", rid))
        self.assertEqual(self.other.read_text(), "Mine.\n")
        self.assertIn("thirteen", self.file.read_text())
        self.other.write_text("Edited.\n")
        self.assertEqual(review.api(dict(op="undo-run", id=rid))["state"], "undone")
        self.assertEqual(self.other.read_text(), "Unstaged.\n")
        self.assertEqual(self.file.read_text(), self.body)
        self.assertEqual(review.api(dict(op="redo-run", id=rid))["state"], "redone")

    def test_serial_writers_and_independent_question(self):
        a = self.note("change")
        b = page("save", kind="note", intent="change", before="Another paragraph.", block={}, note="Revise.")["change"]
        first, second = self.start(a, dict(id=b["id"], revision=1), pause=True,
                                   scripts=[[self.edit], [dict(path="article.md", old="Another", new="Next")]])
        until(lambda: store.get(self.db, b["id"])["run"]["state"] == "Waiting for the run on note %d" % a["id"])
        question, = review.api(self.prepare(self.note()))["runs"]
        self.wait(question)
        self.assertFalse(list(self.bin.glob(second + "*.capture")))
        (self.bin / (first + ".go")).touch()
        first_record, second_record = self.wait(first), self.wait(second)
        self.assertEqual(self.git("show", first_record["after"] + ":article.md"),
                         self.git("show", second_record["before"] + ":article.md"))
        self.assertIn("Next paragraph.", self.file.read_text())

    def test_non_git_and_stale_passage_refused(self):
        self.file.write_text("Gone.")
        with self.assertRaisesRegex(ValueError, "Check the passage"):
            self.prepare(self.note("change"))
        (self.project / ".git").rename(self.project.parent / "moved")
        with self.assertRaisesRegex(ValueError, "Git project"):
            self.prepare(self.note("change"))
        self.wait(review.api(self.prepare(self.note()))["runs"][0])

    def test_cancel_captures_after_and_offers_undo(self):
        rid, = self.start(self.note("change"), pause=True)
        review.api(dict(op="cancel-run", id=rid))
        self.assertTrue(self.wait(rid, "Cancelled")["after"])
        self.assertIn("thirteen", self.file.read_text())
        self.assertEqual(review.api(dict(op="undo-run", id=rid))["state"], "undone")
        self.assertEqual(self.file.read_text(), self.body)

    def test_queued_writer_rechecks_passage_after_first_run(self):
        first, stale = self.start(self.note("change"), self.note("change"), scripts=[[self.edit], [self.edit]])
        self.wait(first)
        self.assertIn("Check the passage", self.wait(stale, "Failed")["error"])
        self.assertFalse(list(self.bin.glob(stale + "*.capture")))

    def test_interruption_with_real_edit_is_recovered_without_relaunch(self):
        # Simulate losing the helper after the process has written but before finalization.
        with patch.object(runner, "capture", return_value=None):
            rid, = self.start(self.note("change"), profile=CLAUDE)
            until(lambda: self.file.read_text() != self.body)
            self.stop()
        runner.recover(self.db)
        r = self.wait(rid, "Interrupted")
        self.assertTrue(r["before"] and r["after"])
        self.assertEqual(len(list(self.bin.glob("*.capture"))), 1)
        self.assertEqual(review.api(dict(op="undo-run", id=rid))["state"], "undone")
        self.assertEqual(self.file.read_text(), self.body)

    def test_generated_and_external_edits_are_visible_and_reversible(self):
        (self.project / "dist").mkdir()
        (self.project / "package.json").write_text("{}")  # what makes dist/ a built folder
        extras = ["dist/index.html", "../external.txt"]
        for name in extras:
            (self.project / name).write_text("Original.")
        edits = [self.edit] + [dict(path=name, old="Original", new="Changed", event_only=True) for name in extras]
        rid, = self.start(self.note("change"), scripts=[edits], profile=CLAUDE)
        self.wait(rid)
        entry = review.api(dict(op="run-diff", id=rid))
        self.assertIn("Outside the project", entry["warnings"])
        self.assertIn("Generated file", entry["warnings"])
        self.assertEqual(len(entry["files"]), 3)
        self.assertEqual(review.api(dict(op="undo-run", id=rid))["state"], "undone")
        for name in extras:
            self.assertEqual((self.project / name).read_text(), "Original.")

    def test_retention_prunes_refs_keeps_conflicts_and_whole_merged_runs(self):
        from redlinelib import editorial
        def edit(old, new, merged=False):
            a = page("save", kind="note", intent="change", before=self.file.read_text().splitlines()[0],
                     block={}, note="Revise.")["change"]
            items = [dict(id=a["id"], revision=1)]
            if merged:
                items.append(self.note())
            rid, = self.start(*items, merge=merged, scripts=[[dict(path="article.md", old=old, new=new)]])
            self.wait(rid)
            return rid
        oldest = edit("twelve", "thirteen")
        unresolved = edit("thirteen", "fourteen")
        newest = edit("fourteen", "fifteen", True)
        self.assertEqual(review.api(dict(op="undo-run", id=unresolved))["state"], "conflict")
        self.db.execute("UPDATE runs SET ended=1")
        with patch.object(editorial, "HISTORY_LIMIT", 1):
            # One note from the latest merged run straddles the boundary.
            self.db.execute("UPDATE changes SET updated=updated+100 WHERE id=4")
            editorial.trim(self.db)
            notes.sync(self.db)
        self.assertFalse((self.home / "runs" / oldest).exists())
        self.assertFalse(notes.path({"id": 1}).exists())
        self.assertFalse((self.home / "runs" / newest / "edits.jsonl").exists())
        refs = self.git("for-each-ref", "refs/redline/runs").decode()
        self.assertNotIn(oldest, refs)
        for rid in (newest, unresolved):
            self.assertIn(rid, refs)
            self.assertTrue((self.home / "runs" / rid / "run.json").exists())
        self.assertEqual([r["id"] for r in store.select(self.db)], [2,3,4])
