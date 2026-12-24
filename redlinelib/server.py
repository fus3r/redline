"""The helper: keeps the changes for the pages, on 127.0.0.1 only.

Two ways in, both closed to other websites:
- /api on the helper's port, for the Chrome extension's background worker. It needs the key in ~/.agents/redline/key,
  which the helper copies to extension/connection.json while it runs. The page never sees it.
- `redline open`: a proxy with a port of its own for each site, so that every path of the site keeps working. It adds
  the client to the HTML pages and takes calls from its own pages only, with a key that arrives in the address.
Keys are new at each start: another account of this computer can listen on a port that the helper has left.
No answer ever carries a CORS header, and the Host is checked, so a foreign page can neither call nor read.
"""
import base64
import fcntl
import gzip
import hashlib
import hmac
import http.client
import json
import os
import re
import secrets
import select
import signal
import socket
import socketserver
import sqlite3
import subprocess
import sys
import threading
import time
from contextlib import closing, suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urljoin, urlsplit

from . import agents, direct, editorial, notes, reader, review, store

PROC = Path("/proc")
CODE = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
EXTENSION = os.environ.get("REDLINE_EXTENSION") or os.path.join(CODE, "extension")   # the tests use a copy
PORT = int(os.environ.get("REDLINE_PORT", "47410"))                       # the helper; the sites opened with `redline open` take the next free ones
STATE = os.path.join(store.HOME, "helper.json")
LOCK = os.path.join(store.HOME, "helper.lock")
KEY = os.path.join(store.HOME, "key")
MAX_BODY = 2_000_000
HOP = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding",
       "upgrade", "proxy-connection"}


def write_private(path, text):
    store.atomic_write(path, text.encode())


def secret():
    """The key of the helper that runs now."""
    with open(KEY, encoding="utf-8") as f:
        return f.read().strip()


def extension_origin():
    """chrome-extension://<id>, fixed by the public key in the manifest."""
    try:
        with open(os.path.join(EXTENSION, "manifest.json"), encoding="utf-8") as f:
            der = base64.b64decode(json.load(f)["key"])
    except (OSError, KeyError, ValueError):
        return None
    return "chrome-extension://" + "".join(chr(97 + int(c, 16)) for c in hashlib.sha256(der).hexdigest()[:32])


# ---------------------------------------------------------------- from a page to its folder

def output(*argv):
    try:
        return subprocess.run(argv, capture_output=True, text=True, timeout=4).stdout
    except (OSError, subprocess.SubprocessError):
        return ""


def argv_of(pid):
    """The exact arguments of a process (ps would lose the spaces inside folder names)."""
    try:
        if sys.platform.startswith("linux"):
            raw = (PROC / str(pid) / "cmdline").read_bytes()
            return [os.fsdecode(arg) for arg in raw.removesuffix(b"\0").split(b"\0")] if raw else []
        import ctypes
        libc, size = ctypes.CDLL(None), ctypes.c_size_t(0)
        mib = (ctypes.c_int * 3)(1, 49, pid)                    # CTL_KERN, KERN_PROCARGS2
        if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) or not size.value:
            return []
        buf = ctypes.create_string_buffer(size.value)
        if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0):
            return []
        raw = buf.raw[:size.value]
        count = int.from_bytes(raw[:4], sys.byteorder)
        rest = raw[4:]
        rest = rest[rest.index(b"\0"):].lstrip(b"\0")           # skip the path of the program
        return [a.decode("utf-8", "replace") for a in rest.split(b"\0")[:count]]
    except (OSError, ValueError, AttributeError):
        return []


def project_root(folder):
    marks = ("package.json", "pyproject.toml", "mkdocs.yml", "_config.yml", "hugo.toml", "requirements.txt",
             "Cargo.toml", "AGENTS.md", "CLAUDE.md")
    path = folder
    while path and not store.broad(path):
        if os.path.exists(os.path.join(path, ".git")) or any(os.path.exists(os.path.join(path, m)) for m in marks):
            return path
        path = os.path.dirname(path)
    return folder


def linux_listeners(port):
    sockets = set()
    for name in ("tcp", "tcp6"):
        try:
            with (PROC / "net" / name).open() as table:
                for line in table:
                    fields = line.split()
                    if len(fields) >= 10 and fields[3] == "0A" and fields[1].endswith(":%04X" % port):
                        sockets.add("socket:[%s]" % fields[9])
        except OSError:
            continue
    if not sockets:
        return
    for process in PROC.iterdir():
        if not process.name.isdecimal():
            continue
        try:
            for fd in (process / "fd").iterdir():
                try:
                    target = os.readlink(fd)
                except OSError:  # Descriptors can close during the scan.
                    continue
                if target in sockets:
                    yield int(process.name), os.readlink(process / "cwd")
                    break
        except OSError:  # Other users' processes and processes that have exited.
            continue


def mac_listeners(port):
    pids = [int(x[1:]) for x in output("/usr/sbin/lsof", "-nP", "-iTCP:%d" % port, "-sTCP:LISTEN", "-Fp").split() if x[0] == "p"]
    for pid in pids:
        found = re.search(r"^n(/.*)$", output("/usr/sbin/lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"), re.M)
        yield pid, found.group(1) if found else "/"


def served_by(port):
    """(folder the server shows, folder it was started in) for a local port.

    (None, None) when nothing says it, or when programs of two projects share the port, one on 127.0.0.1 and one on [::1]."""
    listeners = linux_listeners if sys.platform.startswith("linux") else mac_listeners
    found = {}
    for pid, cwd in listeners(port):
        args = argv_of(pid)[1:]
        folders, near = [], None
        for i, arg in enumerate(args):
            value = arg.split("=", 1)[1] if arg.startswith("--") and "=" in arg else arg
            path = os.path.normpath(os.path.join(cwd, os.path.expanduser(value)))
            if value.startswith("-") or store.broad(path):
                continue
            if os.path.isdir(path) and (os.sep in value or value != arg or i and args[i - 1].startswith("-") or len(args) < 4):
                folders.append(path)
            elif os.path.isfile(path) and "node_modules" not in path and "site-packages" not in path:
                near = near or os.path.dirname(path)
        started = None if store.broad(cwd) else cwd
        folder = folders[0] if folders else started or near
        if folder:
            found.setdefault(project_root(folder), (folder, started))
    return next(iter(found.values())) if len(found) == 1 else (None, None)


