"""The `redline` command: what agents read, what they answer, and how the helper is started."""
import argparse
import json
import os
import signal
import subprocess
import sys
import time
from contextlib import closing

from . import __version__, commands, editorial, notes, source, store

HELP = """Get started
  redline install [--agents]   link the command and start the helper
  redline doctor               check your installation
  redline start                start the helper if you need it
  redline open <url>           open a local article in your browser
  redline review               review notes, edits and writing rules

For agents
  redline pending [--json]     read edits and claim notes the author sent (also: redline)
  redline wait [--json]        wait for the author to press Send and read the batch
  redline done <id>...         mark the changes you applied
  redline skip <id> --why "…"  tell the author why you skipped a change
  redline reply <id> "…"       answer a note. Add --close to finish it
  redline suggest <id> "…"     propose wording for review
  redline propose <url> "…" "…"  suggest a replacement for a passage
  redline examples             see the author's recent corrections
  redline learn | rule | rules view examples, propose a rule or read approved rules
  redline mcp                  start the stdio server

Notes and edits
  redline notes                list this project's notes without marking them read
  redline note <id>            print a note as Markdown
  redline prompt <id>...       print one prompt per note or use --merge for one prompt
  redline run --dry-run <id>... show command lines and input without launching an agent
  redline agents               list your agent profiles
  redline map <url> <folder>   tell redline where to find the source
  redline apply ID             write one exact edit without an agent
  redline history [--json]     list finished runs, newest first
  redline diff RUN             show the original changes and any conflict
  redline undo RUN | redo RUN  reverse or restore a direct or managed edit
  redline undo ID              queue a reverse edit
  redline export               print your records as JSON

Setup
  redline status | stop        check or stop the helper
  redline uninstall [--data]   remove redline. Keep your data unless you add --data
  redline <command> --help     see options for a command"""


def now_text(at):
    t, today = time.localtime(at), time.localtime()
    return time.strftime("%H:%M" if t[:3] == today[:3] else "%d %b %H:%M", t)


def plural(n, word):
    return "%d %s%s" % (n, word, "" if n == 1 else "s")


def tilde(path):
    home = os.path.expanduser("~")
    return "~" + path[len(home):] if store.within(path, home) else path


def url_of(c):
    return (c.get("origin") or c["site"]) + c["path"]


def markup(segs, refs):
    """The wording with its links and emphasis as Markdown, or None when there is none worth showing."""
    signs = {"em": "*", "i": "*", "strong": "**", "b": "**", "code": "`", "del": "~~", "s": "~~"}
    out, open_, plain = [], [], True

    def close(to):
        while len(open_) > to:
            r = open_.pop()
            t = refs[r]["t"] if r < len(refs) else ""
            out.append("](%s)" % refs[r].get("h", "") if t == "a" else signs.get(t, "</%s>" % t if t in ("sup", "sub") else ""))
    for seg in segs or []:
        path = seg[1][:-1] if len(seg) > 2 else seg[1]
        k = 0
        while k < min(len(open_), len(path)) and open_[k] == path[k]:
            k += 1
        close(k)
        for r in path[k:]:
            t = refs[r]["t"] if r < len(refs) else ""
            if t in signs or t in ("a", "sup", "sub"):
                plain = False
            out.append("[" if t == "a" else signs.get(t, "<%s>" % t if t in ("sup", "sub") else ""))
            open_.append(r)
        out.append(seg[0])
    close(0)
    return None if plain else "".join(out)


# ---------------------------------------------------------------- what is waiting

class Sources:
    def __init__(self):
        self.known = {}

    def of(self, folder):
        return self.known.setdefault(folder, source.Project(folder))

    def find(self, c):
        found = self.of(c["folder"]).locate(c)
        if not c["folder"]:
            found["how"] = "unknown"
        return found


