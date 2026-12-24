"""Find where a text of the page is written in the project, and what to replace there.

The project reader bounds disk work. The resolver in verified.py maps displayed wording to raw source offsets.
"""
import os
import re
import stat
import time
import unicodedata
from difflib import SequenceMatcher
from functools import cached_property

TEXT = set(""".md .mdx .markdown .mdown .qmd .rmd .txt .rst .adoc .org .typ .tex .html .htm .xhtml .astro .vue .svelte
.jsx .tsx .js .mjs .cjs .ts .mts .cts .py .rb .php .go .r .jl .json .jsonc .json5 .yaml .yml .toml .njk .liquid .hbs .mustache
.ejs .pug .jinja .jinja2 .j2 .twig .erb .haml .xml .po .strings .ipynb .csv .tsv""".split())
SKIP = set("""node_modules venv __pycache__ site-packages bower_components htmlcov _site _book _build _freeze""".split())
# Folders a tool writes, when a file beside them says so. Elsewhere the same names hold the author's own pages.
OUTPUT = {name: re.compile(beside) for names, beside in {
    "dist build out coverage": r"package\.json|[Mm]akefile|pyproject\.toml|setup\.(py|cfg)|conf\.py",
    "public": r"(hugo|config)\.(toml|ya?ml|json)|_config\.ya?ml|gatsby-config\.\w+|archetypes",
    "site": r"mkdocs\.ya?ml",
    "output": r"pelicanconf\.py",
    "target": r"Cargo\.toml|pom\.xml",
    "vendor": r"composer\.json|go\.mod|Gemfile|package\.json",
}.items() for name in names.split()}
CONFIGURED = (".vitepress", ".vuepress")  # The menus of these sites are written in here.
# A page that names its generator is a product too, wherever it was written. Its source is another file.
GENERATED = re.compile(r"""<meta\s[^>]*\bname=["']?generator["']?\s[^>]*?content=["']?(?:astro|bookdown|docusaurus|docutils|eleventy
    |gatsby|hexo|hugo|jekyll|mkdocs|nikola|pelican|quarto|sphinx|starlight|vitepress|vuepress|zola)\b""", re.I | re.X)
# These say what programs and agents do. Their words are no text of a page.
TOOLS = re.compile(r"""(?:AGENTS?|CLAUDE|GEMINI|SKILL)(?:\.[\w-]+)*\.md|copilot-instructions\.md
    |(?:package|composer|turbo|nx|lerna|vercel|firebase|deno|wrangler|project)\.jsonc?
    |(?:netlify|fly|wrangler|pyproject|Cargo|mise|bunfig)\.toml|(?:docker-)?compose(?:[.-][\w.-]*)?\.ya?ml
    |(?:Taskfile|lefthook|serverless|cloudbuild|appveyor|pnpm-workspace|action|[\w-]+-pipelines?)\.ya?ml
    |(?:playwright|cypress|webpack|rollup|vite|vitest|jest|eslint|prettier|babel|postcss|lint-staged)\.config\.\w+
    |(?:gulpfile|Gruntfile)(?:\.\w+)+""", re.X)
ANY_CASE = re.compile(TOOLS.pattern, re.X | re.I)                # at the root: many disks do not tell claude.md from CLAUDE.md
MAX_FILE, MAX_TOTAL, MAX_SECONDS = 3_000_000, 60_000_000, 6.0

WORD = re.compile(r"[^\W_]+")
PIECE = re.compile(r"\d+(?:[.,\u00a0\u202f]\d+)*|[^\W\d_]+[’']?|\s+|.", re.S)
SENTENCE = re.compile(r"(?<=[.!?…])[\s\u00a0\u202f]+(?=[^\W\d_a-zà-ÿ]|[«“\"(])")


def words(text):
    return [w.casefold() for w in WORD.findall(unicodedata.normalize("NFC", text))]


# ---------------------------------------------------------------- before and after

def hunks(before, after):
    """Changed stretches as (start, end, start, end) in characters; neighbours joined by a mere space are one."""
    a, b = PIECE.findall(before), PIECE.findall(after)
    pa, pb = [0], [0]
    for piece in a:
        pa.append(pa[-1] + len(piece))
    for piece in b:
        pb.append(pb[-1] + len(piece))
    out = []
    for tag, i1, i2, j1, j2 in SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if tag == "equal":
            continue
        if out and not "".join(a[out[-1][1]:i1]).strip(" \u00a0\u202f"):
            out[-1] = (out[-1][0], i2, out[-1][2], j2)
        else:
            out.append((i1, i2, j1, j2))
    return [(pa[i1], pa[i2], pb[j1], pb[j2]) for i1, i2, j1, j2 in out]


def excerpt(text, start, end):
    """The whole sentences around text[start:end]."""
    cuts = [0] + [m.end() for m in SENTENCE.finditer(text)] + [len(text)]
    a = max(c for c in cuts if c <= max(0, min(start, len(text) - 1)))
    b = min((c for c in cuts if c >= end and c > a), default=len(text))
    return text[a:b].strip()


def focus(before, after, limit=420):
    """(before, after, shortened): only the sentences that changed when the paragraph is long."""
    if max(len(before), len(after)) <= limit:
        return before, after, False
    found = hunks(before, after)
    if not found:
        return before, after, False
    x = excerpt(before, found[0][0], found[-1][1]), excerpt(after, found[0][2], found[-1][3])
    return x[0], x[1], x != (before, after)