class Places:
    """Remembers for a moment which folder is behind each port."""

    def __init__(self):
        self.known, self.noted, self.lock = {}, set(), threading.Lock()

    def look(self, db, site, path, fresh=False):
        """(folder of the source, folders whose agents should hear about the change). fresh: a port can change hands between two saves."""
        mapped = store.mapped(db, site, path)
        if mapped:
            return mapped, list(dict.fromkeys([mapped, store.git_root(mapped) or mapped]))
        port = urlsplit(site).port
        with self.lock:
            at, found = self.known.get(port, (0, (None, None)))
        if time.time() - at > ((1 if fresh else 20) if found[0] else (-1 if fresh else 10)):        # a server that was missing may be back
            found = served_by(port)
            with self.lock:
                self.known[port] = (time.time(), found)
        served, started = found
        folder = store.mapped(db, site, path) or (project_root(served) if served else "")
        roots = []
        for f in (folder, folder and store.git_root(folder), started and (store.git_root(started) or started)):
            if f and not store.broad(f) and f not in roots:
                roots.append(f)
        if folder and (site, folder) not in self.noted:
            with suppress(sqlite3.OperationalError):            # the data is busy: at the next request, then
                db.execute("INSERT OR REPLACE INTO served VALUES(?,?,?)", (site, folder, json.dumps(roots)))
                self.noted.add((site, folder))
        return folder, roots

    def recall(self, db, site, folder):
        """The same, for a folder that was found behind this address before. Its server has stopped, or is starting again."""
        row = db.execute("SELECT roots FROM served WHERE site=? AND folder=?", (site, folder)).fetchone()
        return (folder, json.loads(row["roots"])) if row else ("", [])


PLACES = Places()


# ---------------------------------------------------------------- what the page may ask

class Refused(Exception):
    pass


def text(value, limit=20000):
    if value is None:
        return ""
    if not isinstance(value, str) or len(value) > limit:
        raise Refused("text")
    return value


def segments(value):
    """Wording as [[text, [places in the original markup], 1 when it is an image or a formula]]: never HTML."""
    if value is None:
        return None
    if not isinstance(value, list) or len(value) > 3000:
        raise Refused("segments")
    out = []
    for seg in value:
        if not (isinstance(seg, list) and 2 <= len(seg) <= 3 and isinstance(seg[1], list) and len(seg[1]) < 30
                and all(type(r) is int and 0 <= r < 5000 for r in seg[1])):
            raise Refused("segments")
        out.append([text(seg[0]), seg[1]] + ([1] if len(seg) == 3 and seg[2] else []))
    return out


def block_info(value):
    """Where the block is on the page, for the next visit and for the agent."""
    value = value if isinstance(value, dict) else {}
    out = {k: text(value.get(k), 2000)[:400] for k in ("tag", "kind", "heading", "prev", "next", "row", "column", "table")}
    for k in ("nth", "same", "index"):
        out[k] = value[k] if type(value.get(k)) is int else 0
    out["region"] = value["region"] if value.get("region") in ("main", "aside") else ""
    out["only"] = value.get("only") is True or ""
    return {k: v for k, v in out.items() if v != ""}


def public(c):
    keep = ("id", "kind", "state", "why", "before", "after", "before_segs", "after_segs", "refs", "note", "quote",
            "intent", "revision", "outcome", "run", "revised_passage", "scope", "prefix", "suffix", "start", "end", "depends_on",
            "at", "block", "lang", "path", "title", "by", "was", "starts", "earlier", "reply", "proposal", "undone_by", "undo_of", "draft", "client", "replaces", "agent_started")
    empty = ("before", "after", "note", "quote", "prefix", "suffix") if c["kind"] == "note" else ("before", "after")
    out = {k: c[k] for k in keep if k in c and (k in empty or c[k] not in (None, ""))}
    out["seen"] = store.AGENTS.get(c["seen_by"], "An agent") if c["seen_at"] else ""
    out["confirmed"], out["updated"] = bool(c["confirmed_at"]), c["updated"]
    return out


LOCAL_NAME = re.compile(r"local-[a-zA-Z0-9-]{12,90}")


