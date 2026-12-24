"""Author-confirmed agent runs. SQLite owns reservations and the final outcome."""

from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import threading
import time
import uuid

from . import adapters, agents, commands, editorial, history, notes, prompts, snapshots, store

CHANGED = "The selection changed. Review the notes again."
WAITING = "Waiting for the run on note "


class Job:
    def __init__(self, ident, profile, folder, items):
        self.id, self.profile, self.folder, self.items = ident, profile, folder, items
        self.directory = history.directory(ident)
        self.editing = any(item["intent"] == "change" for item in items)
        self.root = self.before = self.after = self.diff = None
        self.targets = {}
        self.touched = []
        self.output = self.directory / "last-message.json"
        self.events = adapters.PROVIDERS[profile["provider"]]()
        if self.editing:
            self.events.journal = self.directory / "edits.jsonl"
        self.argv = self.events.argv(profile, folder, self.output, self.editing)
        self.exit_code = None
        self.partial = None

    def details(self, error=None):
        d = dict(profile=self.profile, folder=self.folder, items=self.items, mode="read-only", error=error,
                 session=self.events.session, usage=self.events.usage, exit_code=self.exit_code)
        if self.editing:
            files = (self.diff or {}).get("files", [])
            d.update(mode="edit", root=self.root, targets=self.targets, before=self.before, after=self.after,
                     touched_files=self.touched, warnings=sorted({w for f in files for w in f["warnings"]}),
                     stats=[dict(path=f["path"], added=f["added"], removed=f["removed"]) for f in files])
        return d


def plan(db, rows, agent_id, merge, request_id=None):
    """No launches, reservations or output files. Dry runs use this exact path."""
    from .cli import Sources, markup
    if not rows or len({c["id"] for c in rows}) != len(rows) or type(merge) is not bool:
        raise ValueError(CHANGED)
    if merge and len(rows) > 20:
        raise ValueError("Choose at most 20 notes. Split this selection by page.")
    folder = rows[0]["folder"]
    if (not os.path.isabs(folder) or os.path.realpath(folder) != folder or store.broad(folder)
            or not os.path.isdir(folder) or any(c["folder"] != folder for c in rows)):
        raise ValueError("Choose notes from one known project. Use redline map for an unknown folder.")
    for c in rows:
        if c["state"] != "saved" or c["intent"] not in notes.INTENTS:
            raise ValueError(CHANGED)
        if store.mapped(db, c["site"], c["path"]) not in (None, folder):
            raise ValueError(CHANGED)
    config = agents.load()
    if agent_id is None:
        agent_id = config["default"]
    profile = next((p for p in config["profiles"] if p["id"] == agent_id), None)
    if not profile:
        raise ValueError("Choose a Claude Code or Codex profile.")
    rules, sources = commands.approved_rules(db), Sources()
    jobs = []
    request_id = request_id or uuid.uuid4().hex
    for i, group in enumerate([rows] if merge else [[c] for c in rows]):
        items = [dict(id=c["id"], revision=c["revision"], intent=c["intent"]) for c in group]
        job = Job("run-%s-%d" % (request_id, i), profile, folder, items)
        if not job.argv[0]:
            raise ValueError("Could not find %s on the helper's PATH. Install it or choose another profile."
                             % profile["provider"])
        if job.editing:
            job.root = snapshots.project(folder)
            job.targets = snapshots.verify(group, sources)
            for item, c in zip(items, group):
                item.update(note=c["note"], quote=c.get("quote") or notes.passage(c))
        job.prompt = prompts.render(group, rules, sources, markup, merge, job.id)
        jobs.append(job)
    return jobs


def selection(db, items):
    from .cli import get_note
    if not isinstance(items, list) or not items:
        raise ValueError(CHANGED)
    rows = []
    for item in items:
        if (not isinstance(item, dict) or set(item) != {"id", "revision"}
                or any(type(v) is not int or not 0 < v < 2**63 for v in item.values())):
            raise ValueError(CHANGED)
        c = get_note(db, item["id"])
        if c["revision"] != item["revision"] or c["state"] != "saved":
            raise ValueError(CHANGED)
        rows.append(c)
    return rows


def summary(row, d):
    return dict(id=row["id"], state=row["state"], provider=d["profile"]["provider"],
                error=d["error"], usage=d["usage"], warning=bool(d.get("warnings")))


def overview(db):
    rows = store.select(db, "kind='note' AND state='saved'", tail="ORDER BY id DESC")
    return {"agents": agents.load(), "items": [
        dict(id=c["id"], revision=c["revision"], intent=c["intent"], note=c["note"], path=c["path"],
             folder=c["folder"], quote=c.get("quote") or notes.passage(c))
        for c in rows if not c.get("agent_started")]}