# ---------------------------------------------------------------- the project's files

# Plain .js files can hold the markup of a component too.
JSX = re.compile(r"(?:\breturn|=>|[(\[{,?:=&|])\s*<(?:>|[A-Za-z][\w.]*(?:\s[^<>]*)?>)")


class Doc:
    def __init__(self, root, path, raw, stamp=None):
        self.path, self.raw = path, raw
        self.rel = os.path.relpath(path, root)
        self.stamp = stamp
        self.ext = os.path.splitext(path)[1].lower()
        if self.ext in (".js", ".mjs", ".cjs") and len(raw) < 300_000 and ("</" in raw or "/>" in raw) and JSX.search(raw):
            self.ext = ".jsx"
        self.views = self.tokens = self.offsets = self.literals = None      # filled by verified.py when a search needs them

    @cached_property
    def generated(self):
        return self.ext in (".html", ".htm") and bool(GENERATED.search(self.raw[:20000]))

    @cached_property
    def page(self):
        from .routes import content_path
        return content_path(self)


def built(name, beside):
    """A folder that a tool fills, judging by the names beside it."""
    return name in SKIP or name in OUTPUT and any(OUTPUT[name].fullmatch(n) for n in beside)


def read_folder(folder, previous=()):
    """The text files of a project, and whether a limit left some of them out."""
    cached = {doc.path: doc for doc in previous}
    start, total, docs, partial = time.time(), 0, [], False
    for base, dirs, names in os.walk(folder):
        beside = names + dirs
        dirs[:] = [] if "pyvenv.cfg" in names else sorted(
            d for d in dirs if not built(d, beside) and (not d.startswith(".") or d in CONFIGURED)
            and not (d in ("dist", "cache", "temp") and os.path.basename(base) in CONFIGURED))
        first = len(docs)
        for name in sorted(names):
            if (os.path.splitext(name)[1].lower() not in TEXT or name.startswith(".") or name.endswith("-lock.json")
                    or (ANY_CASE if base == folder else TOOLS).fullmatch(name)):
                continue
            path = os.path.join(base, name)
            try:
                info = os.lstat(path)
                size = info.st_size
                if not stat.S_ISREG(info.st_mode) or size > MAX_FILE:
                    continue
                if total + size > MAX_TOTAL:
                    partial = True
                    continue
                stamp = (size, info.st_mtime_ns, info.st_ctime_ns)
                old = cached.get(path)
                if old and old.stamp == stamp:
                    docs.append(old)
                    total += size
                    continue
                with open(path, "rb") as f:
                    raw = f.read()
            except OSError:
                continue
            # A custom notes folder can sit inside the project. Its quotes are copies.
            if b"\0" in raw[:4096] or raw.startswith(b'---\nschema: "redline-note-1"\n'):
                continue
            total += size
            docs.append(Doc(folder, path, raw.decode("utf-8", "replace"), stamp))
        if base != folder and any(d.generated and d.rel.endswith(("/index.html", "/index.htm")) for d in docs[first:]):
            del docs[first:]                                    # a built site, with its search index and its assets
            dirs[:] = []
        if time.time() - start > MAX_SECONDS and dirs:
            partial = True
            break
    return [d for d in docs if not d.generated], partial


class Project:
    """The text files of one folder, read once for all the changes of a listing."""

    def __init__(self, folder):
        self.folder = folder
        self._docs = None
        self.partial = False
        self.graphs = {}
        self.pages = {}
        self._files = None

    @property
    def docs(self):
        if self._docs is None:
            self._docs, self.partial = read_folder(self.folder) if self.folder and os.path.isdir(self.folder) else ([], False)
        return self._docs

    @property
    def files(self):
        if self._files is None:
            self._files = {d.rel: d for d in self.docs}
        return self._files

    def refresh(self):
        docs, self.partial = read_folder(self.folder, self._docs or ())
        changed = docs != self._docs
        if changed:
            self.pages.clear()
            self._files = None
        if changed and self.graphs:
            from .routes import CONFIGS
            old = {d.rel: d for d in self._docs}
            new = {d.rel: d for d in docs}
            # Added/deleted files can change routes, implicit imports or glob membership.
            if old.keys() != new.keys() or any(old.get(k) != new.get(k) for k in (*CONFIGS, "tsconfig.json")):
                self.graphs.clear()
            else:
                self.graphs = {k: g for k, g in self.graphs.items() if all(new[d.rel] is d for d in g.docs)}
        self._docs = docs
        return changed

    def candidates(self, url):
        from .routes import candidates
        return candidates(self, url)

    def locate(self, change):
        """Use the same route evidence in the desk, CLI and direct writer."""
        from .routes import completed, folder
        scope = self.candidates(change.get("path", ""))
        found = self.look(scope, change)
        if found.get("reason") == "not found" and not scope.reason and completed(scope.docs):
            found = self.look(folder(self, "completed by other files"), change)
        return found

    @staticmethod
    def look(scope, change):
        from .verified import find
        block = change.get("block") or {}
        if change.get("kind", "edit") == "edit":
            found = find(scope, change["before"], change["after"], "", "", block, change=change)
        else:
            found = find(scope, change["before"], None, block.get("prev", ""), block.get("next", ""), block)
        if scope.reason:
            found["fallback"] = scope.reason
        return found

    def find(self, before, after=None, prev="", next_="", limit=4, block=None):
        from .verified import find
        return find(self, before, after, prev, next_, block or {})
