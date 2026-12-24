"""Private Git snapshots and evidence for managed edits. No checkout or real index writes."""

import difflib
import fcntl
import hashlib
import os
from pathlib import Path
import stat
import subprocess
import tempfile

from . import source, store

NO_GIT = "Change notes need a Git project. Questions, highlights and rewordings still work here."
UNVERIFIED = "Check the passage. It must match one tracked, authored text file."
SNAPSHOT = "Could not save the Git snapshot. Check the project and its permissions."
OUTSIDE = "Outside the project"
GENERATED = "Generated file"
UNEXPECTED = "Outside the selected files"
MIXED = "The edits do not account for the whole change. Automatic undo is disabled."


def git(root, *args, index=None, data=None):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_OPTIONAL_LOCKS="0", GIT_LITERAL_PATHSPECS="1", GIT_TERMINAL_PROMPT="0",
               GIT_AUTHOR_NAME="redline", GIT_AUTHOR_EMAIL="redline@localhost",
               GIT_COMMITTER_NAME="redline", GIT_COMMITTER_EMAIL="redline@localhost")
    if index:
        env["GIT_INDEX_FILE"] = str(index)
    try:
        return subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "-c", "core.splitIndex=false",
                               "-c", "core.fsmonitor=false", *args], cwd=root, env=env, input=data,
                              capture_output=True, check=True).stdout
    except (OSError, subprocess.CalledProcessError):
        raise ValueError(SNAPSHOT) from None


def project(folder):
    root = store.git_root(folder)
    if root and not store.broad(root):
        try:
            if git(root, "rev-parse", "--show-toplevel").decode().rstrip("\n") == root:
                return root
        except ValueError:
            pass
    raise ValueError(NO_GIT)


def generated(folder, path):
    here = Path(folder)
    for part in Path(path).parts[:-1]:
        try:
            if source.built(part, os.listdir(here)):
                return True
        except OSError:
            return False
        here /= part
    return False


def verify(rows, sources):
    targets = {}
    for c in rows:
        if c["intent"] != "change":
            continue
        if c.get("after") and c["after"] != c["before"]:
            raise ValueError(UNVERIFIED)
        found = sources.find(c)
        if found["how"] != "exact" or len(found["places"]) != 1:
            raise ValueError(UNVERIFIED)
        place = found["places"][0]
        name = place["file"]
        path = Path(c["folder"], name)
        if (place.get("by_hand") or generated(c["folder"], name) or not path.is_file() or path.resolve() != path
                or not git(c["folder"], "ls-files", "-z", "--", name)):
            raise ValueError(UNVERIFIED)
        targets[str(c["id"])] = name
    return targets


def lock(root):
    """Also shared with CLI undo/redo. Never hold a SQLite transaction while waiting."""
    name = hashlib.sha256(root.encode()).hexdigest()
    handle = open(Path(store.HOME, name + ".lock"), "a")
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        handle.close()
        return None
    return handle


def ref(ident, side):
    return "refs/redline/runs/%s/%s" % (ident, side)


def snapshot(job, side):
    root = job.root
    with tempfile.TemporaryDirectory(dir=job.directory) as tmp:
        index = Path(tmp, "index")
        # Seed tracked paths, including tracked files that now match an ignore rule.
        entries = git(root, "ls-files", "--stage", "-z")
        git(root, "update-index", "-z", "--index-info", index=index, data=entries)
        git(root, "add", "-A", index=index)
        # A Git clean filter or eol rule can normalize the authored file. Pin the
        # actual working bytes for the target so undo preserves its line endings.
        for name in set(job.targets.values()):
            path = Path(job.folder, name)
            if side == "after" and (path.is_symlink() or not path.is_file()):
                continue  # Keep Git's evidence of a deletion or a type change.
            raw, mode = live(path)
            if raw is not None:
                rel = os.path.relpath(path, root)
                key = git(root, "hash-object", "-w", "--no-filters", "--stdin", index=index, data=raw).strip().decode()
                git(root, "update-index", "--add", "--cacheinfo", "100755" if mode & 0o100 else "100644",
                    key, rel, index=index)
            elif side == "before":
                raise ValueError(UNVERIFIED)
        tree = git(root, "write-tree", index=index).strip().decode()
        oid = git(root, "commit-tree", tree, "-m", "redline %s %s" % (job.id, side), index=index).strip().decode()
        git(root, "update-ref", ref(job.id, side), oid, index=index)
        return oid


def prune(root, ident):
    git(root, "update-ref", "--stdin", data="".join(
        "delete %s\n" % ref(ident, side) for side in ("before", "after")).encode())