def describe(c, found=None):
    """A change as plain data for --json."""
    out = {"id": c["id"], "kind": c["kind"], "state": c["state"], "page": url_of(c), "title": c.get("title", ""), "lang": c.get("lang", ""),
           "heading": c["block"].get("heading", ""), "block": c["block"].get("kind", "text"),
           "before": c["before"], "folder": c["folder"]}
    if found is not None:
        out["source"] = found
    for key in ("row", "column", "table"):
        if c["block"].get(key):
            out[key] = c["block"][key]
    if c["kind"] == "edit":
        out["after"] = c["after"]
        for key in ("before", "after"):
            rich = markup(c.get(key + "_segs"), c.get("refs", []))
            if rich:
                out[key + "_markdown"] = rich
    else:
        anchor = notes.anchor(c)
        out.update(note=c["note"], quote=anchor["exact"], intent=c["intent"], revision=c["revision"],
                   anchor=anchor, at=c.get("at"))
        for key in ("scope", "prefix", "suffix", "start", "end"):
            out[key] = anchor[key]
        if c.get("after"):
            out["after"] = c["after"]
        if c.get("depends_on"):
            out["depends_on"] = c["depends_on"]
    out["context"] = {"previous_text": c["block"].get("prev", ""), "next_text": c["block"].get("next", "")}
    if c["block"].get("same", 1) > 1:
        out["same_text_on_page"] = {"times": c["block"]["same"], "this_is_number": c["block"]["nth"] + 1}
    for key in ("reply", "proposal", "undo_of", "suggestion_of", "why", "by", "outcome", "run"):
        if c.get(key) is not None:
            out[key] = c[key]
    if c.get("replaces"):
        out["replaces"] = c["replaces"]
    return out


def claim(db, changes):
    """Claim the current selection under the same write lock that read it."""
    agent = store.caller()
    for c in changes:
        if c["state"] != "sent" or c["seen_at"]:
            continue
        if c["kind"] == "note":
            store.update(db, c["id"], {"claim": store.session()}, seen_at=time.time(), seen_by=agent or "agent")
        elif agent:
            db.execute("UPDATE changes SET seen_at=?, seen_by=? WHERE id=?", (time.time(), agent, c["id"]))


def withdrawn(db, here):
    """Changes the author took back after an agent had read them."""
    return [c for c in store.waiting(db, here, ("dropped", "undone")) if c.get("told") and c["updated"] > time.time() - 7 * 86400]


def listing(db, changes, here, as_json):
    sources = Sources()
    found = [(c, sources.find(c)) for c in changes]
    back = withdrawn(db, here)
    if as_json:
        print(json.dumps({"changes": [describe(c, f) for c, f in found], "withdrawn": [c["id"] for c in back]}, ensure_ascii=False, indent=1))
    else:
        edits, notes = (sum(c["kind"] == k for c in changes) for k in ("edit", "note"))
        sent = max((c["sent_at"] or 0 for c in changes), default=0)
        print("%s from the author%s" % (" and ".join([plural(n, w) for n, w in ((edits, "edit"), (notes, "note")) if n]) or "Nothing",
                                       ", sent " + now_text(sent) if sent else ""))
        for c, f in found:
            print(json.dumps(describe(c, f), ensure_ascii=True))
        if back:
            print("\nTaken back by the author, put the earlier text back if you applied them: " + " ".join(str(c["id"]) for c in back))
        ids = " ".join(str(c["id"]) for c in changes if c["state"] == "sent" and
                       (c["kind"] == "edit" or c["intent"] == "change"))
        if notes:
            print('\nAnswer with redline reply <id> "answer" --close. Offer wording with redline suggest <id> "wording".')
            print('If you cannot finish a note, use redline skip <id> --why "reason".')
        if ids:
            print('\nKeep the author\'s wording exactly. Run redline done %s after you apply the edits.'
                  '\nIf you cannot apply an edit, run redline skip <id> --why "reason".' % ids)
    for c in back:
        if store.caller():
            store.update(db, c["id"], {"told": False})


