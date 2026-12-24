"""Owner-only run history and three-way reversal of verified text edits."""

from contextlib import closing
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

from . import editorial, notes, snapshots, store

OVERLAP = "Another edit overlaps this change. Review the conflict. No files were written."
CHANGED = "The file or its permissions changed. Check it before trying again."
BUSY = "An edit is in progress. Try again when it finishes."
INTERRUPTED = "The operation stopped during writing. Check the files before retrying."


def directory(ident):
    return Path(store.HOME).absolute() / "runs" / ident


def listing(db):
    result = []
    for row in db.execute("SELECT r.*,d.state AS change_state FROM runs r LEFT JOIN run_diffs d ON r.id=d.run_id "
                          "WHERE ended IS NOT NULL ORDER BY ended DESC, r.rowid DESC"):
        d = json.loads(row["details"])
        result.append(dict(id=row["id"], started=row["started"], ended=row["ended"], profile=d["profile"],
                           folder=d["folder"], items=d["items"], run_state=row["state"], error=d["error"],
                           state=row["change_state"], files=d.get("stats", []), warnings=d.get("warnings", [])))
    return result


def detail(db, ident):
    row = db.execute("SELECT * FROM runs WHERE id=? AND ended IS NOT NULL", (ident,)).fetchone()
    if not row:
        raise ValueError("Choose a finished run from History.")
    diff = db.execute("SELECT data FROM run_diffs WHERE run_id=?", (ident,)).fetchone()
    entry = json.loads(row["details"])
    entry.update(id=ident, started=row["started"], ended=row["ended"], run_state=row["state"],
                 results=[json.loads(r[0]) for r in db.execute(
                     "SELECT result FROM run_items WHERE run_id=? AND result IS NOT NULL ORDER BY rowid", (ident,))])
    entry.update(json.loads(diff[0]) if diff else dict(state=None, files=[], actions=[], conflicts=[]))
    return entry


def save(db, ident, diff):
    db.execute("INSERT OR REPLACE INTO run_diffs VALUES(?,?,?)", (ident, diff["state"], json.dumps(diff)))
    # Notes can be tried again. Keep the log for an earlier attempt even after a later run.
    files = [{k: f[k] for k in ("path", "added", "removed", "mixed", "warnings")} for f in diff["files"]]
    for row in db.execute("SELECT note FROM run_items WHERE run_id=?", (ident,)):
        c = store.get(db, row[0])
        if not c:
            continue
        log = c.get("edit_history", {})
        log[ident] = dict(state=diff["state"], files=files, actions=diff["actions"])
        update = dict(edit_history=log)
        columns = {}
        if (c.get("run") or {}).get("id") == ident:
            update["run"] = dict(c["run"], change_state=diff["state"])
            if c["run"]["provider"] == "owner" and diff["state"] in ("undone", "redone"):
                undo = diff["state"] == "undone"
                editorial.applied(db, c, -1 if undo else 1)
                # told: an agent had read it before the author applied it, and does not know that it is out of the file again
                update.update(by="" if undo else "owner", told=undo and bool(c["seen_by"]))
                columns = dict(state="undone" if undo else "applied", done_at=None if undo else time.time(),
                               seen_at=None if undo else time.time(), confirmed_at=None, sent_at=None)
        store.update(db, c["id"], update, **columns)


def record(db, ident, partial=None):
    """Refresh the durable owner copy from SQLite, including after a CLI operation."""
    from .server import write_private
    row = dict(db.execute("SELECT * FROM runs WHERE id=?", (ident,)).fetchone())
    row.update(json.loads(row.pop("details")))
    if row["state"] == "Done":
        row["results"] = [json.loads(r[0]) for r in db.execute(
            "SELECT result FROM run_items WHERE run_id=? ORDER BY rowid", (ident,))]
    if partial:
        row["partial_results"] = partial
    diff = db.execute("SELECT data FROM run_diffs WHERE run_id=?", (ident,)).fetchone()
    if diff:
        row["diff"] = json.loads(diff[0])
    path = directory(ident)
    path.parent.mkdir(mode=0o700, exist_ok=True)
    path.mkdir(mode=0o700, exist_ok=True)
    write_private(str(path / "run.json"), json.dumps(row, ensure_ascii=False, indent=2) + "\n")


def merge(current, base, other):
    if current == base:
        return other, None
    with tempfile.TemporaryDirectory() as tmp:
        names = ["current", "base", "requested"]
        for name, body in zip(names, (current, base, other)):
            Path(tmp, name).write_bytes(body)
        result = subprocess.run(["git", "merge-file", "-p", "--diff3", *names], cwd=tmp, capture_output=True)
        if result.returncode == 0:
            return result.stdout, None
        if not 0 < result.returncode <= 127:
            raise ValueError(CHANGED)
        return None, result.stdout.decode("utf-8", "replace")


def page_reversal(db, entry, action, current):
    """Git sees adjacent paragraphs as one hunk. Replay only this click's
    verified ranges when they still account for every byte in the file."""
    from .direct import patched
    first = entry["page_base"]
    original = directory(first) / "before"
    if not original.is_file():
        return None
    raw = original.read_bytes().decode()
    others = []
    for row in db.execute("SELECT id,details,d.state FROM runs r JOIN run_diffs d ON r.id=d.run_id "
                          "WHERE json_extract(details,'$.page_base')=?", (first,)):
        if row["id"] != entry["id"] and row["state"] in ("applied", "redone"):
            others.extend(json.loads(row["details"])["ranges"])
    without = patched(raw, others).encode()
    with_edit = patched(raw, others + entry["ranges"]).encode()
    base, desired = (with_edit, without) if action == "undo" else (without, with_edit)
    return desired if current == base else None


