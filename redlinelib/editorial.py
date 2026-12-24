"""Private writing history, review decisions, and the draft denominator."""

import json
import re
import time

from . import store

DEFAULT_PHRASES = ["it is worth noting", "delve into", "il convient de noter", "force est de constater"]
HISTORY_LIMIT = 2000


def example(c):
    return {
        "id": c["id"],
        "before": c["before"],
        "after": c["after"],
        "lang": c.get("lang", ""),
        "page": c["site"] + c["path"],
    }


def kept(c):
    return (
        c
        and c["kind"] == "edit"
        and c["state"] == "applied"
        and c["before"] != c["after"]
        and not any(c.get(k) for k in ("undo_of", "undone_by", "suggestion_of"))
    )


def evidence(db, limit=30, lang="", folder=""):
    """The last corrections, of the project in `folder` if one is given."""
    examples = []
    for row in db.execute("SELECT * FROM changes WHERE kind='edit' AND state='applied' ORDER BY id DESC"):
        c = store.as_change(row)
        if kept(c) and c.get("lang", "").lower().startswith(lang.lower()) and (not folder or store.related(folder, c["roots"])):
            examples.append(example(c))
            if len(examples) == limit:
                break
    return examples


def wording(value):
    if not isinstance(value, str) or not 1 <= len(value.strip()) <= 500:
        raise ValueError("A rule needs 1–500 characters.")
    return value.strip()


def propose_rule(db, value, ids):
    value = wording(value)
    pairs = [store.get(db, i) for i in sorted(set(ids))]
    if (
        not 2 <= len(pairs) <= 8
        or not all(kept(c) for c in pairs)
        or len({(c["before"], c["after"]) for c in pairs}) < 2
    ):
        raise ValueError("Choose two to eight distinct applied corrections with different before/after pairs.")
    saved = json.dumps([example(c) for c in pairs], ensure_ascii=False)
    existing = db.execute("SELECT id FROM rules WHERE wording=? AND evidence=?", (value, saved)).fetchone()
    if existing:
        return existing[0]
    now = time.time()
    return db.execute(
        "INSERT INTO rules(wording,evidence,created,updated) VALUES(?,?,?,?)", (value, saved, now, now)
    ).lastrowid


def rules(db, approved=False):
    rows = db.execute(
        "SELECT * FROM rules " + ("WHERE state='approved' " if approved else "") + "ORDER BY id DESC"
    )
    return [dict(dict(row), evidence=json.loads(row["evidence"])) for row in rows]


def decide(db, msg):
    state = msg.get("state")
    if state not in ("approved", "refused"):
        raise ValueError("Choose a decision.")
    cur = db.execute(
        "UPDATE rules SET state=?,wording=?,updated=? WHERE id=? AND updated=?",
        (state, wording(msg.get("wording")), time.time(), msg.get("id"), msg.get("updated")),
    )
    if not cur.rowcount:
        raise ValueError("This rule changed. Reload before deciding.")


def record_draft(db, site, path, folder, sample):
    if not isinstance(sample, dict):
        return None
    stamp, words = sample.get("stamp"), sample.get("words")
    if not re.fullmatch(r"[a-f0-9]{64}", str(stamp)) or type(words) is not int or not 0 < words <= 10000000:
        raise ValueError("Invalid draft measurement.")
    args = (site, path, folder, stamp)
    db.execute(
        "INSERT OR IGNORE INTO drafts(site,path,folder,stamp,words,created) VALUES(?,?,?,?,?,?)",
        (*args, words, time.time()),
    )
    return db.execute(
        "SELECT id FROM drafts WHERE site=? AND path=? AND folder=? AND stamp=?", args
    ).fetchone()[0]


def applied(db, c, delta=1):
    if (
        c
        and c.get("draft")
        and c["kind"] == "edit"
        and c["before"] != c["after"]
        and not c.get("undo_of")
        and not c.get("suggestion_of")
    ):
        db.execute("UPDATE drafts SET corrections=max(0,corrections+?) WHERE id=?", (delta, c["draft"]))


def history(db):
    return [
        dict(dict(r), rate=round(1000 * r["corrections"] / r["words"], 1))
        for r in db.execute("SELECT * FROM drafts ORDER BY id DESC LIMIT 200")
    ]


def preferences(db):
    row = db.execute("SELECT value FROM preferences WHERE name='phrases'").fetchone()
    return json.loads(row[0]) if row else {"enabled": False, "phrases": DEFAULT_PHRASES}


def set_preferences(db, msg):
    phrases = msg.get("phrases")
    if (
        type(msg.get("enabled")) is not bool
        or not isinstance(phrases, list)
        or len(phrases) > 60
        or any(not isinstance(p, str) or not 1 <= len(p.strip()) <= 100 for p in phrases)
    ):
        raise ValueError("Use up to 60 phrases of 1–100 characters.")
    value = {"enabled": msg["enabled"], "phrases": list(dict.fromkeys(p.strip() for p in phrases))}
    db.execute("INSERT OR REPLACE INTO preferences VALUES('phrases',?)", (json.dumps(value),))


def skip(db, c, reason, by):
    if c["state"] == "applied":
        applied(db, c, -1)
    store.update(db, c["id"], {"why": reason.strip(), "by": by}, state="skipped", done_at=time.time(),
                 confirmed_at=None, seen_at=c["seen_at"] or time.time(), seen_by=c["seen_by"] or by)