def status(db):
    runs = []
    for row in db.execute("SELECT * FROM runs WHERE ended IS NULL OR id IN "
                          "(SELECT id FROM runs ORDER BY started DESC LIMIT 20) ORDER BY started DESC"):
        d = json.loads(row["details"])
        runs.append(dict(summary(row, d), profile=d["profile"], items=d["items"],
                         ended=row["ended"], warnings=d.get("warnings", [])))
    return {"runs": runs}


def existing_runs(db, rid):
    return [r[0] for r in db.execute("SELECT id FROM runs WHERE request_id=? ORDER BY rowid", (rid,))]


def review_run(db, msg):
    """Only /review-api can get a plan and then confirm that same selection and profile."""
    confirm = msg["op"] == "dispatch"
    fields = {"op", "agent_id", "items", "merge"}
    if confirm:
        fields.update(("confirmed", "request_id", "fingerprint"))
    if set(msg) != fields or not isinstance(msg["agent_id"], str):
        raise ValueError(CHANGED)
    rid = uuid.uuid4().hex
    if confirm:
        rid = msg["request_id"]
        if (msg["confirmed"] is not True or not isinstance(rid, str) or len(rid) != 32
                or any(c not in "0123456789abcdef" for c in rid)):
            raise ValueError("Confirm the run in the Writing desk.")
    # Read the request and its selection from one snapshot. A concurrent retry
    # sees either saved notes or the original receipt, including after completion.
    with db:
        db.execute("BEGIN")
        if confirm:
            existing = existing_runs(db, rid)
            if existing:
                return {"runs": existing}
        rows = selection(db, msg["items"])
    jobs = plan(db, rows, msg["agent_id"], msg["merge"], rid)
    first = jobs[0]
    fingerprint = hashlib.sha256(json.dumps([first.profile, [(j.argv, j.prompt) for j in jobs]]).encode()).hexdigest()
    if not confirm:
        return dict(profile=first.profile, folder=first.folder, count=len(jobs), editing=sum(j.editing for j in jobs),
                    characters=sum(len(j.prompt) for j in jobs), request_id=rid, fingerprint=fingerprint)
    if msg["fingerprint"] != fingerprint:
        raise ValueError(CHANGED)
    with db:
        db.execute("BEGIN IMMEDIATE")
        existing = existing_runs(db, rid)
        if existing:
            return {"runs": existing}
        # Prompt construction can inspect a whole project. Keep it outside this writer transaction.
        current = selection(db, msg["items"])
        if any(c["folder"] != first.folder for c in current):
            raise ValueError(CHANGED)
        for job in jobs:
            db.execute("INSERT INTO runs(id,request_id,state,started,details) VALUES(?,?,'Starting',?,?)",
                       (job.id, rid, time.time(), json.dumps(job.details())))
            for item in job.items:
                db.execute("INSERT INTO run_items(run_id,note,revision) VALUES(?,?,?)",
                           (job.id, item["id"], item["revision"]))
            reflect(db, job.id)
    for job in jobs:
        threading.Thread(target=work, args=(job,), daemon=True, name=job.id).start()
    return {"runs": [j.id for j in jobs]}


def reflect(db, ident):
    """Keep the page snapshot small. No session IDs, private paths or provider messages."""
    row = db.execute("SELECT * FROM runs WHERE id=?", (ident,)).fetchone()
    details = json.loads(row["details"])
    run = summary(row, details)
    for item in details["items"]:
        c = store.get(db, item["id"])
        if not c or c["revision"] != item["revision"]:
            continue
        if c["state"] == "saved" or (c["state"] == "assigned" and c["run"]["id"] == ident):
            store.update(db, c["id"], {"run": run}, state="assigned" if not row["ended"] else "saved")


def cancel(db, ident):
    if not isinstance(ident, str) or not db.execute(
            "UPDATE runs SET cancel=1 WHERE id=? AND ended IS NULL", (ident,)).rowcount:
        raise ValueError("This run has already stopped.")
    return {"ok": True}