class Api:
    def __init__(self, db, origin, msg):
        found = store.split_url(origin + text(msg.get("path"), 4000))
        if not found:
            raise Refused("address")
        if not origin or not store.split_url(origin) or urlsplit(origin).path or not str(msg.get("path", "/")).startswith("/"):
            raise Refused("address")
        self.db, self.msg, self.origin = db, msg, origin
        self.site, self.path = found
        self.folder, self.roots = PLACES.look(db, *found, fresh=msg.get("op") not in ("poll", "queue"))
        self.answers = True                                                   # the project behind the address is the one of this page
        shown = text(msg.get("folder"), 4000)
        if shown and shown != self.folder:
            # Its server has stopped, or another project has the port now. The page still speaks for the one it was opened from.
            known = ("", []) if store.mapped(db, *found) else PLACES.recall(db, self.site, shown)
            if not known[0] and self.folder and msg.get("op") in ("save", "drop", "send"):
                raise Refused("Another project now answers at this address. Reload the page.")
            if known[0]:
                self.folder, self.roots = known
                self.answers = False

    def mine(self, c):
        """Ports are reused from one project to the next: a change belongs to this page only if the folder agrees."""
        return c["site"] == self.site and (not c["folder"] or not self.folder or c["folder"] == self.folder)

    def resolve(self, ident):
        """The page names a new change itself. None: nothing under that name has arrived."""
        if not (isinstance(ident, str) and LOCAL_NAME.fullmatch(ident)):
            return ident
        row = self.db.execute("SELECT result FROM receipts WHERE token=? AND site=? AND path=?",
                              (ident[6:], self.site, self.path)).fetchone()
        if row:
            return json.loads(row[0]).get("change", {}).get("id")
        saved = self.db.execute("SELECT id FROM changes WHERE site=? AND path=? AND json_extract(data,'$.client')=?"
                                " ORDER BY id DESC LIMIT 1", (self.site, self.path, ident)).fetchone()
        return saved[0] if saved else None

    def own(self, ident=None):
        c = store.get(self.db, self.resolve(ident or self.msg.get("id")))
        if not c or not self.mine(c) or c["path"] != self.path:
            raise Refused("change")
        return c

    def latest(self, ident=None):
        """The page can speak of a change that another has replaced since, or that is in the file while another goes on from it.
        What it says is about that other one."""
        c = self.own(ident)
        while True:
            if c["state"] == "replaced" and c.get("replaced_by"):
                c = self.own(c["replaced_by"])
                continue
            later = c["kind"] == "edit" and c["state"] == "applied" and [n for n in store.select(
                self.db, "site=? AND path=? AND kind='edit' AND state IN ('saved','sent','skipped','applied','replaced')"
                " AND json_extract(data,'$.replaces')=?", (self.site, self.path, c["id"])) if self.mine(n)]
            if not later:
                return c
            c = later[-1]

    def beneath(self, c):
        """The change whose wording is in the file, and which this one goes on from."""
        while c and c["state"] != "applied":
            c = store.get(self.db, c["replaces"]) if c.get("replaces") else None
        return c

    def dropped(self, c):
        read = c["seen_at"] if c["state"] == "sent" else c["state"] == "undone" and c.get("told")
        store.update(self.db, c["id"], {"told": bool(read)}, state="dropped")

    def project(self, states):
        if self.folder:
            return store.select(self.db, "(folder=? OR folder='' AND site=? AND path=?) AND state IN (%s)" % ",".join("?" * len(states)),
                                (self.folder, self.site, self.path, *states))
        return [c for c in store.select(self.db, "site=? AND state IN (%s)" % ",".join("?" * len(states)), (self.site, *states))]

    def state(self):
        # The margin offers Redo for an hour. After that, History does.
        here = [c for c in store.select(self.db, "site=? AND path=? AND (state IN ('saved','sent','skipped','review','assigned') OR "
                                        "state IN ('applied','answered') AND updated>? OR state='undone' AND updated>?)",
                                        (self.site, self.path, time.time() - 14 * 86400, time.time() - 3600))
                if self.mine(c)]
        away = {}
        for c in self.project((*store.OPEN, "review", "assigned")):
            if (c["site"], c["path"]) != (self.site, self.path):
                page = away.setdefault(c["site"] + c["path"], {"path": c["path"], "title": c.get("title", ""), "saved": 0, "open": 0,
                                                               "here": c["site"] == self.site})
                page["open"] += 1
                page["saved"] += c["state"] == "saved"
                if c["state"] == "saved" and c.get("intent") == "highlight":
                    page["highlights"] = page.get("highlights", 0) + 1
        changes = [public(c) for c in here]
        edits = [c for c in here if c["kind"] == "edit" and c["state"] in ("saved", "sent")
                 and self.answers and self.folder and c["folder"] == self.folder]
        offers = direct.offers(self.db, edits)
        for change in changes:
            if change["id"] in offers:
                key, value = offers[change["id"]]
                change[key] = value
        return {"changes": changes, "phrases": editorial.preferences(self.db), "away": list(away.values())[:20],
                "listening": store.listening(self.db, self.roots), **({"folder": self.folder} if self.folder else {})}

    # Notes view. Resolve the project here. The page supplies only IDs and revisions.
    def queue(self):
        scope = "kind='note' AND folder=? AND state NOT IN ('dropped','replaced')"
        rows = store.select(self.db, scope, (self.folder,))
        items = []
        for c in sorted(rows, key=lambda row: (row["site"], row["path"], row.get("block", {}).get("index", 0), row["id"])):
            if c.get("agent_started") or not self.folder and c["site"] != self.site:
                continue
            item = {key: c[key] for key in ("id", "state", "intent", "note", "revision", "updated", "path", "title",
                                             "reply", "why", "run", "proposal", "outcome") if key in c}
            item.update(quote=c.get("quote") or notes.passage(c), page=(c.get("origin") or c["site"]) + c["path"],
                        same_site=c["site"] == self.site, here=c["site"] == self.site and c["path"] == self.path)
            items.append(item)
        try:
            profiles = agents.load()
        except ValueError as exc:
            return {"items": items, "profile_error": str(exc)}
        return {"items": items, "agents": profiles}

    def selection(self):
        ids, revisions = self.msg.get("ids"), self.msg.get("revisions")
        if (not isinstance(ids, list) or not ids or any(type(i) is not int or not 0 < i < 2**63 for i in ids)
                or len(set(ids)) != len(ids)):
            raise Refused("Choose each note only once.")
        if revisions is not None and (not isinstance(revisions, list) or len(revisions) != len(ids)
                                      or any(type(r) is not int for r in revisions)):
            raise Refused("Invalid revisions.")
        rows = []
        for i, ident in enumerate(ids):
            c = store.get(self.db, ident)
            if (not c or c["kind"] != "note" or c.get("agent_started") or c["folder"] != self.folder
                    or not self.folder and c["site"] != self.site or c["state"] in ("dropped", "replaced")
                    or revisions is not None and revisions[i] != c["revision"]):
                raise Refused("The selection changed. Choose the notes again.")
            rows.append(c)
        return rows

    def revise(self):
        """Editing a queue row on another page keeps the original page and capture."""
        rows = self.selection()
        if len(rows) != 1 or rows[0]["state"] not in store.OPEN:
            raise Refused("Choose one open note.")
        c = rows[0]
        msg = {"path": c["path"], "id": c["id"], "kind": "note", "intent": self.msg.get("intent"),
               "note": self.msg.get("note"), "title": c.get("title"), "lang": c.get("lang")}
        page = Api(self.db, c.get("origin") or c["site"], msg)
        if page.folder != self.folder:
            raise Refused("The project changed.")
        return page.drop() if self.msg.get("delete") is True else page.save()

    def preview(self):
        from .cli import prompt_for
        rows = self.selection()
        merge = self.msg.get("merge", False)
        if type(merge) is not bool:
            raise Refused("Invalid merge choice.")
        return {"prompt": prompt_for(self.db, rows, merge), "count": 1 if merge else len(rows)}

    def adopt(self):
        """What was saved here while no project was known joins this one, if its words are in the files."""
        if self.folder:
            for c in store.select(self.db, "site=? AND path=? AND folder='' AND state IN ('saved','sent','skipped')", (self.site, self.path)):
                if direct.holds(self.folder, c):
                    store.update(self.db, c["id"], folder=self.folder, roots=json.dumps(self.roots))

    def hello(self):
        self.adopt()
        row = self.db.execute("SELECT policy FROM sites WHERE site=?", (self.site,)).fetchone()
        notes = []
        for c in store.select(self.db, "kind='note'", tail="ORDER BY id DESC LIMIT 60"):
            if c["note"] and c["note"] not in notes and len(c["note"]) <= 40:
                notes.append(c["note"])
        return dict(self.state(), policy=row["policy"] if row and row["policy"] else "auto", folder=self.folder,
                    notes=notes[:3], new=not self.db.execute("SELECT 1 FROM changes LIMIT 1").fetchone())

    poll = state

    def draft(self, folder=None):
        return {"draft": editorial.record_draft(self.db, self.site, self.path, folder or self.folder, self.msg.get("sample"))}

    def undo(self):
        # The old page operation queues wording only. It never accepts a run.
        c = self.own()
        if c["kind"] != "edit" or "run_id" in self.msg or (c.get("run") or {}).get("provider") == "owner":
            raise Refused("Use History in the Writing desk.")
        return {"change": public(editorial.reverse(self.db, c))}

    def decision(self):
        c = self.own()
        prop = c.get("proposal", {})
        if c["state"] not in ("sent", "review", "applied") or prop.get("state") != "pending" or prop.get("version") != self.msg.get("version"):
            raise Refused("This proposal changed. Reopen it before deciding.")
        choice = self.msg.get("choice")
        if choice not in ("accept", "edit", "refuse"):
            raise Refused("decision")
        data = {"proposal": dict(prop, state=choice)}
        # A wording proposal answers a note. The new exact edit has its own source outcome.
        if choice == "refuse":
            if c["kind"] == "note":
                store.update(self.db, c["id"], data, state="answered", done_at=time.time())
            else:
                store.update(self.db, c["id"], data)
            return self.state()
        after = prop["text"] if choice == "accept" else text(self.msg.get("text"))
        segs = segments(self.msg.get("segs")) or [[after, []]]
        if "".join(s[0] for s in segs) != after:
            raise Refused("wording")
        fields = {k: c.get(k) for k in ("before", "before_segs", "refs", "block", "origin", "title", "lang", "draft")}
        if c.get("agent_started"):
            fields["block"] = block_info(self.msg.get("block"))
            fields["before_segs"] = segments(self.msg.get("before_segs")) or fields["before_segs"]
            if "".join(s[0] for s in fields["before_segs"]) != fields["before"]:
                raise Refused("The passage changed.")
            fields["refs"] = [{"t":text(r.get("t"),60),"h":text(r.get("h"),2000)} for r in (self.msg.get("refs") or [])[:5000] if isinstance(r,dict)]
        elif c["kind"] == "edit" and c["state"] == "applied":
            fields.update(before=c["after"], before_segs=c["after_segs"])
        fields.update(after=after, after_segs=segs, suggestion_of=c["id"])
        child = store.insert(self.db, dict(c, kind="edit", state="sent", data=fields))
        store.update(self.db, child, sent_at=time.time())
        data["proposal"]["change"] = child
        store.update(self.db, c["id"], data, state="answered" if c["kind"] == "note" else "replaced", done_at=time.time())
        return self.state()

    def note_fields(self, data, old):
        m = self.msg
        intent = m.get("intent", (old or {}).get("intent", "question"))
        if intent not in notes.INTENTS or not data["note"] and intent != "highlight":
            raise Refused("note")
        data.update(intent=intent, revision=(old or {}).get("revision", 0) + 1)
        attach = m.get("reattach") is True
        if attach:
            if (not old or old["state"] not in store.OPEN or old["revision"] != m.get("revision")
                    or "start" not in m or not data["before"]):
                raise Refused("Reopen the note before attaching it.")
            data["initial"] = old.get("initial") or {
                "before": old["before"], "after": old.get("after"), "anchor": notes.anchor(old),
                "block": old.get("block", {}), "depends_on": old.get("depends_on"),
            }
            data["depends_on"] = None
        if old and not attach:
            # Revising a comment keeps the passage as it was when the author chose it.
            for key in ("before", "before_segs", "after", "block", "refs", "quote", "at", "scope",
                        "start", "end", "prefix", "suffix", "depends_on", "initial"):
                if key in old:
                    data[key] = old[key]
        elif "start" in m or "end" in m:
            body = notes.passage(data)
            start, end = m.get("start"), m.get("end")
            if type(start) is not int or type(end) is not int or not 0 <= start < end <= len(body):
                raise Refused("position")
            scope = m.get("scope", "selection")
            if scope not in ("selection", "paragraph") or scope == "paragraph" and (start or end != len(body)):
                raise Refused("scope")
            if (data["quote"] or body) != body[start:end]:
                raise Refused("quote")
            data.update(scope=scope, start=start, end=end, prefix=body[max(0, start - 64):start],
                        suffix=body[end:end + 64], at=len(body[:start].encode("utf-16-le")) // 2)
        if (not old or attach) and m.get("depends_on"):
            edit = self.latest(m["depends_on"])
            if edit["kind"] != "edit" or edit["after"] != data["after"]:
                raise Refused("edit")
            data["depends_on"] = edit["id"]

    def save(self):
        m, db = self.msg, self.db
        kind = m.get("kind")
        if kind not in ("edit", "note"):
            raise Refused("kind")
        data = {"before": text(m.get("before")), "after": text(m.get("after")), "note": text(m.get("note"), 4000).strip(),
                "quote": text(m.get("quote"), 20000 if "start" in m else 4000), "block": block_info(m.get("block")), "lang": text(m.get("lang"), 35),
                "title": text(m.get("title"), 1000), "origin": self.origin,
                "before_segs": segments(m.get("before_segs")), "after_segs": segments(m.get("after_segs")),
                "at": m["at"] if type(m.get("at")) is int else None,
                "refs": [{"t": text(r.get("t"), 60), "h": text(r.get("h"), 2000)} for r in (m.get("refs") or [])[:5000]
                         if isinstance(r, dict)]}
        ident = self.resolve(m.get("id")) if m.get("id") else None             # a name that is not here yet: its first message was lost
        old = self.latest(ident) if ident else None
        if old and old["kind"] != kind:
            raise Refused("kind")
        # A page opened with the helper stopped cannot say whose it is. Then the words do, once the change is here: see adopt().
        unsure = m.get("folder") == "" and self.folder and not (old and old["folder"])
        folder, roots = ("", []) if unsure else (self.folder, self.roots)
        if kind == "edit":
            data["source_check"] = None
        if kind == "edit" and old and old["state"] == "applied":
            # earlier: what the file said before `before`. A page that was not built again still shows it.
            data.update(replaces=old["id"], earlier=([old["before"]] + old.get("earlier", []))[:5])
            if data["before"] in data["earlier"]:
                # The page does not know yet that the earlier wording is in the file: the owner goes on from there.
                if data["after"] == old["after"]:
                    return {"change": public(old)}
                shown = {}                                                     # what a page can show there, with its links
                for words, segs in ((old["before"], old.get("before_segs")), (data["before"], data["before_segs"]),
                                    *zip(old.get("was", []), old.get("starts") or [None] * 5)):
                    shown.setdefault(words, segs)
                data.update(before=old["after"], before_segs=old.get("after_segs"), was=list(shown)[:5], starts=list(shown.values())[:5])
        elif kind == "edit" and old and data["before"] in old.get("earlier", []):
            data.update(before=old["before"], before_segs=old.get("before_segs"))
            if (data["after"], data["after_segs"]) == (data["before"], data["before_segs"]):       # the owner took the rest back
                self.dropped(old)
                return {"change": public(self.beneath(old) or old)}
        if kind == "edit" and old and old.get("run"):
            # A revision after Undo is a different wording. Its predecessor
            # remains reversible in History, without changing this new card.
            data["run"] = None
        if kind == "note":
            if old and (old["state"] not in store.OPEN or old.get("agent_started")):
                raise Refused("This note has closed.")
            self.note_fields(data, old)
            if old and old.get("run"):
                data["run"] = None
        data["draft"] = (old or {}).get("draft") or self.draft(folder)["draft"]
        if m.get("token"):
            data["client"] = (old or {}).get("client") or (m["id"] if m.get("id") and not ident else "local-" + m["token"])
        fresh = {"kind": kind, "site": self.site, "path": self.path, "folder": folder, "roots": roots, "data": data}
        read = old and (old["seen_at"] if old["state"] == "sent" else old["state"] == "undone" and old["seen_by"])
        if old and old["state"] in ("saved", "undone", "sent") and not read:
            store.update(db, old["id"], data, state="saved", folder=folder, roots=json.dumps(roots))
            return self.filed(old["id"], unsure)
        if old and old["state"] in ("sent", "undone", "skipped"):      # an agent has the earlier wording: start a new change
            data["replaces"] = old["id"]
            if kind == "edit":                                         # its page can still show that wording, once the agent has written it
                data["earlier"] = old.get("earlier", [])
                data["was"] = ([old["after"]] + old.get("was", []))[:5]
                data["starts"] = ([segments(m.get("from_segs"))] + (old.get("starts") or [None] * 5))[:5]
            new = store.insert(db, fresh)
            store.update(db, old["id"], {"replaced_by": new, **({"run": None} if old["state"] == "undone" else {})}, state="replaced")
            return self.filed(new, unsure)
        return self.filed(store.insert(db, fresh), unsure)

    def filed(self, ident, unsure):
        if unsure:
            self.adopt()
        return {"change": public(store.get(self.db, ident))}

    def drop(self):
        """back: the owner takes a wording back. It can have reached the file in the meantime."""
        ident = self.resolve(self.msg.get("id"))
        if ident is None:
            return {}                                                          # it never arrived
        c = self.latest(ident)
        if c["state"] == "assigned":
            raise Refused("Cancel the run before deleting this note.")
        if self.msg.get("back") is True and c["kind"] == "edit" and c["state"] == "applied":
            if (c.get("run") or {}).get("provider") == "owner":
                raise Refused("Use History in the Writing desk.")
            editorial.reverse(self.db, c)
            return {}
        if c.get("undo_of"):
            original = store.get(self.db, c["undo_of"])
            if original and original.get("undone_by") == c["id"]:
                store.update(self.db, original["id"], {"undone_by":None})
        self.dropped(c)
        before = text(self.msg.get("before"))
        if self.msg.get("back") is True and before != c["before"] and before in c.get("was", []):
            # The page did not know that the file has the wording before this one. The owner wants back what was there first.
            first = self.beneath(c)
            if first and first["after"] == c["before"] and (first.get("run") or {}).get("provider") != "owner":
                editorial.reverse(self.db, first)
        return {}

    def send(self):
        if "ids" in self.msg:
            ready = self.selection()
            if any(c["state"] != "saved" for c in ready):
                raise Refused("Only saved notes can be sent.")
        else:
            # A port serves one project after the other. What no project is known for goes when this page shows its words.
            placed = self.msg.get("placed")
            placed = [self.resolve(ident) for ident in placed[:5000]] if isinstance(placed, list) else []
            ready = [c for c in self.project(("saved",)) if c.get("intent") != "highlight" and (c["folder"] == self.folder or c["id"] in placed)]
        return self.release(ready)

    def release(self, ready):
        batch = (self.db.execute("SELECT max(batch) m FROM changes").fetchone()["m"] or 0) + 1
        for c in ready:
            here = {} if c["folder"] or not self.folder else {"folder": self.folder, "roots": json.dumps(self.roots)}
            store.update(self.db, c["id"], {"run": None} if c.get("run") else None, state="sent",
                         sent_at=time.time(), batch=batch, seen_at=None, seen_by=None, **here)
        return dict(self.state(), sent=len(ready))

    def again(self):
        """Send a change once more after an agent said no."""
        c = self.own()
        if c["state"] == "skipped":
            store.update(self.db, c["id"], {"why": "", "claim": None, "by": ""}, done_at=None)
            return self.release([c])
        raise Refused("This change has already been retried.")

    def shown(self):
        """The site now serves the new text and no longer the old one."""
        c = self.own()
        if (c.get("run") or {}).get("provider") == "owner":
            return {}  # A stale build must not turn an Undo into an acknowledgement.
        if c["kind"] == "edit" and c["state"] in ("saved", "sent", "skipped", "applied"):
            if self.msg.get("updated", c["updated"]) != c["updated"]:
                return {}
            if c["state"] != "applied":
                if self.folder != c["folder"] or not direct.on_disk(c):
                    return {}
                editorial.applied(self.db, c)
            by = c.get("by") or "page"
            store.update(self.db, c["id"], {"by": by, "why": ""}, state="applied", confirmed_at=time.time(),
                         done_at=c["done_at"] or time.time())
            return {"change": public(store.get(self.db, c["id"]))}
        return {}

    def policy(self):
        value = self.msg.get("value")
        if value not in ("auto", "on", "off"):
            raise Refused("policy")
        self.db.execute("INSERT INTO sites(site,policy) VALUES(?,?) ON CONFLICT(site) DO UPDATE SET policy=excluded.policy",
                        (self.site, value))
        return {}


OPS = {"hello", "poll", "queue", "preview", "revise", "save", "drop", "send", "again", "shown", "policy", "draft", "undo", "decision"}


def answer(origin, msg):
    op = msg.get("op")
    if op not in OPS:
        raise Refused("op")
    db = store.connect()
    try:
        api = Api(db, origin, msg)
        if op in ("hello", "poll", "queue", "preview"):
            if op == "preview":
                db.execute("BEGIN")
            return getattr(api, op)()
        db.execute("BEGIN IMMEDIATE")
        token = msg.get("token")
        if token is not None:
            if not isinstance(token, str) or not re.fullmatch(r"[a-zA-Z0-9-]{12,90}", token):
                raise Refused("receipt")
            receipt = db.execute("SELECT * FROM receipts WHERE token=?", (token,)).fetchone()
            if receipt:
                if (api.site, api.path) != (receipt["site"], receipt["path"]):
                    raise Refused("receipt")
                return json.loads(receipt["result"])
        out = getattr(api, op)()
        if token:
            db.execute("INSERT INTO receipts VALUES(?,?,?,?,?)", (token, api.site, api.path, json.dumps(out), time.time()))
        editorial.maintain(db)
        db.execute("COMMIT")
        if op == "save" and out["change"]["kind"] == "edit" and api.folder and api.answers:
            direct.remember(db, api.folder, out["change"])
        notes.sync(db)
        return out
    finally:
        if db.in_transaction:
            db.execute("ROLLBACK")
        db.close()


# ---------------------------------------------------------------- HTTP

def extension_edit(msg):
    """Only Helper.do_POST, after checking both extension origin and key. Never the proxy."""
    from . import history
    with closing(store.connect()) as db:
        api = Api(db, str(msg.get("origin") or ""), msg)
        op = msg["op"]
        if op == "apply-page":
            edits = msg.get("edits")
            if not api.folder or not isinstance(edits, list) or not edits or any(
                not isinstance(e, dict) or type(e.get("id")) is not int or not isinstance(e.get("proof"), str)
                for e in edits
            ):
                raise Refused(direct.CHANGED)
            requested = {e["id"]: e["proof"] for e in edits}
            runs = direct.apply_edits(db, api.folder, requested, (api.site, api.path))
            return dict(api.state(), applied=len(runs))
        c = api.own()
        if c["kind"] != "edit" or not api.folder or api.folder != c["folder"]:
            raise Refused(direct.PROJECT)
        if op == "apply":
            if not isinstance(msg.get("proof"), str):
                raise Refused(direct.CHANGED)
            direct.apply(db, c["id"], msg["proof"])
        else:
            run = c.get("run") or {}
            if (op not in ("undo-run", "redo-run") or run.get("provider") != "owner"
                    or run["id"] != msg.get("run_id") or history.detail(db, run["id"])["mode"] != "direct"):
                raise Refused("Use History in the Writing desk.")
            history.reverse(db, run["id"], op.split("-")[0])
        return api.state()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version, sys_version = "redline", ""
    timeout = 120

    def log_message(self, *args):
        pass

    def local_host(self):
        port = self.server.server_address[1]
        return self.headers.get("Host", "").lower() in {"127.0.0.1:%d" % port, "localhost:%d" % port, "[::1]:%d" % port}

    def reply(self, status, body=b"", kind="application/json", extra=()):
        if not isinstance(body, bytes):
            body = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for name, value in extra:
            self.send_header(name, value)
        if status >= 400:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def message(self):
        size = int(self.headers.get("Content-Length") or 0)
        if not 0 < size <= MAX_BODY or "application/json" not in self.headers.get("Content-Type", ""):
            raise Refused("body")
        msg = json.loads(self.rfile.read(size))
        if not isinstance(msg, dict):
            raise Refused("body")
        return msg

    def cancel_page_run(self, origin, msg):
        # Both callers have checked their own credential and origin. A stale Cancel
        # must never stop a newer run or one belonging to a different article.
        from . import runner
        try:
            with closing(store.connect()) as db:
                api = Api(db, origin, msg)
                c = api.own()
                if c["state"] != "assigned" or c["run"]["id"] != msg.get("run_id"):
                    raise Refused("This run has already stopped.")
                return self.reply(200, runner.cancel(db, msg["run_id"]))
        except (Refused, ValueError) as e:
            return self.reply(400, {"error": str(e)})

    def serve(self, origin, msg):
        try:
            self.reply(200, answer(origin, msg))
        except (Refused, ValueError) as e:
            self.reply(400, {"error": str(e)})
        except Exception as e:
            print("redline: %s: %r" % (msg.get("op"), e), file=sys.stderr)
            self.reply(500, {"error": "redline could not do that."})


class Helper(Handler):
    """Answers the extension's worker and the `redline` command."""

    def refuse(self):
        self.reply(403 if self.path == "/api" else 404, {})

    do_OPTIONS = do_PUT = do_DELETE = do_PATCH = refuse

    def do_GET(self):
        asset = review.FILES.get(self.path)
        if not self.local_host() or not asset:
            return self.refuse()
        name, kind = asset
        self.reply(200, (review.ASSETS / name).read_bytes(), kind, review.HEADERS)

    do_HEAD = do_GET

    def do_POST(self):
        given, origin = self.headers.get("X-Redline-Key", ""), self.headers.get("Origin")
        if self.path == "/review-api":
            if (not self.local_host() or origin != "http://127.0.0.1:%d" % self.server.server_address[1]
                    or not hmac.compare_digest(given.encode(), review.key(self.server.key).encode())):
                return self.reply(403, {})
            try:
                return self.reply(200, review.api(self.message()), extra=review.HEADERS)
            except (Refused, ValueError) as e:
                return self.reply(400, {"error": str(e)})
        if (self.path != "/api" or not self.local_host() or origin not in (None, self.server.extension)
                or not hmac.compare_digest(given.encode(), self.server.key.encode())):
            return self.refuse()
        try:
            msg = self.message()
        except (Refused, ValueError):
            return self.reply(400, {"error": "body"})
        if msg.get("op") == "cancel-run" and origin and origin == self.server.extension:
            return self.cancel_page_run(str(msg.get("origin") or ""), msg)
        if msg.get("op") in ("apply", "apply-page", "undo-run", "redo-run"):
            if not origin or origin != self.server.extension:
                return self.refuse()
            try:
                return self.reply(200, extension_edit(msg))
            except (Refused, ValueError) as e:
                return self.reply(400, {"error": str(e)})
        if msg.get("op") == "review-link":
            return self.reply(200, {"url": review.address(self.server)})
        if origin is None and msg.get("op") == "open":          # the command line
            try:
                return self.reply(200, {"url": open_site(msg.get("url", ""))})
            except Refused as e:
                return self.reply(400, {"error": str(e)})
        if origin is None and msg.get("op") == "status":
            with PROXY_LOCK:
                sites = {p.upstream: p.server_address[1] for p in PROXIES.values()}
            return self.reply(200, {"pid": os.getpid(), "sites": sites})
        self.serve(str(msg.get("origin") or ""), msg)


# ---------------------------------------------------------------- `redline open`

PROXIES, PROXY_LOCK = {}, threading.Lock()


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 64

    def server_bind(self):                                      # without the library's look-up of its own name: 35 s on some Macs
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]

    def handle_error(self, request, client_address):
        if not isinstance(sys.exc_info()[1], (ConnectionError, TimeoutError, socket.timeout)):
            super().handle_error(request, client_address)


