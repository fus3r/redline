"""Where redline keeps the author's changes, and which project folder each one belongs to.

Everything is in ~/.agents/redline (override with REDLINE_HOME), readable only by you. Python 3.9+.

A change goes: saved (on the page only) -> sent -> answered, applied or skipped with a reason.
dropped: the author put the original back. replaced: edited again after an agent had read it.
undone: written to its file, then taken back out of it.
"""
import hashlib
import json
import os
import sqlite3
import tempfile
import time

HOME = os.environ.get("REDLINE_HOME") or os.path.join(os.path.expanduser("~"), ".agents", "redline")
DB = os.path.join(HOME, "redline.db")
AGENTS = {"claude": "Claude Code", "codex": "Codex"}
OPEN = ("saved", "sent", "skipped")
BEAT = 6                 # seconds after which a silent `redline wait` no longer counts as listening
LOOPBACK = ("localhost", "127.0.0.1", "[::1]", "::1")

SCHEMA = """
CREATE TABLE IF NOT EXISTS changes(
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, state TEXT NOT NULL,
  site TEXT NOT NULL, path TEXT NOT NULL, folder TEXT NOT NULL DEFAULT '', roots TEXT NOT NULL DEFAULT '[]',
  batch INTEGER, seen_by TEXT, seen_at REAL, sent_at REAL, done_at REAL, confirmed_at REAL,
  created REAL NOT NULL, updated REAL NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS by_page ON changes(site, path, state);
CREATE INDEX IF NOT EXISTS by_state ON changes(state);
CREATE TABLE IF NOT EXISTS sites(site TEXT PRIMARY KEY, policy TEXT, port INTEGER, upstream TEXT);
CREATE TABLE IF NOT EXISTS maps(prefix TEXT PRIMARY KEY, folder TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS served(site TEXT, folder TEXT, roots TEXT NOT NULL, PRIMARY KEY(site, folder));
CREATE TABLE IF NOT EXISTS waiters(pid INTEGER PRIMARY KEY, agent TEXT, here TEXT, beat REAL);
CREATE TABLE IF NOT EXISTS rules(id INTEGER PRIMARY KEY, wording TEXT NOT NULL, evidence TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending', created REAL NOT NULL, updated REAL NOT NULL);
CREATE TABLE IF NOT EXISTS drafts(id INTEGER PRIMARY KEY, site TEXT, path TEXT, folder TEXT, stamp TEXT,
  words INTEGER NOT NULL, corrections INTEGER NOT NULL DEFAULT 0, created REAL NOT NULL,
  UNIQUE(site,path,folder,stamp));
CREATE TABLE IF NOT EXISTS receipts(token TEXT PRIMARY KEY, site TEXT, path TEXT, result TEXT, created REAL);
CREATE TABLE IF NOT EXISTS preferences(name TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs(
  id TEXT PRIMARY KEY, request_id TEXT NOT NULL, state TEXT NOT NULL, started REAL NOT NULL,
  ended REAL, pid INTEGER, cancel INTEGER NOT NULL DEFAULT 0, details TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS by_request ON runs(request_id);
CREATE TABLE IF NOT EXISTS run_items(
  run_id TEXT NOT NULL, note INTEGER NOT NULL, revision INTEGER NOT NULL, result TEXT,
  PRIMARY KEY(run_id, note));
CREATE TABLE IF NOT EXISTS run_diffs(run_id TEXT PRIMARY KEY, state TEXT, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS by_note ON run_items(note);
CREATE TABLE IF NOT EXISTS note_files(id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, updated REAL NOT NULL);
"""


def ensure_home():
    os.makedirs(HOME, mode=0o700, exist_ok=True)
    os.chmod(HOME, 0o700)


def atomic_write(path, data, mode=0o600, *, create=False):
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(data)
        os.chmod(tmp, mode)
        if create:
            # A concurrent first run must never overwrite a profile the user just saved.
            try:
                os.link(tmp, path)
            except FileExistsError:
                pass
        else:
            os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def connect(timeout=3.0):
    new = not os.path.exists(DB)
    if new:
        ensure_home()
        os.close(os.open(DB, os.O_CREAT | os.O_WRONLY, 0o600))
    db = sqlite3.connect(DB, timeout=timeout, isolation_level=None)
    db.row_factory = sqlite3.Row
    if db.execute("PRAGMA user_version").fetchone()[0] < 6:
        try:
            db.executescript("BEGIN IMMEDIATE;\n" + SCHEMA)
            if "upstream" not in {row["name"] for row in db.execute("PRAGMA table_info(sites)")}:
                db.execute("ALTER TABLE sites ADD COLUMN upstream TEXT")
            db.execute("PRAGMA user_version=6")
            db.commit()
        except sqlite3.Error:
            db.close()
            raise
    return db


def as_change(row):
    c = json.loads(row["data"])
    for key in row.keys():
        if key not in ("data", "roots"):
            c[key] = row[key]
    c["roots"] = json.loads(row["roots"])
    if c["kind"] == "note":
        c.setdefault("intent", "question")
        c.setdefault("revision", 1)
        if c["state"] in ("answered", "applied", "skipped"):
            c["outcome"] = c["state"]
        elif c["state"] == "review" and (c.get("run") or {}).get("state") == "Done":
            c["outcome"] = "answered"
    return c


