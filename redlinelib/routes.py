"""Resolve a page against the project's indexed files, without running project code."""

from dataclasses import dataclass
import fnmatch
import json
import posixpath as path
import re
from urllib.parse import unquote, urlsplit

MODULES = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".astro", ".mdx", ".json")
CONFIGS = ("src/content.config.ts", "src/content/config.ts")
FRONT = re.compile(r"\A---[ \t]*\r?\n(.*?)^---[ \t]*\r?$", re.S | re.M)
PLUS = re.compile(FRONT.pattern.replace("---", r"\+\+\+"), re.S | re.M)       # the same in TOML
COMMENTS = re.compile(r"""("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|//[^\n]*|/\*.*?\*/""", re.S)
IMPORT = (
    r"""\b(?:import\s*(?:\(\s*|(?:[\w$*, \t\n\r]+(?:\{[^}]*\})?\s*|\{[^}]*\}\s*)from\s*)?"""
    r"""|export\s+(?:\*|\{[^}]*\})\s*from\s*)['"]([^'"]+)['"]"""
)
# Do not follow import declarations quoted in example strings.
IMPORT = re.compile(IMPORT + "|" + COMMENTS.pattern, re.S)
GLOB = re.compile(r"""(Object\.keys\s*\(\s*)?(?:import\.meta|Astro)\.glob\s*\(\s*(\[[^\]]+\]|'[^']+'|"[^"]+")""")
STRING = re.compile(r"""['"]([^'"]+)['"]""")


@dataclass
class Scope:
    docs: list
    reason: str = ""      # Why the page's own files are unknown. The whole folder is searched then.
    pages: dict = None
    partial: bool = False


def folder(project, reason):
    return Scope(project.docs, reason, project.pages, project.partial)


def completed(docs):
    """One HTML file that others fill in: a template, or a shell with next to no words, as in a Vite project."""
    if len(docs) != 1 or docs[0].ext not in (".html", ".htm"):
        return False
    raw = docs[0].raw
    if re.search(r"\{%|\{\{|<%|\A(?:---|\+\+\+)\s*\n", raw):
        return True
    own = re.sub(r"<!--.*?-->|<(script|style|head|noscript|template)\b[^>]*>.*?</\1\s*>|<[^>]*>", " ", raw, flags=re.I | re.S)
    return len(re.findall(r"\w+", own)) < 20


def static(files, route):
    # A file in public/ is served at the root. When a generator writes that folder, it is not in the index.
    for base in ("", "public"):
        for name in (path.join(base, route), path.join(base, route + ".html"), path.join(base, route, "index.html")):
            if name.endswith((".html", ".htm")) and name in files:
                return name, ""


def astro(files, route):
    base = path.join("src/pages", route)
    for name in (base + ".astro", path.join(base, "index.astro")):
        if name in files:
            return name, ""
    matches = []
    for name in files:
        if not name.startswith("src/pages/") or not name.endswith(".astro") or "[" not in name:
            continue
        pattern = name[len("src/pages/") : -6].removesuffix("/index")
        parent, part = path.split(pattern)
        if not re.fullmatch(r"\[(?:\.\.\.)?\w+\]", part) or not (route + "/").startswith(
            parent + "/" if parent else ""
        ):
            continue
        slug = route[len(parent) :].strip("/")
        rest = part.startswith("[...")
        if rest or (slug and "/" not in slug):
            matches.append(((len(parent), not rest), name, slug))
    if matches:
        matches.sort(reverse=True)
        if len(matches) > 1 and matches[0][0] == matches[1][0]:
            raise ValueError("ambiguous dynamic route")
        return matches[0][1:]


RESOLVERS = (static, astro)


def uncomment(code):
    return COMMENTS.sub(lambda m: m[1] or " ", code)


def aliases(files):
    config = files.get("tsconfig.json")
    if not config:
        return []
    options = json.loads(re.sub(r",\s*([}\]])", r"\1", uncomment(config.raw))).get("compilerOptions", {})
    return [
        (re.compile(re.escape(key).replace(r"\*", "(.*)")), path.join(options.get("baseUrl", "."), target))
        for key, targets in options.get("paths", {}).items()
        for target in targets
    ]