def start_reader(site, upstream, port):
    proxy = Server(("127.0.0.1", port), Proxy)
    proxy.site = site
    proxy.upstream = upstream
    proxy.key = secrets.token_urlsafe(32)
    PROXIES[site] = proxy
    threading.Thread(target=proxy.serve_forever, daemon=True).start()
    return proxy


def restore_readers(saved):
    waiting = []
    with PROXY_LOCK:
        for site, upstream, port in saved:
            if site not in PROXIES:
                try:
                    start_reader(site, upstream, port)
                except OSError:
                    waiting.append((site, upstream, port))
    if waiting:
        # A previous process may still be releasing a bookmarked port during login.
        retry = threading.Timer(5, restore_readers, (waiting,))
        retry.daemon = True
        retry.start()


def open_site(url):
    """Start (or find) the proxy for a local site and return the address of the same page through it, with its key."""
    found = store.split_url(url)
    if not found:
        raise Refused("address")
    u = urlsplit(url)
    site = found[0]
    upstream = "%s://%s" % (u.scheme, u.netloc)
    with PROXY_LOCK:
        proxy = PROXIES.get(site)
        if not proxy:
            with closing(store.connect()) as db:
                row = db.execute("SELECT port FROM sites WHERE site=?", (site,)).fetchone()
                if row and row["port"]:
                    ports = [row["port"]]
                else:
                    taken = {r["port"] for r in db.execute("SELECT port FROM sites WHERE port IS NOT NULL")}
                    ports = [p for p in range(PORT + 1, min(PORT + 90, 65536)) if p not in taken]
                for port in ports:
                    try:
                        proxy = start_reader(site, upstream, port)
                        break
                    except OSError:
                        continue
                else:
                    if row and row["port"]:
                        raise Refused("The bookmarked port %d is in use. The helper will retry." % row["port"])
                    raise Refused("No local reading port is free.")
                db.execute("INSERT INTO sites(site,port,upstream) VALUES(?,?,?) ON CONFLICT(site) DO UPDATE SET "
                           "port=excluded.port, upstream=excluded.upstream", (site, port, upstream))
    return "http://127.0.0.1:%d%s%s#redline=%s%s" % (proxy.server_address[1], u.path or "/", "?" + u.query if u.query else "",
                                                     proxy.key, ":" + u.fragment if u.fragment else "")


