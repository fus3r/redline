"""Exact wording edits, written by the owner without an agent."""

from dataclasses import dataclass
from functools import lru_cache
import hashlib
import html
import json
import os
from pathlib import Path
import re
import threading
import time
import uuid

from . import editorial, history, snapshots, source, store, verified

STALE = "The original words have changed or could not be found."
AMBIGUOUS = "These words appear in more than one place."
MOVED = "These words are in another row or section now."
MANUAL = "This edit needs a manual change."
OVERLAP = "These edits overlap."
CHANGED = "The edit changed. Review it again."
PROJECT = "Check the project folder for this page."
PARTIAL = "This project is too large to check every file."
REASONS = {"ambiguous": AMBIGUOUS, "moved": MOVED, "unsafe": MANUAL, "partial": PARTIAL}


@dataclass
class Plan:
    doc: source.Doc
    ranges: list
    mode: int
    proof: str
    first: int
    last: int

    def shown(self):
        """What the Writing desk lists: the source around the change, and the proof that writes it there."""
        raw, start, end = self.doc.raw, self.ranges[0][0], self.ranges[-1][1]
        a, b = max(0, start - 120), min(len(raw), end + 120)
        text = "…" * (a > 0) + raw[a:b] + "…" * (b < len(raw))
        return dict(file=self.doc.rel, line=self.first + 1, text=" ".join(text.split()), proof=self.proof)


class Withheld(ValueError):
    """Why an edit is not offered. Its author can still choose one of the places: a Plan, or words to change by hand."""

    def __init__(self, reason, places=()):
        super().__init__(reason)
        self.places = list(places)

    def shown(self):
        return dict(reason=str(self), places=[p.shown() if isinstance(p, Plan) else p for p in self.places])

    def chosen(self, proof):
        return next((p for p in self.places if isinstance(p, Plan) and p.proof == proof), None)


def patched(raw, ranges):
    for start, end, new in sorted(ranges, reverse=True):
        raw = raw[:start] + new + raw[end:]
    return raw


def replacements(c, project):
    """The one place to write an edit, or Withheld."""
    for key in ("before", "after"):
        segments = c.get(key + "_segs")
        if segments is not None and "".join(s[0] for s in segments) != c[key]:
            raise ValueError(MANUAL)
    # Nearby words can rank the places but cannot choose between copies
    # in separate files for an unattended write.
    found = project.locate(c)

    def option(place):
        try:
            return planned(c, project, found, place)
        except ValueError:
            return dict(file=place["file"], line=place["line"], text=" ".join(place.get("by_hand", ("",))[0].split()))

    if found["how"] != "exact" or len(found["places"]) != 1:
        raise Withheld(REASONS.get(found.get("reason"), STALE), map(option, found.get("choices", ())))
    place = found["places"][0]
    if place.get("by_hand"):
        raise Withheld(MANUAL, [option(place)])
    return planned(c, project, found, place)


def planned(c, project, found, place):
    """Check all the finder's ranges against the same, unmodified source."""
    if place.get("by_hand") or not place.get("edits"):
        raise ValueError(MANUAL)
    doc = project.files[place["file"]]
    raw = doc.raw
    if "\0" in raw or "\0" in c["after"]:
        raise ValueError(MANUAL)
    # Columns count Unicode characters. Keep CRLF intact, including inside context
    # copied by the finder. Only new line breaks need the file's convention.
    starts = [0] + [m.end() for m in re.finditer("\n", raw)]
    crlf = "\r\n" in raw and "\n" not in raw.replace("\r\n", "")
    ranges = []
    for edit in place["edits"]:
        old, new = edit["old"], edit["new"]
        start = starts[edit["line"] - 1] + edit["column"] - 1
        if not old or not raw.startswith(old, start):
            raise ValueError(STALE)
        if ranges and start < ranges[-1][1]:
            raise ValueError(OVERLAP)
        if crlf:
            new = new.replace("\r\n", "\n").replace("\n", "\r\n")
        ranges.append((start, start + len(old), new))
    body = patched(raw, ranges)
    if body == raw or body.endswith("\n") != raw.endswith("\n"):
        raise ValueError(MANUAL)
    before, mode = snapshots.live(Path(doc.path))
    if before != raw.encode():
        raise ValueError(STALE)
    digest = hashlib.sha256(before)
    # The reason keeps the two kinds apart: a proof given when the place was certain cannot choose between copies later.
    digest.update(json.dumps([c["id"], c["updated"], c["folder"], found.get("fallback"), found.get("reason"), place]).encode())
    return Plan(doc, ranges, mode, digest.hexdigest(), place["line"] - 1, place["end_line"])