def resolve(files, mappings, parent, spec):
    spec = spec.partition("?")[0]
    if spec.startswith((".", "/")):
        roots = [path.join(parent, spec) if not spec.startswith("/") else spec[1:]]
    else:
        roots = [
            dest.replace("*", m[1] if m.groups() else "")
            for regex, dest in mappings
            if (m := regex.fullmatch(spec))
        ]
    for root in roots:
        root = path.normpath(root)
        for name in [root] + [base + ext for base in (root, root + "/index") for ext in MODULES]:
            if name in files:
                return name
    # Bare package imports and non-text assets do not lead to project prose.
    if roots and path.splitext(spec)[1] not in {
        ".css",
        ".scss",
        ".sass",
        ".less",
        ".png",
        ".jpg",
        ".svg",
        ".webp",
        ".woff2",
    }:
        raise ValueError("unresolved import " + spec)


def glob(files, base, pattern):
    """Match only names in the index. A single * never crosses directories."""
    pattern = path.normpath(pattern[1:] if pattern.startswith("/") else path.join(base, pattern))
    brace = re.search(r"\{([^{}]+)\}", pattern)
    if brace:
        return set().union(
            *(
                glob(files, "", pattern[: brace.start()] + item + pattern[brace.end() :])
                for item in brace[1].split(",")
            )
        )
    parts = pattern.split("/")

    def match(i, names):
        if i == len(parts):
            return not names
        if parts[i] == "**":
            return any(match(i + 1, names[k:]) for k in range(len(names) + 1))
        return names and fnmatch.fnmatchcase(names[0], parts[i]) and match(i + 1, names[1:])

    return {name for name in files if match(0, name.split("/"))}


def collection(files, name, slug):
    config = next((files[k] for k in CONFIGS if k in files), None)
    base, patterns = "src/content/" + name, ["**/*"]
    if config:
        code = uncomment(config.raw)
        declarations = list(
            re.finditer(r"""(?:\bconst\s+|['"]?)([\w-]+)['"]?\s*[:=]\s*defineCollection\s*\(""", code)
        )
        for i, declaration in enumerate(declarations):
            if declaration[1] != name:
                continue
            body = code[declaration.end() : declarations[i + 1].start() if i + 1 < len(declarations) else None]
            folder = re.search(r"""\bbase\s*:\s*['"]([^'"]+)""", body)
            if folder:
                base = folder[1]
            pattern = re.search(r"""\bpattern\s*:\s*(\[[^\]]+\]|'[^']+'|"[^"]+")""", body)
            if pattern:
                patterns = STRING.findall(pattern[1])
            break
    members = expand(files, base, patterns)
    if not members:
        raise ValueError("unresolved collection " + name)
    if slug:
        exact = [f for f in members if path.splitext(path.relpath(f, base))[0] in (slug, slug + "/index")]
        if len(exact) == 1:
            return exact
    return members


def expand(files, parent, patterns):
    included, excluded = set(), set()
    for pattern in patterns:
        (excluded if pattern.startswith("!") else included).update(glob(files, parent, pattern.removeprefix("!")))
    return included - excluded


def graph(files, page, slug):
    if page.endswith((".htm", ".html")):
        return Scope([files[page]])
    mappings = aliases(files)
    pending, visited, collections = {page}, set(), set()
    content = unknown = False
    while pending or unknown or (content and not collections):
        if not pending:
            # render(entry) can be supplied by a different module. Only after
            # visiting every import do we know whether the collection is known.
            names = {p.split("/")[2] for p in files if p.startswith("src/content/") and p.count("/") >= 3}
            for key in CONFIGS:
                if key in files:
                    names.update(re.findall(r"(\w+)\s*[:=]\s*defineCollection\(", uncomment(files[key].raw)))
            if not names:
                raise ValueError("unknown content collection")
            for key in names:
                pending.update(collection(files, key, ""))
            collections.update(names)
            unknown = False
        name = pending.pop()
        if name in visited:
            continue
        visited.add(name)
        doc = files[name]
        if doc.ext not in MODULES or doc.ext == ".json":
            continue
        code = doc.raw
        if doc.ext == ".astro":
            front = FRONT.match(code)
            code = front[1] if front else ""
        code = uncomment(code)
        parent = path.dirname(name)
        for match in IMPORT.finditer(code):
            spec = match[1]
            if not spec:
                continue
            if spec == "astro:content":
                content = True
                calls = re.findall(
                    r"""\b(?:getCollection|getEntry|getEntries)\s*\(\s*(?:\{\s*collection\s*:\s*)?['"]([^'"]+)""",
                    code,
                )
                if len(calls) < len(re.findall(r"\b(?:getCollection|getEntry|getEntries)\s*\(", code)):
                    unknown = True
                for key in set(calls) - collections:
                    pending.update(collection(files, key, slug))
                    collections.add(key)
            elif dep := resolve(files, mappings, parent, spec):
                pending.add(dep)
        globs = GLOB.findall(code)
        for keys_only, values in globs:
            matched = expand(files, parent, STRING.findall(values))
            # Object.keys(import.meta.glob(...)) observes directory membership only.
            # The lazy modules themselves cannot contribute rendered strings.
            if not keys_only:
                pending.update(matched)
        if len(globs) != len(re.findall(r"(?:import\.meta|Astro)\.glob\s*\(", code)):
            raise ValueError("nonliteral glob in " + name)
    return Scope([files[k] for k in sorted(visited)])