def cmd_pending(a):
    db = store.connect()
    here = os.path.realpath(a.folder or os.getcwd())
    anywhere = a.everywhere or (store.broad(here) and not a.folder)
    pick = (lambda states: store.select(db, "state IN (%s)" % ",".join("?" * len(states)), states)) if anywhere else (
        lambda states: store.waiting(db, here, states))
    with db:
        db.execute("BEGIN IMMEDIATE")
        changes = [c for c in pick(("sent", "saved") if a.unsent else ("sent",)) if store.available(c)]
        if a.page:
            changes = [c for c in changes if a.page in url_of(c)]
        claim(db, changes)
    if any(c["kind"] == "note" and c["state"] == "sent" for c in changes):
        notes.sync(db)
    unsent = 0 if a.unsent else len(pick(("saved",)))
    if not changes and not a.json and not withdrawn(db, here):
        print("Nothing is waiting for %s." % ("any project" if anywhere else tilde(here)))
        if unsent:
            print("%s saved on the page but not sent yet: redline --unsent" % plural(unsent, "change"))
        elsewhere = {tilde(c["folder"]) or url_of(c) for c in store.select(db, "state='sent'") if store.available(c)}
        if elsewhere and not anywhere:
            print("Waiting for other projects: " + json.dumps(sorted(elsewhere)))
        return 0
    listing(db, changes, here, a.json)
    if unsent and not a.json:
        print("%s more saved on the page but not sent yet: redline --unsent" % unsent)
    return 0


def cmd_notes(a):
    here = os.path.realpath(a.folder or os.getcwd())
    root = store.git_root(here) or here
    with closing(store.connect()) as db:
        rows = [c for c in store.select(db, "kind='note' AND state NOT IN ('dropped','replaced')")
                if not c.get("agent_started") and (a.everywhere or store.related(here, c["roots"], root))]
    if a.json:
        commands.emit([describe(c) for c in rows])
    else:
        for c in rows:
            print("%6d  %-9s  %-8s  %s  %s" % (c["id"], c["intent"].title(), c["state"],
                  url_of(c), " ".join((c["note"] or c.get("quote") or notes.passage(c)).split())))
        if not rows:
            print("No notes.")
    return 0


def get_note(db, ident):
    c = store.get(db, ident)
    if not c or c["kind"] != "note" or c.get("agent_started"):
        raise ValueError("No author note with ID %d." % ident)
    return c


def cmd_note(a):
    if a.json and a.path:
        raise ValueError("Choose either --json or --path.")
    with closing(store.connect()) as db:
        c = get_note(db, a.id)
        if a.path:
            notes.sync(db, c["id"])
    if a.json:
        commands.emit(describe(c, Sources().find(c)))
    elif a.path:
        print(notes.path(c))
    else:
        print(notes.markdown(c), end="")
    return 0


def cmd_agents(a):
    from . import agents
    config = agents.load()
    if a.json:
        commands.emit(config)
    else:
        for profile in config["profiles"]:
            default = " (default)" if profile["id"] == config["default"] else ""
            print("%s  %s%s" % (profile["id"], profile["label"], default))
    return 0


def prompt_for(db, rows, merge):
    from . import prompts
    return prompts.build(rows, commands.approved_rules(db), Sources(), markup, merge)


def cmd_run(a):
    import shlex
    from . import runner
    with closing(store.connect()) as db:
        rows = [get_note(db, ident) for ident in a.ids]
        plans = runner.plan(db, rows, a.agent, a.merge)
        for job in plans:
            print("Working directory:", job.folder)
            print(shlex.join(job.argv))
            print("Standard input:")
            print(job.prompt)
    return 0


def cmd_prompt(a):
    with closing(store.connect()) as db:
        db.execute("BEGIN")
        rows = [get_note(db, ident) for ident in a.ids]
        print(prompt_for(db, rows, a.merge))
    return 0


