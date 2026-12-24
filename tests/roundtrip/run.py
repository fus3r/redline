"""Run from the clone with a separate cache. Requires Playwright, Chromium and the selected generators."""
import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from urllib.parse import quote

from isolated import ROOT, isolate
from sites import SITES, build, prepare


def scan(name, output):
    pages = {}
    for file in sorted(output.rglob("*.htm*")):
        if file.suffix not in (".html", ".htm"):
            continue
        if b'http-equiv="refresh"' in file.read_bytes()[:2048].lower():
            continue
        rel = file.relative_to(output).as_posix()
        if name == "vitepress" and not rel.startswith(("guide/", "es/guide/")):
            continue
        url = "/" + quote(rel)
        if url.endswith("/index.html"):
            url = url[:-10]
        elif name in ("next", "vitepress"):
            url = url.removesuffix(".html")
        if url in pages:
            raise ValueError(url)
        pages[url] = rel
    result = subprocess.check_output(["node", str(Path(__file__).with_name("scan.cjs")), output],
                                     input=json.dumps(pages).encode())
    return json.loads(result)


@lru_cache(maxsize=2048)
def edits(old, new):
    from redlinelib import source
    return source.hunks(old, new)


def shared_excerpt(url, before, after, copies, titles):
    # A generated summary may join paragraphs or end mid-paragraph. Replay
    # only edits with the same surrounding words. On the edited page itself,
    # only a list of contents or a menu may follow, and only its heading.
    from redlinelib import direct

    patches = set()
    for (old, new), origins in copies.items():
        if url in origins and (url, old) not in titles:
            continue
        if old.startswith(before) and new == after + old[len(before):]:
            return True
        if before.count(old) == 1 and before.replace(old, new) == after:
            return True  # a card or a link that shows a whole title
        for a, b, x, y in edits(old, new):
            start = max(0, a - 25)
            context = old[start:b + 25]
            if len(context) < 30 or before.count(context) != 1:
                continue
            shift = before.index(context) - start
            patches.add((a + shift, b + shift, new[x:y]))
    return bool(patches) and direct.patched(before, patches) == after


def formatting(segs):
    """The elements around each character, numbered in the order in which they come."""
    from redlinelib import verified

    numbers = {}
    return [tuple(numbers.setdefault(n, len(numbers)) for n in path)
            for path in verified.styles({"segs": segs}, "segs", "".join(s[0] for s in segs))]


def exercise(name, cache, work):
    start = time.monotonic()
    isolate(work / "home")
    from redlinelib import direct, server, store

    root = prepare(name, cache, work)
    first = scan(name, build(name, root))
    db = store.connect()
    rows, withheld, kinds = {}, Counter(), Counter()
    for url, blocks in first.items():
        for i, block in enumerate(blocks):
            if "edit" not in block:
                withheld["atom"] += 1
                continue
            data = block["data"]
            data["block"] = server.block_info(data["block"])
            ident = store.insert(db, dict(kind="edit", folder=str(root), site="http://localhost", path=url, data=data))
            rows[ident] = url, i
            kinds[block["edit"]] += 1
    if not rows:
        raise ValueError("No editable blocks")
    print("Planning", len(rows), flush=True, file=sys.stderr)
    plans, errors = direct.plans(db, str(root))
    db.close()
    reasons = {direct.AMBIGUOUS: "ambiguous", direct.MOVED: "moved", direct.MANUAL: "manual", direct.STALE: "missing", direct.OVERLAP: "overlap"}
    for ident, error in errors.items():
        url, i = rows[ident]
        reason = reasons.get(str(error), str(error))
        if reason == "ambiguous" and first[url][i]["data"]["block"]["same"] > 1:
            reason = "repeated"
        errors[ident] = reason
        withheld[reason] += 1
    changes, ranges, copies, titles = {}, defaultdict(list), defaultdict(set), set()
    for ident, (c, plan) in plans.items():
        if ident not in errors:
            changes[rows[ident]] = c["after"]
            copies[c["before"], c["after"]].add(c["path"])
            if c["block"].get("only"):
                titles.add((c["path"], c["before"]))
            ranges[plan.doc].extend(plan.ranges)
    print("Applying", len(changes), flush=True, file=sys.stderr)
    for doc, edits in ranges.items():
        Path(doc.path).write_bytes(direct.patched(doc.raw, edits).encode())
    second = scan(name, build(name, root))
    wrong, shared = [], 0
    for url in sorted(first.keys() | second.keys()):
        old, new = first.get(url, []), second.get(url, [])
        if url not in first or url not in second:
            wrong.append([url, "page added or lost"])
        for i in range(max(len(old), len(new))):
            if i >= min(len(old), len(new)) or old[i]["where"] != new[i]["where"]:
                wrong.append([url, i, "moved"])
                continue
            before, after = old[i]["data"]["before"], new[i]["data"]["before"]
            if (url, i) in changes:
                if changes[url, i] != after:
                    wrong.append([url, i, "edit", changes[url, i], after])
                elif formatting(old[i]["data"]["after_segs"]) != formatting(new[i]["data"]["before_segs"]):
                    wrong.append([url, i, "formatting", old[i]["data"]["after_segs"], new[i]["data"]["before_segs"]])
            elif before != after:
                if shared_excerpt(url, before, after, copies, titles):
                    shared += 1
                else:
                    wrong.append([url, i, "collateral", before, after])
    repo, commit, licence = SITES[name][:3]
    return dict(site=name, repo=repo, commit=commit, licence=licence, pages=len(first),
                blocks=sum(map(len, first.values())), offered=len(changes), withheld=dict(withheld.most_common()),
                wrong=len(wrong), shared=shared, seconds=round(time.monotonic() - start, 1),
                attempts=dict(kinds), failures=wrong,
                offers=[[*rows[k], p.doc.rel, p.first + 1] for k, (_, p) in plans.items() if k not in errors],
                refusals=[[*rows[k], e] for k, e in errors.items()])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cache", type=Path)
    parser.add_argument("sites", nargs="*")
    parser.add_argument("--jobs", type=int, choices=range(1, 5), default=2)
    parser.add_argument("--worker", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    cache = args.cache.resolve()
    if ROOT == cache or ROOT in cache.parents:
        parser.error("Choose a cache outside the repository")
    cache.mkdir(parents=True, exist_ok=True)
    names = args.sites or list(SITES)
    if not set(names) <= SITES.keys() or len(set(names)) != len(names):
        parser.error("Choose distinct sites from " + ", ".join(SITES))
    if args.worker:
        print(json.dumps(exercise(names[0], cache, args.worker)))
        return 0

    def worker(name):
        with tempfile.TemporaryDirectory(dir=cache, prefix=name + "-") as tmp, (cache / (name + ".log")).open("w") as log:
            cmd = [sys.executable, __file__, str(cache), name, "--worker", tmp]
            proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=log)
            if proc.returncode:
                print(name, "FAILED", log.name, flush=True)
                return dict(site=name, error=True)
            result = json.loads(proc.stdout)
            print("{site:11} {pages:5} {blocks:6} {offered:7} {wrong:5} {shared:6} {seconds:6.1f} {withheld}".format(**result),
                  flush=True)
            return result

    print("site        pages blocks offered wrong shared    sec withheld", flush=True)
    with ThreadPoolExecutor(args.jobs) as pool:
        results = list(pool.map(worker, names))
    (cache / "roundtrip.json").write_text(json.dumps(results, indent=2) + "\n")
    return int(any(r.get("error") or r["wrong"] for r in results))


if __name__ == "__main__":
    sys.exit(main())