def candidates(project, url):
    files = project.files
    try:
        route = unquote(urlsplit(url).path).strip("/")
        if ".." in route.split("/") or not url:
            raise ValueError("no page path")
        for resolver in RESOLVERS:
            result = resolver(files, route)
            if result:
                if result not in project.graphs:
                    project.graphs[result] = graph(files, *result)
                return project.graphs[result]
        raise ValueError("no route for " + route)
    except (ValueError, TypeError, AttributeError) as exc:
        return folder(project, str(exc))


def draft(doc):
    front = FRONT.match(doc.raw)
    return any(p in ("drafts", "_drafts") for p in doc.rel.split("/")[:-1]) or (
        front and re.search(r"^(?:draft:\s*true|published:\s*false)\b", front[1], re.I | re.M)
    )


def content_path(doc):
    """Recognize ordinary content pages. Never discard a possible include or a draft."""
    from .verified import MARKDOWN
    if doc.ext not in MARKDOWN:
        return
    parts = path.splitext(doc.rel)[0].split("/")
    if any(p.lower() in {"includes", "partials", "components", "layouts", "snippets", "draft", "drafts"}
           or p.startswith("_") and p not in {"_posts", "_index"} for p in parts):
        return
    front = FRONT.match(doc.raw)
    if draft(doc):
        return
    slug = ""
    if front:
        for key, value in re.findall(r"^(slug|permalink|url):[ \t]*(.+)$", front[1], re.M):
            value = value.strip().strip("'\"")
            if not re.fullmatch(r"[\w./%-]+", value):
                return
            if key != "slug" or value.startswith("/"):
                return unquote(value).strip("/").removesuffix(".html").removesuffix("/index")
            slug = value
    while len(parts) > 1 and parts[0] in ("src", "content", "pages", "docs", "_posts"):
        parts.pop(0)
    parts = [re.sub(r"^(?:\d{4}-\d\d-\d\d-|\d+[-_. ])", "", p) for p in parts]
    if parts[-1].lower() in ("index", "_index", "readme") or parts[-2:-1] == parts[-1:]:
        parts.pop()
    if slug:
        parts[-1:] = [slug]
    return "/".join(parts)


def own_page(scope, change):
    url = change.get("path", "")
    if not url or scope.pages is None:
        return
    try:
        route = unquote(urlsplit(url).path).strip("/").removesuffix(".html")
    except ValueError:
        return
    if ".." in route.split("/"):
        return
    route = re.sub(r"(^|/)(?:index|_index|README)$", "", route)
    route = re.sub(r"(^|/)\d{4}/\d\d/\d\d/", r"\1", route)
    lang = (change.get("lang") or "").lower().split("-")[0]
    key = route, lang
    if key not in scope.pages:
        candidates = []
        endpoint = route.removeprefix(lang + "/") if lang else route
        for doc in scope.docs:
            name = doc.page
            if name is None:
                continue
            if lang and name.startswith(lang + "/"):
                name = name[len(lang) + 1:]
            if name == endpoint or ("/" in endpoint and name == endpoint.split("/", 1)[1]):
                candidates.append(doc)
        scope.pages[key] = candidates[0] if len(candidates) == 1 else None
    return scope.pages[key]
