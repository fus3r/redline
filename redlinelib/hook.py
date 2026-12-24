"""`redline hook claude|codex`: one line of context when the author sent changes for this folder.

Runs at every prompt, so it only reads, never waits for a lock and never fails loudly."""
import json
import os
import sys


def main(argv):
    try:
        given = {} if sys.stdin.isatty() else json.loads(sys.stdin.read() or "{}")
        from . import store
        if not os.path.exists(store.DB):
            return 0
        here = given.get("cwd") or os.getcwd()
        db = store.connect(timeout=0.05)
        ready = store.waiting(db, here)
        line = ""
        if ready:
            n, pages = len(ready), len({(c["site"], c["path"]) for c in ready})
            line = ("redline: the author sent %d change%s to %s of this project. Run `redline` to read them. "
                    "Follow each note's intent. Use `redline reply <id> \"...\" --close` for a final answer, "
                    "`redline done <id>` after a source edit or `redline skip <id> --why \"...\"`."
                    % (n, "" if n == 1 else "s", "a page" if pages == 1 else "%d pages" % pages))
        if db.execute("SELECT 1 FROM rules WHERE state='approved' LIMIT 1").fetchone():
            line += " Before you draft prose, read the approved writing rules with redline rules --json."
        if line:
            print(json.dumps({"hookSpecificOutput": {
                "hookEventName": "UserPromptSubmit", "additionalContext": line}}))
    except Exception:   # a hook must never stand between the author and the agent
        pass
    return 0