OPEN_EDITS = "folder=? AND kind='edit' AND state IN ('saved','sent')"


@lru_cache(maxsize=2)
class Index:
    """One immutable file snapshot per path. Only retain plans for open revisions."""
    def __init__(self, folder):
        self.lock = threading.Lock()
        self.project = source.Project(folder)
        self.checked = {}
        self.next_walk = 0

    def refresh(self, rows, polling):
        start = time.monotonic()
        if not polling or start >= self.next_walk:
            cold = self.project._docs is None
            if self.project.refresh():
                self.checked.clear()  # Even an unrelated file might now contain a second match.
            elapsed = time.monotonic() - start
            self.next_walk = start + 20 * elapsed if not cold and elapsed >= .03 else 0
        checked = {}
        for c in rows:
            key = c["id"], c["updated"]
            if key in self.checked:
                checked[key] = self.checked[key]
                continue
            try:
                checked[key] = replacements(c, self.project)
            except Withheld as exc:
                checked[key] = exc.with_traceback(None)  # a kept traceback would keep every file it saw
            except (OSError, RuntimeError, UnicodeError):
                checked[key] = Withheld(MANUAL)
            except ValueError as exc:
                checked[key] = Withheld(str(exc))
        self.checked = checked
        return checked


def fit(folder):
    return os.path.isabs(folder) and os.path.realpath(folder) == folder and not store.broad(folder)


def holds(folder, c):
    """Whether the files of a folder have the words of a change."""
    if not fit(folder):
        return False
    index = Index(folder)
    with index.lock:
        if index.project.refresh():
            index.checked.clear()
        found = index.project.locate(c)
    return found["how"] == "exact" or bool(found.get("choices"))


def plans(db, folder, rows=None, *, polling=False):
    """Refresh changed files, then check competing ranges across the project."""
    if not fit(folder):
        raise ValueError(PROJECT)
    if rows is None:
        rows = store.select(db, OPEN_EDITS, (folder,))
    index = Index(folder)
    with index.lock:
        checked = index.refresh(rows, polling)
    eligible, errors, spans, blocks, clash = {}, {}, {}, {}, set()
    for c in rows:
        ident = c["id"]
        plan = checked[ident, c["updated"]]
        if store.mapped(db, c["site"], c["path"]) not in (None, folder):
            errors[ident] = Withheld(PROJECT)
        elif isinstance(plan, Withheld):
            errors[ident] = plan
        else:
            # Two pages can ask for different words of the same title. Both
            # replacements would appear together, satisfying neither request.
            key = plan.doc.rel, plan.first, plan.last, c["before"]
            other = blocks.setdefault(key, ident)
            if other != ident:
                clash |= {ident, other}
            existing = spans.setdefault(plan.doc.rel, [])
            for start, end, _ in plan.ranges:
                for a, b, other in existing:
                    if start < b and end > a:
                        clash |= {ident, other}
                existing.append((start, end, ident))
            eligible[ident] = (c, plan)
    for ident in clash:
        errors[ident] = Withheld(OVERLAP, [eligible[ident][1]])
    return eligible, errors