def cmd_wait(a):
    """Blocks without the helper: the state is in the database."""
    db, here, pid = store.connect(), os.path.realpath(a.folder or os.getcwd()), os.getpid()
    end = time.time() + a.timeout if a.timeout else None
    agent = store.caller() or ""
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    beat = 0
    try:
        while True:
            fresh = [c for c in store.waiting(db, here) if not c["seen_at"]]
            if fresh:
                time.sleep(.3)                                  # let the whole batch arrive
                with db:
                    db.execute("BEGIN IMMEDIATE")
                    ready = [c for c in store.waiting(db, here) if not c["seen_at"]]
                    claim(db, ready)
                if ready:
                    notes.sync(db)
                    listing(db, ready, here, a.json)
                    return 0
            if time.time() - beat > store.BEAT / 3:
                beat = time.time()
                db.execute("INSERT OR REPLACE INTO waiters VALUES(?,?,?,?)", (pid, agent, here, beat))
            if end and time.time() > end:
                print("Nothing was sent.")
                return 3
            time.sleep(.7)
    finally:
        db.execute("DELETE FROM waiters WHERE pid=? OR beat<?", (pid, time.time() - 600))


def cmd_done(a):
    db, sources, bad = store.connect(), Sources(), 0
    for ident in a.ids:
        with db:
            db.execute("BEGIN IMMEDIATE")
            c = store.get(db, ident)
            if not c or c["state"] in ("dropped", "undone", "replaced", "answered", "review", "assigned"):
                bad += 1
                reason = "no such change"
                if c and c["state"] in ("dropped", "undone"):
                    reason = "the author took it back"
                elif c and c["state"] == "replaced":
                    reason = "the author edited it again as change %s" % c.get("replaced_by")
                elif c:
                    reason = "this note is reserved" if c["state"] == "assigned" else "this note is answered or awaiting review"
                print("%d: %s" % (ident, reason))
                continue
            store.check_claim(c)
            if c["state"] != "applied":
                editorial.applied(db, c)
            store.update(db, ident, {"by": store.caller() or "owner", "why": ""}, state="applied", done_at=time.time(),
                         seen_at=c["seen_at"] or time.time(), seen_by=c["seen_by"] or store.caller())
        if c["kind"] == "note":
            notes.sync(db)
        line = "%d: applied" % ident
        if c["kind"] == "edit" and c["folder"]:
            old = sources.find(c)
            if old["how"] in ("exact", "close") and old["places"] and old["places"][0].get("edits") and not old["places"][0].get("by_hand"):
                line += "; earlier wording at %s:%d, check the passage" % (
                    json.dumps(old["places"][0]["file"]), old["places"][0]["edits"][0]["line"])
        print(line)
    if any((store.get(db, ident) or {}).get("kind") == "edit" for ident in a.ids) and len(editorial.evidence(db, 2)) == 2:
        print("Read the applied pairs with redline learn. Submit a rule when two distinct corrections support it.")
    return 1 if bad else 0


def cmd_skip(a):
    if not a.why.strip():
        raise ValueError("Give a reason for skipping this change.")
    db = store.connect()
    with db:
        db.execute("BEGIN IMMEDIATE")
        c = store.get(db, a.id)
        if not c or c["state"] not in ("sent", "saved", "applied", "skipped"):
            print("redline: no open change %d" % a.id, file=sys.stderr)
            return 1
        store.check_claim(c)
        editorial.skip(db, c, a.why, store.caller() or "owner")
    notes.sync(db)
    print("%d: skipped. The author can read your reason on the page." % a.id)
    return 0


def cmd_examples(a):
    db, seen, out = store.connect(), set(), []
    for c in store.select(db, "kind='edit' AND state='applied'", tail="ORDER BY updated DESC LIMIT 400"):
        if not editorial.kept(c):
            continue
        before, after, _ = source.focus(c["before"], c["after"], 160)
        if (before, after) in seen or not after or a.lang and not c.get("lang", "").lower().startswith(a.lang.lower()):
            continue
        seen.add((before, after))
        out.append({"id": c["id"], "lang": c.get("lang", ""), "before": before, "after": after, "page": url_of(c)})
        if len(out) == a.number:
            break
    notes = []
    for c in store.select(db, "kind='note' AND state IN ('sent','applied')", tail="ORDER BY id DESC LIMIT 60"):
        pair = {"on": c.get("quote", "")[:200], "note": c["note"]}
        if pair not in notes and len(notes) < 8:
            notes.append(pair)
    if a.json:
        print(json.dumps({"edits": out, "notes": notes}, ensure_ascii=False, indent=1))
    elif not out and not notes:
        print("No examples yet.")
    else:
        print(json.dumps({"edits": out, "notes": notes}, ensure_ascii=True, indent=1))
    return 0