def validate(job, raw):
    def unique(pairs):
        if len(dict(pairs)) != len(pairs):
            raise adapters.Failure(adapters.INVALID)
        return dict(pairs)

    try:
        report = json.loads(raw, object_pairs_hook=unique)
        json.dumps(report, ensure_ascii=False).encode()
    except (ValueError, TypeError, RecursionError):
        raise adapters.Failure(adapters.INVALID) from None
    fields = {"run_id", "touched_files", "results"}
    if job.editing:
        fields.add("edits")
    if (not isinstance(report, dict) or set(report) != fields or report["run_id"] != job.id
            or not isinstance(report["results"], list) or not isinstance(report["touched_files"], list)
            or not all(isinstance(p, str) and p and "\0" not in p for p in report["touched_files"])):
        raise adapters.Failure(adapters.INVALID)
    if job.editing:
        job.touched = report["touched_files"]
        if not isinstance(report["edits"], list):
            raise adapters.Failure(adapters.INVALID)
        for edit in report["edits"]:
            if (not isinstance(edit, dict) or set(edit) != {"path", "old", "new"}
                    or not all(isinstance(s, str) and "\0" not in s for s in edit.values())
                    or edit["path"] not in job.touched or not edit["old"]):
                raise adapters.Failure(adapters.INVALID)
            job.events.edit(edit["path"], edit["old"], edit["new"], source="report")
    elif report["touched_files"]:
        raise adapters.Failure(adapters.INVALID)
    expected = {item["id"]: item for item in job.items}
    for result in report["results"]:
        if (not isinstance(result, dict) or set(result) != {
                "id", "revision", "outcome", "message", "file", "revised_passage", "suggestion", "checks"}
                or type(result["id"]) is not int or type(result["revision"]) is not int):
            raise adapters.Failure(adapters.INVALID)
        item = expected.pop(result["id"], None)
        message, suggestion, source = result["message"], result["suggestion"], result["file"]
        applied = result["outcome"] == "applied"
        revised = result["revised_passage"]
        if (not item or result["revision"] != item["revision"]
                or result["outcome"] not in ("applied" if item["intent"] == "change" else "answered", "skipped")
                or not isinstance(message, str) or not message.strip() or len(message) > 4000
                or applied and (not isinstance(revised, str) or len(revised) > 20000 or source not in job.touched
                                or source != job.targets[str(item["id"])])
                or not applied and revised is not None
                or source is not None and (not isinstance(source, str) or Path(source).is_absolute() or ".." in Path(source).parts)
                or not isinstance(result["checks"], list) or not all(isinstance(s, str) for s in result["checks"])):
            raise adapters.Failure(adapters.INVALID)
        if item["intent"] == "reword" and result["outcome"] == "answered":
            if not isinstance(suggestion, str) or not suggestion.strip() or len(suggestion) > 20000:
                raise adapters.Failure(adapters.INVALID)
        elif suggestion is not None:
            raise adapters.Failure(adapters.INVALID)
    if expected:
        raise adapters.Failure(adapters.INVALID)
    return report["results"]


def finish(db, job, state, error=None, results=None):
    with db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT * FROM runs WHERE id=?", (job.id,)).fetchone()
        if row["ended"]:
            return
        if row["cancel"] and state != "Interrupted":
            state, error, results = "Cancelled", error if error == snapshots.SNAPSHOT else None, None
        for item in job.items:
            c = store.get(db, item["id"])
            if (not c or c["state"] != "assigned" or c["revision"] != item["revision"]
                    or c["run"]["id"] != job.id):
                state, error, results = "Failed", CHANGED, None
                break
        db.execute("UPDATE runs SET state=?,ended=?,details=? WHERE id=?",
                   (state, time.time(), json.dumps(job.details(error)), job.id))
        reflect(db, job.id)
        if job.diff:
            history.save(db, job.id, job.diff)
        for result in results or []:
            ident, provider = result["id"], job.profile["provider"]
            db.execute("UPDATE run_items SET result=? WHERE run_id=? AND note=?",
                       (json.dumps(result), job.id, ident))
            if result["outcome"] == "applied":
                store.update(db, ident, {"reply": result["message"], "by": provider,
                                         "revised_passage": result["revised_passage"]},
                             state="applied", done_at=time.time(), seen_at=time.time(), seen_by=provider)
            elif result["outcome"] == "skipped":
                editorial.skip(db, store.get(db, ident), result["message"], provider)
            else:
                # The existing reply path expects a sent note. This transition is private to the transaction.
                store.update(db, ident, state="sent")
                editorial.respond(db, ident, result["message"], result["suggestion"],
                                  close=result["suggestion"] is None, provider=provider)
    notes.sync(db)
    history.record(db, job.id, job.partial)


def acquire(db, job, progress, cancelled):
    """SQLite insertion order is the queue, including jobs from a single confirmation."""
    last = None
    while not cancelled():
        row = db.execute("SELECT json_extract(details,'$.items[0].id') FROM runs WHERE ended IS NULL "
                         "AND rowid < (SELECT rowid FROM runs WHERE id=?) AND json_extract(details,'$.root')=? "
                         "ORDER BY rowid LIMIT 1", (job.id, job.root)).fetchone()
        if not row:
            lock = snapshots.lock(job.root)
            if lock:
                return lock
        state = WAITING + str(row[0]) if row else "Waiting for History"
        if state != last:
            progress(state, None)
            last = state
        time.sleep(.1)