def select(db, where="1", args=(), tail="ORDER BY id"):
    return [as_change(r) for r in db.execute("SELECT * FROM changes WHERE %s %s" % (where, tail), args)]


def get(db, ident):
    found = select(db, "id=?", (ident,))
    return found[0] if found else None


def insert(db, c):
    now = time.time()
    cur = db.execute(
        "INSERT INTO changes(kind,state,site,path,folder,roots,created,updated,data) VALUES(?,?,?,?,?,?,?,?,?)",
        (c["kind"], c.get("state", "saved"), c["site"], c["path"], c.get("folder", ""),
         json.dumps(c.get("roots", [])), now, now, json.dumps(c["data"], ensure_ascii=False)))
    return cur.lastrowid


def update(db, ident, data=None, **columns):
    columns["updated"] = time.time()
    if data is not None:
        row = db.execute("SELECT data FROM changes WHERE id=?", (ident,)).fetchone()
        merged = json.loads(row["data"])
        merged.update(data)
        columns["data"] = json.dumps(merged, ensure_ascii=False)
    names = list(columns)
    db.execute("UPDATE changes SET %s WHERE id=?" % ",".join(n + "=?" for n in names),
               [columns[n] for n in names] + [ident])


# ---------------------------------------------------------------- addresses

def split_url(url):
    """(site, path) of a local URL; localhost, 127.0.0.1 and ::1 are one site. None when it is not local."""
    from urllib.parse import urlsplit
    u = urlsplit(url if "://" in url else "http://" + url)
    try:
        host, port = (u.hostname or "").lower(), u.port
    except ValueError:
        return None
    if u.scheme not in ("http", "https") or not (host in LOOPBACK or host.endswith(".localhost")):
        return None
    if host in LOOPBACK:
        host = "localhost"
    site = "%s://%s:%d" % (u.scheme, host, port or (443 if u.scheme == "https" else 80))
    path = u.path or "/"
    if path.endswith("/index.html"):
        path = path[:-len("index.html")]
    return site, path + ("?" + u.query if u.query else "")


def mapped(db, site, path):
    """The folder recorded with `redline map` for this page: the longest matching prefix wins."""
    best = None
    for row in db.execute("SELECT prefix, folder FROM maps"):
        prefix = row["prefix"]
        full = site + path
        if full == prefix or full.startswith(prefix if prefix.endswith("/") else prefix + "/"):
            if best is None or len(prefix) > len(best[0]):
                best = (prefix, row["folder"])
    return best[1] if best else None


# ---------------------------------------------------------------- folders

def within(path, root):
    root = root.rstrip("/") or "/"
    return path == root or path.startswith(root if root == "/" else root + "/")


def broad(path):
    """Folders that hold many projects: a match there would mean nothing."""
    homes = {os.path.expanduser("~"), os.path.realpath(os.path.expanduser("~"))}
    for path in (path.rstrip("/") or "/", os.path.realpath(path)):
        parent = os.path.dirname(path)
        if parent in ("/", "/Volumes") or any(within(home, path) for home in homes) or parent in homes and os.path.basename(path) in (
                "Documents", "Desktop", "Downloads", "Sites", "Projects", "Developer", "Library", "code", "src", "dev"):
            return True
    return False


def git_root(path):
    """The repository holding `path`, found by walking up (no git process: the hook must stay quick)."""
    while path and path != "/":
        if os.path.exists(os.path.join(path, ".git")):
            return path
        path = os.path.dirname(path)
    return None


def related(here, roots, here_root=None):
    """Is an agent working in `here` the one to tell about a change that belongs to `roots`?"""
    if here_root is None:
        here_root = git_root(here) or here
    for root in roots:
        if within(here, root) and not broad(root):
            return True
        if not broad(here_root) and within(root, here_root):
            return True
    return False


def waiting(db, here, states=("sent",)):
    """Changes in these states that belong to the folder `here`."""
    marks = ",".join("?" * len(states))
    here_root = git_root(here) or here
    verdict = {}
    out = []
    for c in select(db, "state IN (%s)" % marks, states):
        key = tuple(c["roots"])
        if key not in verdict:
            verdict[key] = related(here, c["roots"], here_root)
        if verdict[key] and available(c):
            out.append(c)
    return out


def listening(db, roots):
    """Agents blocked in `redline wait` for one of these folders."""
    rows = db.execute("SELECT agent, here FROM waiters WHERE beat>?", (time.time() - BEAT,)).fetchall()
    return sorted({AGENTS.get(r["agent"], "An agent") for r in rows if related(r["here"], roots)})


SESSIONS = {"codex": "CODEX_THREAD_ID", "claude": "CLAUDE_CODE_SESSION_ID"}


def caller():
    """The agent running this command, or None for a person."""
    return next((agent for agent, var in SESSIONS.items() if os.environ.get(var)), None)


def session():
    agent = caller()
    if agent:
        return hashlib.sha256((agent + ":" + os.environ[SESSIONS[agent]]).encode()).hexdigest()


def check_claim(c):
    if c.get("claim") and caller() and c["claim"] != session():
        raise ValueError("This note belongs to another agent session.")


def available(c):
    return not (c["kind"] == "note" and c["state"] == "sent" and c["seen_at"])