def verdicts(db, rows, polling=False):
    """Each open edit with its Plan, or with why it is Withheld."""
    for folder in dict.fromkeys(c["folder"] for c in rows):
        mine = [c for c in rows if c["folder"] == folder]
        try:
            eligible, errors = plans(db, folder, polling=polling)
        except ValueError as exc:
            yield from ((c, Withheld(str(exc))) for c in mine)
            continue
        for c in mine:
            current, plan = eligible.get(c["id"], (c, None))
            if c["id"] in errors:
                yield c, errors[c["id"]]
            elif plan and current["updated"] == c["updated"]:
                yield c, plan


def answered(c, verdict):
    """What the page may know: a proof, or a reason and a number of places. No path, no source text."""
    if isinstance(verdict, Plan):
        return "apply", dict(updated=c["updated"], proof=verdict.proof)
    return "withheld", dict(reason=str(verdict), places=len(verdict.places))


def offers(db, rows):
    return {c["id"]: answered(c, verdict) for c, verdict in verdicts(db, rows, polling=True)}


def listing(db, rows):
    """Every open edit for the Writing desk, with the places its author can choose from."""
    found = {c["id"]: verdict for c, verdict in verdicts(db, rows)}
    out = []
    for c in rows:
        if verdict := found.get(c["id"]):
            item = verdict.shown()
            out.append(dict({k: c[k] for k in ("id", "folder", "path", "before", "after")},
                            **(item if isinstance(verdict, Withheld) else dict(reason="", places=[item]))))
    return out


def remember(db, folder, change):
    """Save private evidence for a later rebuild, even across a helper restart."""
    try:
        eligible, errors = plans(db, folder)
    except ValueError:
        return
    ident = change["id"]
    c, plan = eligible.get(ident, (change, None))
    if c["updated"] != change["updated"]:
        return
    if ident in errors or plan:
        key, value = answered(c, errors.get(ident, plan))
        change[key] = value
    if not plan:
        return
    # Anchor the expected passage to its original lines. The same words
    # elsewhere (or a shorter phrase inside the original) prove nothing.
    old = plan.doc.raw.split("\n")
    new = patched(plan.doc.raw, plan.ranges).split("\n")
    start, stop = plan.first, plan.last
    expected = [new[start:stop + len(new) - len(old)]]
    if not c["after"]:
        # An agent may delete the whole HTML element with its line break.
        if start and stop < len(old):
            start -= 1
            expected = [[old[start]] + expected[0], [old[start], old[stop]]]
    checks = []
    for lines in expected:
        original = old[start:start + len(lines)]
        if lines and lines != original:
            # Typography alone must never let unchanged source confirm an edit.
            typography = fingerprint(lines, True) != fingerprint(original, True)
            checks.append([len(lines), typography, fingerprint(lines, typography)])
    anchor = [plan.doc.rel, start, checks]
    db.execute("UPDATE changes SET data=json_set(data,'$.source_check',json(?)) WHERE id=? AND updated=?",
               (json.dumps(anchor), ident, c["updated"]))


def fingerprint(lines, typography):
    text = "\n".join(lines)
    if typography:
        text = verified.compact(html.unescape(text)).replace("« ", '"').replace(" »", '"')
        text = re.sub(r" (?=[:;!?%])", "", text)
    return hashlib.sha256(text.encode()).hexdigest()


def on_disk(c):
    if not c.get("source_check"):
        return False
    name, start, checks = c["source_check"]
    try:
        body, _ = snapshots.live(Path(c["folder"], name))
        if body is None:
            return False
        lines = body.decode().split("\n")
    except (OSError, ValueError):
        return False
    return any(fingerprint(lines[start:start+n], typography) == digest for n, typography, digest in checks)


def apply(db, ident, proof=None):
    c = store.get(db, ident)
    if not c or c["kind"] != "edit" or c["state"] not in ("saved", "sent"):
        raise ValueError(CHANGED)
    return apply_edits(db, c["folder"], {ident: proof})[0]