class Proxy(Handler):
    """One local site, with the client added to its pages."""

    def forward(self):
        if not self.local_host():
            return self.reply(403, b"", "text/plain")
        if self.headers.get("Sec-Fetch-Dest") in ("worker", "serviceworker", "sharedworker") or self.headers.get("Service-Worker"):
            return self.reply(403, {})
        if self.path.startswith("/__redline/"):
            return self.own_path()
        u = urlsplit(self.server.upstream)
        page = self.headers.get("Sec-Fetch-Dest", "document" if "text/html" in self.headers.get("Accept", "") else "") == "document"
        mine = "http://" + self.headers["Host"]
        headers = []
        for name, value in self.headers.items():
            low = name.lower()
            if low in HOP or low == "host" or page and low in ("if-none-match", "if-modified-since", "accept-encoding", "range"):
                continue
            headers.append((name, value.replace(mine, self.server.upstream, 1) if low in ("origin", "referer") else value))
        headers.append(("Host", u.netloc))
        if self.headers.get("Upgrade", "").lower() == "websocket":
            return self.tunnel(u, headers)
        body = None
        if self.headers.get("Content-Length"):
            body = self.rfile.read(int(self.headers["Content-Length"]))
        elif "chunked" in self.headers.get("Transfer-Encoding", "").lower():
            return self.reply(411, b"", "text/plain")
        kind = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
        options = {}
        if u.scheme == "https":
            import ssl
            options["context"] = ssl._create_unverified_context()   # a local server's own certificate
        conn = kind(u.hostname, u.port, timeout=120, **options)
        try:
            conn.putrequest(self.command, self.path, skip_host=True, skip_accept_encoding=True)
            for name, value in headers:
                conn.putheader(name, value)
            conn.endheaders(body)
            answer_ = conn.getresponse()
        except (OSError, http.client.HTTPException):
            conn.close()
            return self.reply(502, ("Nothing answers at %s. Start the site, then reload this page." % self.server.upstream).encode(),
                              "text/plain; charset=utf-8")
        try:
            self.relay(answer_, page, mine)
        finally:
            conn.close()

    do_GET = do_HEAD = do_POST = do_PUT = do_DELETE = do_PATCH = do_OPTIONS = forward

    def relay(self, got, page, mine):
        kind = got.getheader("Content-Type", "").lower()
        add = self.command == "GET" and kind.startswith(("text/html", "application/xhtml+xml"))
        nonce, body = secrets.token_urlsafe(20), None
        if add:
            body = got.read()
            encoding = got.getheader("Content-Encoding", "").lower()
            if encoding == "gzip":
                body = gzip.decompress(body)
            elif encoding and encoding != "identity":
                return self.reply(415, b"Unsupported page encoding", "text/plain")
            charset = re.search(r"charset=([\w-]+)", kind)
            body = reader.render(body, nonce, charset[1] if charset else "utf-8")
        self.send_response(got.status, got.reason)
        length = got.getheader("Content-Length")
        for name, value in got.getheaders():
            low = name.lower()
            if low not in {"content-type", "etag", "last-modified", "content-encoding", "location", "content-range"} or (
                    add and low in ("etag", "last-modified", "content-encoding")):
                continue
            if low == "location":
                try:
                    dest = urlsplit(urljoin(self.server.upstream + self.path, value))
                    target = store.split_url(f"{dest.scheme}://{dest.netloc}")
                except ValueError:
                    continue
                if not target or target[0] != self.server.site or dest.username is not None:
                    continue
                value = mine + (dest.path or "/") + ("?" + dest.query if dest.query else "") + ("#" + dest.fragment if dest.fragment else "")
            if add and low == "content-type":
                value = "text/html; charset=utf-8"
            self.send_header(name, value)
        self.send_header("Content-Security-Policy", reader.policy(nonce if add else None))
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        if body is not None:
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
        elif length is not None:
            self.send_header("Content-Length", length)
        elif got.status not in (204, 304) and self.command != "HEAD":
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        if self.command == "HEAD":
            return
        if body is not None:
            self.wfile.write(body)
            return
        while True:
            chunk = got.read1(65536)
            if not chunk:
                break
            self.wfile.write(chunk)

    def own_path(self):
        names = {"/__redline/client.js": "redline.js", "/__redline/outbox.js": "outbox.js", "/__redline/language.js": "language.js"}
        if self.path in names and self.command == "GET":
            if self.headers.get("Sec-Fetch-Dest") != "script" or self.headers.get("Sec-Fetch-Site") != "same-origin":
                return self.reply(403, {})
            with open(os.path.join(EXTENSION, names[self.path]), "rb") as f:
                code = f.read().replace(b"null /* the reading view asks for its key here */", b"redlineReader()")
            return self.reply(200, code, "text/javascript; charset=utf-8", (("Cross-Origin-Resource-Policy", "same-origin"),))
        given = self.headers.get("X-Redline-Key", "")
        if (self.path != "/__redline/api" or self.command != "POST" or self.headers.get("Origin") != "http://" + self.headers["Host"]
                or self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin"
                or not hmac.compare_digest(given.encode(), self.server.key.encode())):
            return self.reply(403, {})
        try:
            msg = self.message()
        except (Refused, ValueError):
            return self.reply(400, {"error": "body"})
        if msg.get("op") == "cancel-run":
            return self.cancel_page_run(self.server.upstream, msg)
        self.serve(self.server.upstream, msg)

    def tunnel(self, u, headers):
        """Live reload of dev servers."""
        self.close_connection = True
        try:
            far = socket.create_connection((u.hostname, u.port or 80), timeout=10)
        except OSError:
            return self.reply(502, b"", "text/plain")
        head = ["%s %s HTTP/1.1" % (self.command, self.path), "Connection: Upgrade", "Upgrade: websocket"]
        far.sendall("\r\n".join(head + ["%s: %s" % h for h in headers] + ["", ""]).encode("latin-1"))
        far.settimeout(None)
        near = self.connection
        near.settimeout(None)
        with far:
            while True:
                ready, _, _ = select.select([near, far], [], [], 3600)
                if not ready:
                    return
                for side in ready:
                    data = side.recv(65536)
                    if not data:
                        return
                    (far if side is near else near).sendall(data)