def respond(db, ident, reply=None, suggestion=None, close=False, provider=None):
    c = store.get(db, ident)
    if not c or c["state"] not in ("sent", "applied", "review"):
        raise ValueError("Choose a sent change.")
    store.check_claim(c)
    if close and (c["kind"] != "note" or c["state"] != "sent" or not reply or
                  (c.get("proposal") or {}).get("state") == "pending"):
        raise ValueError("Choose a sent note without a pending suggestion.")
    if reply is not None and (not isinstance(reply, str) or not 1 <= len(reply.strip()) <= 4000):
        raise ValueError("Supply an answer of 1–4,000 characters.")
    if suggestion is not None and (not isinstance(suggestion, str) or len(suggestion) > 20000):
        raise ValueError("The suggested text is too long.")
    data = {}
    if reply is not None:
        data["reply"] = reply
    if suggestion is not None:
        data["proposal"] = {
            "text": suggestion,
            "state": "pending",
            "version": (c.get("proposal") or {}).get("version", 0) + 1,
        }
    by = provider or store.caller() or c["seen_by"] or "agent"
    if not provider and c["kind"] == "note" and not c.get("claim"):
        data["claim"] = store.session()
    if close:
        data["by"] = by
    result = {"state": "answered", "done_at": time.time()} if close else {}
    if suggestion is not None and c["kind"] == "note":
        result["state"] = "review"
    store.update(db, ident, data, seen_at=c["seen_at"] or time.time(), seen_by=by, **result)


def start_proposal(db, url, before, suggestion, folder, reply=None):
    from urllib.parse import urlsplit

    address = store.split_url(url)
    if not address or not isinstance(before, str) or not 1 <= len(before) <= 20000:
        raise ValueError("Supply a local URL and the original passage.")
    site, path = address
    folder = store.mapped(db, site, path) or folder
    u = urlsplit(url)
    fields = {
        "before": before,
        "before_segs": [[before, []]],
        "after": "",
        "note": "",
        "quote": before,
        "block": {},
        "refs": [],
        "origin": u.scheme + "://" + u.netloc,
        "agent_started": True,
    }
    ident = store.insert(
        db,
        {
            "kind": "note",
            "state": "review",
            "site": site,
            "path": path,
            "folder": folder,
            "roots": [folder],
            "data": fields,
        },
    )
    respond(db, ident, reply, suggestion)
    return ident


def reverse(db, c):
    if c["kind"] != "edit" or c["state"] != "applied":
        raise ValueError("Only an applied wording can be undone.")
    if c.get("undone_by"):
        return store.get(db, c["undone_by"])
    data = {k: c.get(k) for k in ("block", "refs", "title", "lang", "origin")}
    data.update(
        before=c["after"],
        after=c["before"],
        before_segs=c.get("after_segs"),
        after_segs=c.get("before_segs"),
        undo_of=c["id"],
        draft=c.get("draft"),
    )
    ident = store.insert(db, dict(c, state="saved", data=data))
    store.update(db, c["id"], {"undone_by": ident})
    return store.get(db, ident)


def trim(db):
    # Active work remains recoverable. Rules carry immutable copies of their evidence.
    terminal = ("state IN ('applied','undone','answered','replaced','dropped') "
                "AND coalesce(json_extract(data,'$.proposal.state'),'') != 'pending'")
    # Follow shared attempts across the cutoff. No merged run loses just one note.
    db.execute(
        "WITH RECURSIVE expired(id) AS (SELECT id FROM changes WHERE " + terminal +
        " AND id NOT IN (SELECT note FROM run_items JOIN run_diffs USING(run_id) WHERE state IN ('conflict','mixed')) "
        " ORDER BY updated DESC, id DESC LIMIT -1 OFFSET ?), "
        "kept(id) AS (SELECT id FROM changes WHERE id NOT IN expired "
        "UNION SELECT b.note FROM kept k JOIN run_items a ON a.note=k.id JOIN run_items b ON b.run_id=a.run_id) "
        "DELETE FROM changes WHERE id IN expired AND id NOT IN kept", (HISTORY_LIMIT,))
    from . import history as run_history
    run_history.trim(db)
    db.execute("DELETE FROM receipts WHERE created<?", (time.time() - 180 * 86400,))
    db.execute(
        "DELETE FROM drafts WHERE id IN (SELECT id FROM drafts ORDER BY id DESC LIMIT -1 OFFSET 2000)"
        " AND id NOT IN (SELECT json_extract(data,'$.draft') FROM changes WHERE state IN ('saved','sent','skipped','review','assigned')"
        " AND json_extract(data,'$.draft') IS NOT NULL)"
    )
    db.execute("INSERT OR REPLACE INTO preferences VALUES('last_trim',?)", (str(time.time()),))


def maintain(db):
    row = db.execute("SELECT value FROM preferences WHERE name='last_trim'").fetchone()
    if not row or float(row[0]) < time.time() - 86400:
        trim(db)


def export(db):
    changes = store.select(db)
    for c in changes:
        c.pop("claim", None)
    return {
        "format": "redline-1",
        "changes": changes,
        "runs": [dict(row, details=json.loads(row["details"])) for row in db.execute(
            "SELECT id,state,started,ended,details FROM runs ORDER BY started")],
        "rules": rules(db),
        "drafts": [dict(row) for row in db.execute("SELECT * FROM drafts ORDER BY id")],
        "preferences": preferences(db),
        "maps": [dict(row) for row in db.execute("SELECT * FROM maps")],
    }