# ---------------------------------------------------------------- the helper

def start():
    """The running helper, started if needed."""
    from . import server
    state = server.running()
    if state:
        return state
    store.ensure_home()
    launcher = os.path.join(server.CODE, "redline")
    fd = os.open(os.path.join(store.HOME, "helper.log"), os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "ab") as log:
        os.fchmod(fd, 0o600)
        helper = subprocess.Popen([sys.executable, launcher, "serve"], stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                  start_new_session=True, cwd=store.HOME)
    for _ in range(300):
        time.sleep(.1)
        state = server.running()
        if state:
            return state
        if helper.poll() is not None and not server.alive():
            break
    print("redline: the helper did not start. See %s" % tilde(os.path.join(store.HOME, "helper.log")), file=sys.stderr)
    sys.exit(1)


def cmd_start(a):
    print("redline is running on 127.0.0.1:%d" % start()["port"])
    return 0


def cmd_stop(a):
    from . import server
    found, told = server.alive(), None
    for _ in range(100):
        if not server.alive():
            print("redline is stopped" if found else "redline was not running")
            return 0
        # A state file alone is never permission to signal a process: the helper itself says who it is.
        pid = server.pid()
        if pid and pid != told:
            told = pid
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        time.sleep(.1)
    raise ValueError("The helper is still running. Try redline stop again.")


def cmd_status(a):
    from . import server
    state, db = server.running(), store.connect()
    print("helper: " + ("running on 127.0.0.1:%d" % state["port"] if state else "not running (redline start)"))
    for site, port in (state or {}).get("sites", {}).items():
        print("open: %s at http://127.0.0.1:%d/" % (site, port))
    for row in db.execute("SELECT prefix, folder FROM maps ORDER BY prefix"):
        print("map: %s -> %s" % (row["prefix"], tilde(row["folder"])))
    for row in db.execute("SELECT folder, state, count(*) n FROM changes WHERE state IN ('saved','sent','skipped') GROUP BY folder, state"):
        print("%s: %d %s" % (tilde(row["folder"]) or "unknown folder", row["n"], {"saved": "saved on the page", "sent": "sent", "skipped": "not applied"}[row["state"]]))
    return 0


def cmd_serve(a):
    from . import server
    return server.serve()


def cmd_open(a):
    from . import server
    url = a.url if "://" in a.url else "http://" + a.url
    if not store.split_url(url):
        print("redline: use a local URL (localhost, 127.0.0.1, [::1], *.localhost)", file=sys.stderr)
        return 2
    address = server.ask(start()["port"], {"op": "open", "url": url})["url"]
    print(address)
    if not a.print:
        commands.visit(address)
    return 0


def cmd_map(a):
    db = store.connect()
    if not a.url:
        rows = db.execute("SELECT prefix, folder FROM maps ORDER BY prefix").fetchall()
        print("\n".join("%s -> %s" % (r["prefix"], tilde(r["folder"])) for r in rows) or "No address is mapped.")
        return 0
    found = store.split_url(a.url)
    if not found:
        print("redline: not a local address", file=sys.stderr)
        return 2
    prefix = found[0] + found[1]
    if a.remove:
        db.execute("DELETE FROM maps WHERE prefix=?", (prefix,))
        print("removed")
        return 0
    folder = os.path.realpath(os.path.expanduser(a.folder or ""))
    if not a.folder or not os.path.isdir(folder):
        print("redline: no such folder: %s" % (a.folder or "(missing)"), file=sys.stderr)
        return 2
    db.execute("INSERT OR REPLACE INTO maps VALUES(?,?)", (prefix, folder))
    for c in store.select(db, "site=? AND state IN ('saved','sent','skipped')", (found[0],)):
        if store.mapped(db, c["site"], c["path"]) == folder and c["folder"] != folder:   # changes saved before the map
            roots = [folder] + [r for r in c["roots"] if r not in (folder, c["folder"])]
            store.update(db, c["id"], folder=folder, roots=json.dumps(roots))
    notes.sync(db)
    print("%s -> %s" % (prefix, tilde(folder)))
    return 0