# ---------------------------------------------------------------- life

def alive():
    """True while a helper runs for this data folder, however slowly it answers: it holds the lock until it exits."""
    try:
        fd = os.open(LOCK, os.O_RDONLY)
    except OSError:
        return False
    try:
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        return False
    except OSError:
        return True
    finally:
        os.close(fd)


def running():
    """The helper's {port, pid, sites}, or None."""
    for _ in range(100):
        if not alive():
            return None
        try:
            with open(STATE, encoding="utf-8") as f:
                state = json.load(f)
        except (OSError, ValueError):                 # it is starting
            time.sleep(.1)
            continue
        try:
            return dict(state, **ask(state["port"], {"op": "status"}))
        except (OSError, ValueError):
            return state
    return None


def pid():
    """The process of the helper, as the helper itself gives it. None while it starts or closes."""
    try:
        with open(STATE, encoding="utf-8") as f:
            state = json.load(f)
        told = ask(state["port"], {"op": "status"}).get("pid")
        return told if type(told) is int and told > 1 and told == state["pid"] else None
    except (OSError, ValueError, KeyError, TypeError):
        return None


def ask(port, msg, timeout=15):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request("POST", "/api", json.dumps(msg), {"Content-Type": "application/json", "X-Redline-Key": secret()})
        got = conn.getresponse()
        body = json.loads(got.read() or b"{}")
        if got.status != 200:
            raise ValueError(body.get("error") or "refused")
        return body
    except http.client.HTTPException as e:
        raise ValueError(str(e))
    finally:
        conn.close()