def capture(db, job, state, error=None, results=None):
    if job.before:
        try:
            job.after = job.after or snapshots.snapshot(job, "after")
            job.diff = snapshots.collect(job)
            paths = {f["path"] for f in job.diff["files"]}
            applied = {r["file"] for r in results or [] if r["outcome"] == "applied"}
            if results and (not applied.issubset(paths) or paths and not applied):
                state, error, results = "Failed", adapters.INVALID, None
        except (ValueError, OSError):
            state, error, results = "Failed", snapshots.SNAPSHOT, None
    finish(db, job, state, error, results)


def work(job):
    with closing(store.connect()) as db:
        def progress(state, pid):
            with db:
                db.execute("BEGIN IMMEDIATE")
                db.execute("UPDATE runs SET state=?,pid=?,details=? WHERE id=? AND ended IS NULL",
                           (state, pid, json.dumps(job.details()), job.id))
                reflect(db, job.id)
            history.record(db, job.id)

        def cancelled():
            return db.execute("SELECT cancel OR ended IS NOT NULL FROM runs WHERE id=?", (job.id,)).fetchone()[0]

        lock = None
        state, error, results = "Done", None, None
        try:
            history.record(db, job.id)
            if job.editing:
                from .cli import Sources
                lock = acquire(db, job, progress, cancelled)
                if not lock:
                    raise adapters.Failure("Cancelled")
                rows = [store.get(db, i["id"]) for i in job.items]
                if (snapshots.project(job.folder) != job.root or snapshots.verify(rows, Sources()) != job.targets
                        or any(store.mapped(db, c["site"], c["path"]) not in (None, job.folder) for c in rows)):
                    raise adapters.Failure(CHANGED)
                job.before = snapshots.snapshot(job, "before")
                progress("Starting", None)
            if cancelled():
                raise adapters.Failure("Cancelled")
            if job.profile["provider"] == "codex":
                job.output.touch(mode=0o600)
            results = validate(job, adapters.execute(job, progress, cancelled))
        except adapters.Failure as exc:
            # A provider may have delivered the last message but stalled on exit.
            # Retain only a validated result for inspection, never publish it as an answer.
            if str(exc) == adapters.TIMEOUT or job.editing and str(exc) == "Cancelled":
                try:
                    job.partial = validate(job, job.events.report(job.output))
                except adapters.Failure:
                    pass
            state, error = "Failed", str(exc)
        except ValueError as exc:
            state, error = "Failed", str(exc) if str(exc) in (
                snapshots.NO_GIT, snapshots.UNVERIFIED, snapshots.SNAPSHOT) else adapters.FAILED
        except OSError:
            state, error = "Failed", "Could not start the CLI or access its run folder."
        except Exception:
            state, error = "Failed", adapters.FAILED
        finally:
            try:
                capture(db, job, state, error, results)
            finally:
                if lock:
                    lock.close()
                job.output.unlink(missing_ok=True)


def recover(db):
    """Called once under the helper lock. A PID alone is never permission to signal a process."""
    from .server import argv_of
    for row in db.execute("SELECT * FROM runs WHERE ended IS NULL").fetchall():
        d = json.loads(row["details"])
        job = Job(row["id"], d["profile"], d["folder"], d["items"])
        job.events.session, job.events.usage = d["session"], d["usage"]
        pid = row["pid"]
        if pid and argv_of(pid) == job.argv:
            try:
                if os.getpgid(pid) == pid:
                    adapters.stop_group(pid)
            except (ProcessLookupError, PermissionError):
                # The previous group can disappear between the identity check and the signal.
                pass
        if job.editing:
            job.root, job.targets = d["root"], d["targets"]
            job.before, job.after = d["before"], d["after"]
            job.events.resume()
            if job.before:
                # A crash can land after update-ref but before the final SQLite commit.
                try:
                    job.after = snapshots.git(job.root, "rev-parse", "--verify",
                                              snapshots.ref(job.id, "after")).strip().decode()
                except ValueError:
                    pass
                if job.output.exists() and not any(e["source"] == "report" for e in job.events.edits):
                    try:
                        job.partial = validate(job, job.events.report(job.output))
                    except adapters.Failure:
                        pass
        capture(db, job, "Interrupted")
        job.output.unlink(missing_ok=True)
