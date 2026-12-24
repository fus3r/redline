"""Owner-only review origin. The fragment credential never appears in an HTTP URL."""

import hashlib
import hmac
from pathlib import Path

from . import editorial, store

ASSETS = Path(__file__).resolve().parents[1] / "review"
FILES = {
    "/review": ("index.html", "text/html; charset=utf-8"),
    "/language.js": ("../extension/language.js", "text/javascript; charset=utf-8"),
    "/review.js": ("review.js", "text/javascript; charset=utf-8"),
    "/review.css": ("review.css", "text/css; charset=utf-8"),
}
HEADERS = (
    (
        "Content-Security-Policy",
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
        "frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    ),
    ("Referrer-Policy", "no-referrer"),
    ("Cross-Origin-Resource-Policy", "same-origin"),
    ("X-Frame-Options", "DENY"),
)


def key(secret):
    return hmac.new(secret.encode(), b"redline owner review", hashlib.sha256).hexdigest()


def address(server):
    return "http://127.0.0.1:%d/review#%s" % (server.server_address[1], key(server.key))


def api(msg):
    db = store.connect()
    try:
        op = msg.get("op")
        # Managed runs belong to the owner origin. The article API never dispatches.
        from . import direct, history, runner
        if op == "edits":
            rows = store.select(db, "kind='edit' AND state IN ('saved','sent')", tail="ORDER BY id DESC")
            return {"edits": direct.listing(db, rows)}
        if op == "apply":
            if type(msg.get("id")) is not int or not isinstance(msg.get("proof"), str):
                raise ValueError(direct.CHANGED)
            return history.detail(db, direct.apply(db, msg["id"], msg["proof"]))
        if op == "history":
            return {"runs": history.listing(db)}
        if op in ("run-diff", "undo-run", "redo-run"):
            ident = msg.get("id")
            if set(msg) != {"op", "id"} or not isinstance(ident, str):
                raise ValueError("Choose a finished run from History.")
            if op == "run-diff":
                return history.detail(db, ident)
            return history.reverse(db, ident, op.split("-")[0])
        if op == "run-notes":
            return runner.overview(db)
        if op in ("prepare-run", "dispatch"):
            return runner.review_run(db, msg)
        if op == "run-status":
            return runner.status(db)
        if op == "cancel-run":
            return runner.cancel(db, msg.get("id"))
        db.execute("BEGIN")
        if op == "decide":
            editorial.decide(db, msg)
        elif op == "preferences":
            editorial.set_preferences(db, msg)
        elif op == "export":
            return editorial.export(db)
        elif op != "list":
            raise ValueError("Unknown review operation.")
        db.commit()
        return {
            "rules": editorial.rules(db),
            "drafts": editorial.history(db),
            "preferences": editorial.preferences(db),
        }
    finally:
        db.close()