def serve():
    """Run the helper until it is stopped."""
    store.ensure_home()
    lock = os.open(LOCK, os.O_RDWR | os.O_CREAT, 0o600)
    for _ in range(20):
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except OSError:
            if alive():                               # never wait for its place: a helper that is stopped stays stopped
                print("redline: already running", file=sys.stderr)
                return 0
            time.sleep(.05)                           # a command is only looking
    else:
        print("redline: %s stays locked" % LOCK, file=sys.stderr)
        return 1
    if os.path.exists(STATE):
        os.remove(STATE)
    with closing(store.connect()) as db:
        from . import runner
        runner.recover(db)
        editorial.maintain(db)
        notes.sync(db)
        saved = list(db.execute("SELECT site, COALESCE(upstream,site), port FROM sites WHERE port IS NOT NULL"))
    reserved = {row["port"] for row in saved}
    key = secrets.token_urlsafe(32)
    for port in range(PORT, PORT + 10):
        if port in reserved:
            continue
        try:
            server = Server(("127.0.0.1", port), Helper)
            break
        except OSError:
            continue
    else:
        print("redline: no free port near %d" % PORT, file=sys.stderr)
        return 1
    server.key, server.extension = key, extension_origin()
    write_private(KEY, key)
    restore_readers(saved)
    write_private(STATE, json.dumps({"port": port, "pid": os.getpid()}))
    connection, content = os.path.join(EXTENSION, "connection.json"), json.dumps({"port": port, "key": key})
    if not os.environ.get("REDLINE_HOME") or os.environ.get("REDLINE_EXTENSION"):
        write_private(connection, content)
    signal.signal(signal.SIGTERM, lambda *_: threading.Thread(target=server.shutdown).start())
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        # Without this file the extension knows that nobody of ours is listening, and sends nothing.
        try:
            with open(connection, encoding="utf-8") as f:
                ours = f.read() == content
            if ours:
                os.remove(connection)
        except OSError:
            pass
    return 0
