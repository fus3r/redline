"""Copied to a private bin/claude and bin/codex by test_runs. No network or provider libraries."""

import json
import os
from pathlib import Path
import re
import signal
import sys
import time

root = Path(sys.argv[0]).parent
mode = (root / "mode").read_text()
claude = Path(sys.argv[0]).name == "claude"
prompt = sys.stdin.read()
rid = json.loads(re.search(r"^Run ID: (.*)$", prompt, re.M)[1])
capture = dict(argv=sys.argv, stdin=prompt, cwd=os.getcwd(), env=dict(os.environ), pid=os.getpid(), group=os.getpgrp())
(root / ("%s-%d.capture" % (rid, os.getpid()))).write_text(json.dumps(capture))


def emit(kind, **fields):
    print(json.dumps(dict(type=kind, **fields)), flush=True)


if mode in ("quota", "auth"):
    error = "quota exceeded" if mode == "quota" else "authentication failed"
    if claude:
        emit("result", subtype="error", is_error=True, result=error + " private-error")
    else:
        print(error + " private-error", file=sys.stderr)
    sys.exit(1)

if mode == "silent":
    time.sleep(20)
if mode != "unknown":
    if claude:
        emit("system", subtype="init", session_id="claude-session")
        emit("assistant", message={"content": "private-event"})
    else:
        emit("thread.started", thread_id="codex-session")
        emit("turn.started")
        emit("item.completed", item={"type": "agent_message", "text": "private-event"})
if mode == "block":
    if os.fork() == 0:
        def term(*_):
            (root / (rid + ".term")).touch()
        signal.signal(signal.SIGTERM, term)
        (root / (rid + ".child")).write_text(str(os.getpid()))
    time.sleep(20)
    sys.exit(1)

if "PASSAGES AND NOTES" in prompt:
    groups = json.JSONDecoder().raw_decode(prompt.split("PASSAGES AND NOTES\n\n")[1])[0]
    items = [n for passages in groups.values() for p in passages for n in p["notes"]]
else:
    items = [json.JSONDecoder().raw_decode(prompt.split("NOTE AND SOURCE CONTEXT\n\n")[1])[0]]
# Writable runs use the exact edit script supplied by the test. Synchronization
# files let the owner change a file or cancel while this process is still alive.
editing = any(i["intent"] == "change" for i in items)
edits = []
if editing:
    script = json.loads((root / "script.json").read_text())
    for item in items:
        for edit in script.get(str(item["id"]), []):
            path, old, new = edit["path"], edit["old"], edit["new"]
            file = Path(path)
            if claude:
                emit("assistant", message={"content": [dict(type="tool_use", id="edit", name="Edit", input={
                    "file_path": str(file.resolve()), "old_string": old, "new_string": new})]})
            elif not edit.get("report_only"):
                emit("item.completed", item=dict(type="agent_message", text=json.dumps({"redline_edits":[edit]})))
            text = file.read_bytes().decode()
            assert text.count(old) == 1
            file.write_bytes(text.replace(old, new).encode())
            if claude:
                emit("user", message={"content":[dict(type="tool_result", tool_use_id="edit", content="ok")]})
            elif not edit.get("report_only"):
                emit("item.completed", item=dict(type="file_change", status="completed",
                                                 changes=[dict(path=str(file.resolve()), kind="update")]))
            if not edit.get("event_only"):
                edits.append(dict(path=path, old=old, new=new))
    (root / (rid + ".edited")).touch()
    if script.get("pause") == items[0]["id"]:
        while not (root / (rid + ".go")).exists():
            time.sleep(.02)
results = []
for item in items:
    if item["intent"] == "change":
        e = script[str(item["id"])][0]
        results.append(dict(id=item["id"], revision=item["revision"], outcome="applied", message="Changed the wording.",
                            file=e["path"], revised_passage=e["new"], suggestion=None, checks=["Read the text."]))
        continue
    skip = item["intent"] == "highlight"
    results.append(dict(id=item["id"], revision=item["revision"], outcome="skipped" if skip else "answered",
                        message="No evidence." if skip else "The answer is twelve.", file=None, revised_passage=None,
                        suggestion="A shorter passage." if item["intent"] == "reword" else None, checks=[]))
if mode == "missing":
    results.pop()
if mode == "duplicate":
    results.append(results[0])
if mode == "extra":
    results.append(dict(results[0], id=9999))
if mode == "revision":
    results[-1]["revision"] += 1
if mode == "edit":
    results[-1]["outcome"] = "applied"
data = dict(run_id=rid, results=results, touched_files=[e["path"] for e in edits])
if editing:
    data["edits"] = edits
report = json.dumps(data) if mode != "malformed" else "not JSON"
usage = dict(input_tokens=100, output_tokens=20)
if not claude:
    Path(sys.argv[sys.argv.index("-o") + 1]).write_text(report)
emit("future.completed", result=report, subtype="success")
if mode != "unknown":
    if claude:
        emit("result", subtype="success", is_error=False, result=report, usage=usage, total_cost_usd=.01)
    else:
        emit("turn.completed", usage=usage)
if mode == "stalled":
    time.sleep(20)
