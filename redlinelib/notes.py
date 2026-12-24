"""The Markdown copy of a note. SQLite keeps the original."""

import fcntl
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import time

from . import store

INTENTS = ("question", "highlight", "change", "reword")


def path(c):
    folder = os.environ.get("REDLINE_NOTES") or os.path.join(store.HOME, "notes")
    return Path(folder).expanduser().absolute() / ("%06d.md" % c["id"])


def passage(c):
    # A note can refer to words the author has edited on the page.
    return c.get("after") or c["before"]


def anchor(c):
    """Old notes have a UTF-16 offset or just a quote. Leave ambiguous positions unknown."""
    body = passage(c)
    quote = c.get("quote") or body
    start = c.get("start")
    if start is None:
        at = c.get("at")
        if type(at) is int and 0 <= at <= 2 * len(body):
            prefix = body.encode("utf-16-le")[:2 * at].decode("utf-16-le", errors="ignore")
            if body.startswith(quote, len(prefix)):
                start = len(prefix)
        if start is None and quote in body and body.find(quote) == body.rfind(quote):
            start = body.index(quote)
    end = start + len(quote) if start is not None else None
    return {
        "scope": c.get("scope", "paragraph" if quote == body else "selection"),
        "normalization": "redline-text-1", "unit": "unicode-code-point", "exact": quote,
        "prefix": body[max(0, start - 64):start] if start is not None else "",
        "suffix": body[end:end + 64] if end is not None else "",
        "start": start, "end": end,
    }


def markdown(c):
    def date(t):
        return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t))

    block = c.get("block", {})
    fields = {
        "schema": "redline-note-1", "id": c["id"], "revision": c["revision"],
        "intent": c["intent"], "state": c["state"], "project": c["folder"],
        "page": (c.get("origin") or c["site"]) + c["path"], "title": c.get("title", ""),
        "language": c.get("lang", ""), "created": date(c["created"]), "updated": date(c["updated"]),
    }
    if c.get("outcome"):
        fields["outcome"] = c["outcome"]
    if c.get("run"):
        fields.update(run_id=c["run"]["id"], run_state=c["run"]["state"])
    if c.get("proposal"):
        fields["proposal_state"] = c["proposal"]["state"]
    location = anchor(c)
    if location["scope"] == "paragraph" and len(location["exact"]) > 4000:
        del location["exact"]
    location.update(block_kind=block.get("kind", "text"), heading=block.get("heading", ""),
                    occurrence=block.get("nth", 0), occurrences=block.get("same") or 1,
                    previous=block.get("prev", ""), next=block.get("next", ""))
    if c.get("depends_on"):
        fields["depends_on"] = c["depends_on"]
    lines = ["---"]
    for indent, values in (("", fields), ("  ", location)):
        if indent:
            lines.append("anchor:")
        for key, value in values.items():
            lines.append(indent + key + ": " + json.dumps(value, ensure_ascii=False))
    lines.extend(["---", "", "# Note %d" % c["id"]])

    def section(name, body):
        lines.extend(["", "## " + name, ""])
        lines.extend("> " + line for line in body.splitlines())

    if c.get("initial"):
        section("Original passage", c["initial"]["before"])
        if c["initial"].get("after"):
            section("Original wording on the page", c["initial"]["after"])
        section("Original quote", c["initial"]["anchor"]["exact"])
        section("Attached passage", c["before"])
    else:
        section("Original passage", c["before"])
    if c.get("after"):
        section("Your wording", c["after"])
    if location["scope"] == "selection":
        section("Selected words", location["exact"])
    if c["note"]:
        section("Author's note", c["note"])
    if c.get("reply"):
        section("Agent reply", c["reply"])
    if c.get("revised_passage"):
        section("Revised passage", c["revised_passage"])
    if c.get("proposal"):
        section("Suggested wording", c["proposal"]["text"])
    if c.get("why"):
        section("Reason", c["why"])
    lines.extend(["", "## History", "", "- %s — Saved." % date(c["created"])])
    if c["sent_at"]:
        lines.append("- %s — Sent." % date(c["sent_at"]))
    if c["seen_at"]:
        lines.append("- %s — Read by %s." % (date(c["seen_at"]), store.AGENTS.get(c["seen_by"], "the agent")))
    if c.get("outcome"):
        lines.append("- %s — %s." % (date(c["done_at"] or c["updated"]), c["outcome"].title()))
    elif c["state"] in ("dropped", "replaced"):
        lines.append("- %s — %s." % (date(c["updated"]), c["state"].title()))
    for ident, entry in c.get("edit_history", {}).items():
        lines.append("- %s — %s" % (ident, entry["state"] or "No file changes"))
        for f in entry["files"]:
            labels = f["warnings"] + (["mixed"] if f["mixed"] else [])
            lines.append("  - %s +%d -%d %s" % (json.dumps(f["path"], ensure_ascii=False),
                                                f["added"], f["removed"], ", ".join(labels)))
        for action in entry["actions"]:
            lines.append("  - %s — %s (%s)" % (date(action["time"]), action["action"].title(), action["state"]))
    return "\n".join(lines) + "\n"


def write(c):
    target = path(c)
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=target.parent, delete=False)
    try:
        with tmp:
            tmp.write(markdown(c))
            tmp.flush()
            os.fsync(tmp.fileno())
        os.replace(tmp.name, target)
    finally:
        Path(tmp.name).unlink(missing_ok=True)


def sync(db, ident=None):
    """A commit that changes updated makes the file stale, even if only the reply changed."""
    try:
        expired = []
        if ident is None:
            expired = [row[0] for row in db.execute(
                "SELECT id FROM note_files WHERE id NOT IN (SELECT id FROM changes)")]
            rows = db.execute("SELECT c.id FROM changes c LEFT JOIN note_files f ON c.id=f.id "
                              "WHERE c.kind='note' AND c.updated IS NOT f.updated "
                              "AND json_extract(c.data, '$.agent_started') IS NULL")
            pending = [row[0] for row in rows]
        else:
            pending = [ident]
        if not pending and not expired:
            return
        fd = os.open(os.path.join(store.HOME, "notes.lock"), os.O_CREAT | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            # A committed deletion leaves the file receipt until cleanup succeeds.
            for key in expired:
                target = path({"id": key})
                if target.is_file() and not target.is_symlink():
                    header = ('---\nschema: "redline-note-1"\nid: %d\n' % key).encode()
                    with target.open("rb") as source:
                        generated = source.read(len(header)) == header
                    if generated:
                        target.unlink(missing_ok=True)
                db.execute("DELETE FROM note_files WHERE id=?", (key,))
            for key in pending:
                c = store.get(db, key)
                if c and c["kind"] == "note":
                    write(c)
                    db.execute("INSERT OR REPLACE INTO note_files VALUES(?,?,?)",
                               (key, c["revision"], c["updated"]))
    except (OSError, sqlite3.Error) as exc:
        # The note is already safe. Retry after the next write or helper restart.
        if ident is not None:
            raise ValueError("Could not write the Markdown copy: %s" % exc) from exc
        print("redline: could not refresh notes: %s" % exc, file=sys.stderr)