def blob(root, oid, path):
    entry = git(root, "ls-tree", "-z", oid, "--", path)
    if not entry:
        return None, None
    mode, kind, key = entry.partition(b"\t")[0].decode().split()
    if kind != "blob" or mode not in ("100644", "100755"):
        raise ValueError("Not a regular file.")
    return git(root, "cat-file", "blob", key), mode


def live(path):
    if path.resolve() != path or any(part.lower() == ".git" for part in path.parts):
        raise ValueError("Check the path. It may be a symbolic link.")
    try:
        mode = path.stat().st_mode
    except FileNotFoundError:
        return None, None
    if not stat.S_ISREG(mode):
        raise ValueError("Not a regular file.")
    return path.read_bytes(), stat.S_IMODE(mode)


def replay(body, edits, reverse=False):
    """Exact raw source replacements, never fuzzy matching or whitespace normalization."""
    if not edits:
        raise ValueError(MIXED)
    for edit in reversed(edits) if reverse else edits:
        old, new = edit["old"].encode(), edit["new"].encode()
        if reverse:
            old, new = new, old
        if not old or old not in body or not edit.get("all") and body.count(old) != 1:
            raise ValueError(MIXED)
        body = body.replace(old, new)
    return body


def patch(name, before, after):
    left = (before or b"").decode().splitlines(keepends=True)
    right = (after or b"").decode().splitlines(keepends=True)
    lines = list(difflib.unified_diff(left, right, "a/" + name if before is not None else "/dev/null",
                                      "b/" + name if after is not None else "/dev/null"))
    return dict(added=sum(line.startswith("+") for line in lines[2:]),
                removed=sum(line.startswith("-") for line in lines[2:]),
                diff="".join(line if line.endswith("\n") else line + "\n\\ No newline at end of file\n"
                             for line in lines))


def location(folder, name):
    return os.path.relpath(os.path.abspath(os.path.join(folder, name)), folder)


def collect(job):
    """Scope by observed or reported writes, never by everything in the two Git trees."""
    events = job.events.edits
    paths = {}
    for name in job.touched:
        paths.setdefault(location(job.folder, name), [])
    for event in events:
        if event["source"] != "plan":
            paths.setdefault(location(job.folder, event["path"]), []).append(event)
    for event in events:
        if event["source"] == "plan":
            paths.get(location(job.folder, event["path"]), []).append(event)
    files = []
    for name, evidence in paths.items():
        path = Path(os.path.abspath(os.path.join(job.folder, name)))
        outside = not store.within(str(path), job.folder)
        warnings = []
        if outside:
            warnings.append(OUTSIDE)
        if generated(job.folder, name):
            warnings.append(GENERATED)
        if not warnings and name not in job.targets.values():
            warnings.append(UNEXPECTED)
        item = dict(path=name, warnings=warnings, evidence=evidence, added=0, removed=0, diff="", mixed=False)
        files.append(item)
        try:
            if any(part.lower() == ".git" for part in path.parts):
                raise ValueError(MIXED)
            before = after = mode1 = mode2 = None
            if store.within(str(path), job.root):
                rel = os.path.relpath(path, job.root)
                before, mode1 = blob(job.root, job.before, rel)
                after, mode2 = blob(job.root, job.after, rel)
            tools = [e for e in evidence if e["source"] == "tool" and "old" in e]
            edits = (tools or [e for e in evidence if e["source"] == "report"]
                     or [e for e in evidence if e["source"] == "plan" and "old" in e])
            if before is None and after is None:
                # An ignored file or a path beyond the repository has no Git baseline.
                # Never read an arbitrary external path named only in a language model report.
                if not edits or not any(e["source"] == "tool" for e in evidence) or not warnings:
                    raise ValueError(MIXED)
                after, mode = live(path)
                if after is None:
                    raise ValueError(MIXED)
                before = replay(after, edits, reverse=True)
                item.update(external=[before.decode(), after.decode()], mode=mode)
                warnings.append("Reconstructed from the edit event")
            elif before == after and mode1 == mode2:
                files.pop()
                continue
            if b"\0" in (before or b"") or b"\0" in (after or b""):
                raise ValueError(MIXED)
            item.update(patch(name, before, after))
            if before is None or after is None or mode1 != mode2 or replay(before, edits) != after:
                raise ValueError(MIXED)
            current, mode = live(path)
            if current != after:
                raise ValueError(MIXED)
            item["mode"] = mode
        except (ValueError, OSError, RuntimeError):
            item["mixed"] = True
    return dict(files=files, actions=[], conflicts=[],
                state="mixed" if any(f["mixed"] for f in files) else "applied" if files else None)
