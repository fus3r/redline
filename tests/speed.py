"""Measure one open edit on cold and polling paths, then click its proof."""
from pathlib import Path
import statistics
import tempfile
import time

from roundtrip.isolated import isolate


def measure(db, root, size):
    from redlinelib import direct, store

    folder = root / str(size)
    for i in range(size):
        section = folder / str(i // 100)
        if i % 100 == 0:
            section.mkdir(parents=True)
        words = f"Read **chapter** number {i} before the next exercise."
        path = section / f"{i}.md"
        path.write_text(f"# Installation\n\n{words}\n")
    before = words.replace("**", "")
    after = before.replace("Read", "Finish")
    ident = store.insert(db, dict(kind="edit", folder=str(folder), path="/article/", site="http://localhost",
                                  data=dict(before=before, after=after, block=dict(tag="p", same=1))))
    rows = [store.get(db, ident)]
    start = time.monotonic()
    offers = direct.offers(db, rows)
    cold = time.monotonic() - start
    polls = []
    cpu = time.process_time()
    start = time.monotonic()
    for i in range(1, 5):
        time.sleep(max(0, start + 3 * i - time.monotonic()))
        tick = time.monotonic()
        assert direct.offers(db, rows) == offers
        polls.append((time.monotonic() - tick) * 1000)
    load = (time.process_time() - cpu) / 12
    start = time.monotonic()
    direct.apply(db, ident, offers[ident][1]["proof"])
    write = time.monotonic() - start
    assert path.read_text().endswith(words.replace("Read", "Finish") + "\n")
    print(f"{size:6} {1000*cold:9.1f} {statistics.median(polls):9.1f} {max(polls):8.1f} {load:8.2%} {1000*write:9.1f}", flush=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp).resolve()
        isolate(root / "home")
        from redlinelib import store

        db = store.connect()
        print(" files   cold ms median ms   max ms poll CPU  apply ms")
        for size in (100, 2000, 20000):
            measure(db, root, size)
        db.close()