class Plain:
    """Output without control characters: words of a page must not drive the terminal they are printed in."""
    CONTROL = dict.fromkeys([*range(9), 11, 12, *range(14, 32), *range(127, 160)])

    def __init__(self, stream):
        self.stream = stream

    def write(self, text):
        return self.stream.write(text.translate(self.CONTROL))

    def __getattr__(self, name):
        return getattr(self.stream, name)


def main(argv=None):
    p = argparse.ArgumentParser(prog="redline", description=HELP, formatter_class=argparse.RawDescriptionHelpFormatter, usage="redline [command]")
    p.add_argument("--version", action="version", version="redline " + __version__)
    sub = p.add_subparsers(dest="cmd", metavar="", help=argparse.SUPPRESS)

    def add(name, run, *arguments):
        s = sub.add_parser(name)
        for flags, options in arguments:
            s.add_argument(*flags, **options)
        s.set_defaults(run=run)
    folder = (("--folder",), {"help": "another folder than the current one"})
    as_json = (("--json",), {"action": "store_true"})
    add("notes", cmd_notes, as_json, folder, (("--everywhere",), {"action": "store_true"}))
    add("note", cmd_note, (("id",), {"type": int}), as_json, (("--path",), {"action": "store_true"}))
    add("agents", cmd_agents, as_json)
    add("run", cmd_run, (("--dry-run",), {"action": "store_true", "required": True}),
        (("ids",), {"type": int, "nargs": "+"}), (("--agent",), {}), (("--merge",), {"action": "store_true"}))
    add("prompt", cmd_prompt, (("ids",), {"type": int, "nargs": "+"}),
        (("--merge",), {"action": "store_true", "help": "combine selected notes in one prompt"}))
    add("pending", cmd_pending, as_json, folder, (("--unsent",), {"action": "store_true", "help": "also what is saved on the page but not sent"}),
        (("--everywhere",), {"action": "store_true", "help": "all projects"}), (("--page",), {"help": "only pages whose address contains this"}))
    add("wait", cmd_wait, as_json, folder, (("--timeout",), {"type": float, "help": "seconds; exit code 3 when nothing came"}))
    add("done", cmd_done, (("ids",), {"type": int, "nargs": "+"}))
    add("skip", cmd_skip, (("id",), {"type": int}), (("--why",), {"required": True}))
    add("examples", cmd_examples, as_json, (("-n", "--number"), {"type": int, "default": 12}), (("--lang",), {}))
    add("open", cmd_open, (("url",), {}), (("--print",), {"action": "store_true", "help": "only print the address"}))
    add("map", cmd_map, (("url",), {"nargs": "?"}), (("folder",), {"nargs": "?"}), (("--remove",), {"action": "store_true"}))
    for name, run in (("start", cmd_start), ("stop", cmd_stop), ("status", cmd_status), ("serve", cmd_serve)):
        add(name, run)
    commands.register(sub)
    argv = list(argv or [])
    if not argv or argv[0].startswith("--") and argv[0] not in ("--help", "--version"):
        argv.insert(0, "pending")
    a = p.parse_args(argv)
    streams = sys.stdout, sys.stderr
    if a.cmd not in ("mcp", "serve"):
        sys.stdout, sys.stderr = map(Plain, streams)
    try:
        return a.run(a)
    except (KeyboardInterrupt, BrokenPipeError):
        return 130
    except (OSError, ValueError) as e:
        print("redline: %s" % e, file=sys.stderr)
        return 1
    finally:
        sys.stdout, sys.stderr = streams