def apply_edits(db, folder, requested, page=None):
    """Use one verified snapshot for the click, with one reversible run per edit."""
    rows = store.select(db, OPEN_EDITS, (folder,))
    eligible, errors = plans(db, folder, rows)
    revisions = [(r["id"], r["updated"]) for r in rows]
    selected = []
    for ident, proof in requested.items():
        if ident not in eligible or ident in errors:
            if page:
                continue
            plan = proof and ident in errors and errors[ident].chosen(proof)
            if not plan:
                raise ValueError(str(errors.get(ident, CHANGED)))
            c = next(r for r in rows if r["id"] == ident)
        else:
            c, plan = eligible[ident]
        if page and (c["state"] != "saved" or (c["site"], c["path"]) != page or proof != plan.proof):
            continue
        if proof is not None and proof != plan.proof:
            raise ValueError(CHANGED)
        selected.append((c, plan))

    root = store.git_root(folder) or folder
    runs, applied, bases = [], {}, {}
    try:
        with history.writer(db, root):
            for c, plan in selected:
                name, raw = plan.doc.rel, plan.doc.raw
                # Every range refers to the same original, even when a previous
                # replacement on this page moved the following words.
                previous = applied.setdefault(name, [])
                before = patched(raw, previous).encode()
                if snapshots.live(Path(folder, name)) != (before, plan.mode):
                    raise ValueError(STALE)
                previous.extend(plan.ranges)
                after = patched(raw, previous).encode()
                run_id = "run-" + uuid.uuid4().hex
                group = {}
                if len(selected) > 1:
                    group = dict(page_base=bases.setdefault(name, run_id), ranges=plan.ranges)
                runs.append(write(db, c, root, run_id, name, before, plan.mode, after, revisions, group))
                revisions.remove((c["id"], c["updated"]))
    except OSError:
        raise ValueError("Could not write the file. Check its permissions.") from None
    return runs


def write(db, c, root, run_id, name, before, mode, after, revisions, group):
    """Keep the original and the replacement on disk before the atomic rename."""
    ident, folder = c["id"], c["folder"]
    started = time.time()
    item = dict(path=name, mode=mode, mixed=False, warnings=[], **snapshots.patch(name, before, after))
    details = dict(mode="direct", root=root, folder=folder, profile=dict(provider="owner", label="You"),
                   usage={}, error=None, items=[dict(id=ident, intent="edit", revision=1)],
                   stats=[{k: item[k] for k in ("path", "added", "removed")}], **group)
    with db:
        db.execute("BEGIN IMMEDIATE")
        # Do not let a competing revision slip in between checking overlaps and writing.
        current = db.execute("SELECT id,updated FROM changes WHERE " + OPEN_EDITS + " ORDER BY id", (folder,))
        if [tuple(r) for r in current] != revisions or store.mapped(db, c["site"], c["path"]) not in (None, folder):
            raise ValueError(CHANGED)
        directory = history.directory(run_id)
        directory.mkdir(mode=0o700, parents=True)
        for side, data in (("before", before), ("after", after)):
            (directory / side).write_bytes(data)
        now = time.time()
        db.execute("INSERT INTO runs(id,request_id,state,started,ended,details) VALUES(?,?,'Done',?,?,?)",
                   (run_id, run_id, started, now, json.dumps(details)))
        db.execute("INSERT INTO run_items VALUES(?,?,1,?)",
                   (run_id, ident, json.dumps(dict(id=ident, message="Applied"))))
        run = dict(id=run_id, provider="owner", state="Done")
        editorial.applied(db, c)
        store.update(db, ident, dict(run=run, by="owner", why=""), state="applied", done_at=now,
                     seen_at=c["seen_at"] or now, confirmed_at=None, batch=None)
        history.save(db, run_id, dict(state="applied", files=[item], actions=[], conflicts=[]))
        history.replace(Path(folder, name), before, mode, after)
    history.record(db, run_id)
    return run_id