def preflight(db, entry, action):
    changes, conflicts = [], []
    for item in entry["files"]:
        path = Path(os.path.abspath(os.path.join(entry["folder"], item["path"])))
        try:
            current, mode = snapshots.live(path)
            if current is None or b"\0" in current or mode != item["mode"]:
                raise ValueError(CHANGED)
            current.decode()
            if entry.get("mode") == "direct":
                before, after = ((directory(entry["id"]) / side).read_bytes() for side in ("before", "after"))
            elif "external" in item:
                before, after = (v.encode() for v in item["external"])
            else:
                root = entry["root"]
                rel = os.path.relpath(path, root)
                before, _ = snapshots.blob(root, entry["before"], rel)
                after, _ = snapshots.blob(root, entry["after"], rel)
                if before is None or after is None:
                    raise ValueError(CHANGED)
            base, desired = (after, before) if action == "undo" else (before, after)
            body = page_reversal(db, entry, action, current) if entry.get("page_base") else None
            if body is None:
                body, hunks = merge(current, base, desired)
            else:
                hunks = None
            if hunks:
                conflicts.append(dict(path=item["path"], reason=OVERLAP, hunks=hunks))
            else:
                changes.append((path, current, mode, body))
        except (ValueError, OSError, RuntimeError):
            conflicts.append(dict(path=item["path"], reason=CHANGED, hunks=""))
    return changes, conflicts


def replace(path, current, mode, body):
    tmp = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    try:
        with tmp:
            tmp.write(body)
            os.fchmod(tmp.fileno(), mode)
        if snapshots.live(path) != (current, mode):
            raise ValueError(CHANGED)
        os.replace(tmp.name, path)
        if snapshots.live(path) != (body, mode):
            raise ValueError(CHANGED)
    finally:
        Path(tmp.name).unlink(missing_ok=True)


def writer(db, root):
    if db.execute("SELECT 1 FROM runs WHERE ended IS NULL AND json_extract(details,'$.root')=?", (root,)).fetchone():
        raise ValueError(BUSY)
    lock = snapshots.lock(root)
    if not lock:
        raise ValueError(BUSY)
    return closing(lock)


def reverse(db, ident, action):
    from .server import write_private
    root = detail(db, ident).get("root")
    if not root or action not in ("undo", "redo"):
        raise ValueError("There is no edit to reverse.")
    with writer(db, root):
        entry = detail(db, ident)
        if entry["state"] == "mixed":
            raise ValueError(snapshots.MIXED)
        allowed = {"applied": "undo", "redone": "undo", "undone": "redo", "conflict": entry.get("retry")}
        if allowed.get(entry["state"]) != action or not entry["files"]:
            raise ValueError("This action is unavailable. Check History.")
        diff = {k: entry[k] for k in ("files", "actions")}
        changes, conflicts = preflight(db, entry, action)
        recovery = directory(ident) / "recovery.json"
        if not conflicts:
            # Commit a recoverable state before the first replacement. A crash never
            # advertises a partial undo as a completed one or resumes writes at startup.
            pending = dict(diff, state="conflict", retry=action,
                           conflicts=[dict(path="", reason=INTERRUPTED, hunks="")])
            if not recovery.exists():
                write_private(str(recovery), json.dumps([dict(path=str(p), mode=m, text=c.decode())
                                                         for p, c, m, _ in changes]))
            with db:
                db.execute("BEGIN IMMEDIATE")
                save(db, ident, pending)
            written = []
            record(db, ident)
            try:
                for path, current, mode, body in changes:
                    if current != body:
                        replace(path, current, mode, body)
                        written.append(str(path))
            except (ValueError, OSError, RuntimeError):
                conflicts.append(dict(path=str(path), reason=INTERRUPTED, hunks="", written=written))
        state = "conflict" if conflicts else "undone" if action == "undo" else "redone"
        diff.update(state=state, conflicts=conflicts, retry=action if conflicts else None)
        diff["actions"].append(dict(action=action, state=state, time=time.time()))
        with db:
            db.execute("BEGIN IMMEDIATE")
            save(db, ident, diff)
        if not conflicts:
            recovery.unlink(missing_ok=True)
        record(db, ident)
        notes.sync(db)
        return detail(db, ident)


def trim(db):
    """Called after the note cutoff. Never prune an attempt with a retained note."""
    import shutil
    for row in db.execute("SELECT id,details FROM runs WHERE ended IS NOT NULL AND NOT EXISTS "
                          "(SELECT 1 FROM run_items i JOIN changes c ON c.id=i.note WHERE i.run_id=runs.id)").fetchall():
        ident = row["id"]
        details = json.loads(row["details"])
        root = details.get("root")
        try:
            if root and details.get("mode") != "direct":
                snapshots.prune(root, ident)
            if directory(ident).is_dir():
                shutil.rmtree(directory(ident))
        except (OSError, ValueError):
            continue  # An offline project can be retried on the next maintenance pass.
        db.execute("DELETE FROM run_diffs WHERE run_id=?", (ident,))
        db.execute("DELETE FROM run_items WHERE run_id=?", (ident,))
        db.execute("DELETE FROM runs WHERE id=?", (ident,))
    for row in db.execute("SELECT id FROM runs WHERE ended<?", (time.time() - 30 * 86400,)):
        for path in directory(row["id"]).glob("*"):
            if path.suffix in (".log", ".jsonl"):
                path.unlink(missing_ok=True)
