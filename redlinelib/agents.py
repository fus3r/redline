"""Local profile names for the Notes view. This module never starts an agent."""

import json
from pathlib import Path
import re

from . import adapters, store

PROFILES = [
    {"id": "claude", "label": "Claude Code", "provider": "claude", "model": None, "effort": None},
    {"id": "codex", "label": "Codex", "provider": "codex", "model": None, "effort": None},
]
EFFORTS = {"claude": (None, "low", "medium", "high", "xhigh", "max"),
           "codex": (None, "minimal", "low", "medium", "high", "xhigh")}


def validate(config):
    if not isinstance(config, dict) or set(config) != {"default", "profiles"} or not isinstance(config["profiles"], list):
        raise ValueError("agents.json needs a default ID and a profiles list.")
    ids = set()
    for profile in config["profiles"]:
        if not isinstance(profile, dict) or set(profile) != {"id", "label", "provider", "model", "effort"}:
            raise ValueError("Each agents.json profile needs only id, label, provider, model and effort.")
        provider = profile["provider"]
        if not isinstance(provider, str) or provider not in EFFORTS:
            raise ValueError("agents.json allows only claude or codex as a provider.")
        if profile["effort"] not in EFFORTS[provider]:
            raise ValueError("Invalid effort in agents.json.")
        for key in ("id", "model"):
            value = profile[key]
            if key == "model" and value is None:
                continue
            if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]*", value):
                raise ValueError("Invalid %s in agents.json." % key)
        label = profile["label"]
        if not isinstance(label, str) or not label.strip() or not label.isprintable():
            raise ValueError("Each profile needs a label in agents.json.")
        if profile["id"] in ids:
            raise ValueError("Use distinct profile IDs in agents.json.")
        ids.add(profile["id"])
    if not isinstance(config["default"], str) or config["default"] not in ids:
        raise ValueError("Choose an existing default profile in agents.json.")
    return config


def load():
    path = Path(store.HOME) / "agents.json"
    try:
        if not path.exists():
            store.ensure_home()
            default = next((p for p in PROFILES if adapters.executable(p["provider"])), PROFILES[0])
            data = json.dumps({"default": default["id"], "profiles": PROFILES}, indent=2) + "\n"
            store.atomic_write(path, data.encode(), create=True)
        return validate(json.loads(path.read_text(encoding="utf-8")))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise ValueError("Could not read agents.json. %s" % exc) from exc
