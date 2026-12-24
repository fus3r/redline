"""Rendered literals with offsets back into the original file. Never turn a near match into a location."""

from array import array
import bisect
import html
import json
import os.path
import re
import unicodedata
from functools import lru_cache
from . import source

MARKUP = {".html", ".htm", ".xhtml", ".vue", ".svelte", ".astro", ".jsx", ".tsx", ".mdx"}
MARKDOWN = {".md", ".mdx", ".markdown", ".mdown", ".qmd", ".rmd"}
COMPONENT = {".vue", ".svelte", ".astro", ".jsx", ".tsx", ".mdx"}
SCRIPT = {".ts", ".js", ".mjs", ".cjs", ".mts", ".cts"}
PLAIN = {".txt", ".rst", ".adoc", ".org", ".typ", ".tex"}
ESCAPED_QUOTE = re.compile(r"""(?<!\\)\\['"]""")
# A page never shows its <title>, so words there are not a second place for a heading.
STRUCT = re.compile(
    r"""<!--.*?-->|<(?P<raw>script|style|title)\b[^>]*>.*?</(?P=raw)\s*>|</?[A-Za-z][\w:.-]*(?:\s+(?:"[^"]*"|'[^']*'|[^'">])*)?\s*/?>"""
    r"""|&(?:\#\w+|\w+);|\{["'] ["']\}|\{[^{}\n]+\}""",
    re.I | re.S,
)
# React shows nothing for a line break beside a tag or a brace.
JSX = re.compile(r"(?<=[>}])\s*?\n\s*|[ \t\r]*\n\s*(?=[<{])|" + STRUCT.pattern, re.I | re.S)
# `code`, ``code`` and <links> show their characters as they are written.
VERBATIM = re.compile(
    r"""(?<![`\\])`(?!`)(?:[^`\n]|\n(?!\s*\n))+`(?!`)|(?<![`\\])``(?!`)(?:[^\n]|\n(?!\s*\n))+?(?<!`)``(?!`)"""
    r"""|<(?:https?://|mailto:)[^<>\s]+>|<[\w.+-]+@[\w.-]+>""", re.I)
WORDS, TARGET = r"(?:[^\[\]\n]|\[[^\[\]\n]*\]|\n(?!\s*\n))+", r"\((?:[^()\n]|\([^()\n]*\))*\)"
NAMED = r"\[(?:[^\[\]\n]|\n(?!\s*\n))*\]"
PROSE = r"\\[\n!-/:-@\[-`{-~]|" + VERBATIM.pattern + (
    r"|!?\[(?=" + WORDS + r"\](?:" + TARGET + "|" + NAMED + r"))|\]" + TARGET + r"|\]" + NAMED +
    r"|(?m:^[ \t]{0,3}(?:>[ \t]?)+)|\*+(?=[^\s*])|(?<=[^\s*])\*+|__|~~|(?<![\w\\])_(?=[^\s_])|(?<=[^\s_\\])_(?!\w)|(?<=\w)\[(?=\d+\])|") + STRUCT.pattern
REFERENCE = re.compile(r"\[(" + WORDS + r")\](?:\[\]|(?![\[(]))")
DEFINED = re.compile(r"^ {0,3}\[(?!\^)([^\[\]\n]+)\]:[ \t]*\S", re.M)
NOTED = re.compile(r"^ {0,3}\[\^([^\[\]\s]+)\]:", re.M)
NOTE = r"(?:(?<=\S)|(?!\[\^[^\[\]\s]+\]:))\[\^(%s)\]"            # its mention in a sentence, not its own text
MARKDOWN_TOKENS = re.compile(PROSE, re.I | re.S)
BLOCK = re.compile(r"</?(?:p|div|h[1-6]|td|th|li|section|article|script|style|title|nav|button|figure)\b", re.I)
KEY_END = re.compile(r"\s*:")
STR = re.compile(r'"(?:\\.|[^"\\])*"', re.S)
PUNCT = str.maketrans({"’": "'", "‘": "'", "“": '"', "”": '"', "–": "-", "—": "-", "‑": "-"})


def normal(chars):
    """Whitespace, quotes and dashes in one form, because a generator sets them its own way: -- can be shown as –, ... as …"""
    out, offsets = [], []
    for c, lo, hi in chars:
        v = " " if c.isspace() else c.translate(PUNCT)
        if v in " -" and out and out[-1] == v:
            offsets[-1] = (offsets[-1][0], hi)
        elif v == "." and out[-2:] == [".", "."]:
            out[-2:], offsets[-2:] = ["…"], [(offsets[-2][0], hi)]
        else:
            out.append(v)
            offsets.append((lo, hi))
    return "".join(out), offsets


def literal(s, off=0):
    return [(v, off + i, off + i + 1) for i, v in enumerate(s)]


def displayed(token, ext):
    if ext in SCRIPT:
        return token[1]
    if ext in MARKDOWN:
        if token[0] == "\\":
            return token[1]
        if VERBATIM.fullmatch(token):
            return token[2:-2].strip(" ") if token.startswith("``") else token[1:-1]
        if token.lstrip(" ")[:1] in tuple("*_~[]!>") or not token.strip(" \t>"):
            return ""
    if token.startswith("<"):
        return "\0" if BLOCK.match(token) else " " if token.lower().startswith("<br") else ""
    if token.startswith("&"):
        return html.unescape(token)
    if token in ('{" "}', "{' '}"):
        return " "
    if token.startswith("{/*") or ext in (".jsx", ".tsx") and token.isspace():
        return ""
    return "\0" if ext in {".jsx", ".tsx", ".astro", ".vue", ".svelte", ".mdx", ".qmd"} else token


def shown(m, ext):
    """What a page has in the place of a token."""
    if m.lastgroup and m.lastgroup.startswith("note"):
        return m.lastgroup[4:]
    if ext in MARKDOWN and m[0][0] in "*_~":
        # With no other mark of its kind in the paragraph, it is a character like any other.
        text, at, end = m.string, m.start(), m.end()
        a, b = text.rfind("\n\n", max(0, at - 5000), at), text.find("\n\n", end, end + 5000)
        if text.count(m[0][0], a if a >= 0 else max(0, at - 5000), b if b >= 0 else end + 5000) == end - at:
            return m[0]
    return displayed(m[0], ext)


def named(label):
    """The name of a link, which can go on in the next line of a paragraph or of a quote."""
    return " ".join(re.sub(r"\n[ \t]*(?:>[ \t]*)+", "\n", label).split()).casefold()


def tokens(ext, raw=""):
    """What a page does not show as written. raw: a Markdown file, for the [links] and the notes that it defines."""
    if ext in SCRIPT:
        return ESCAPED_QUOTE
    if ext in MARKDOWN:
        links, notes = {named(m[1]) for m in DEFINED.finditer(raw)}, {m[1] for m in NOTED.finditer(raw)}
        own = []
        if notes:
            # A page numbers its notes in the order of their first mention.
            order = [n for n in dict.fromkeys(m[1] for m in re.finditer(NOTE % r"[^\[\]\s]+", raw)) if n in notes]
            own += ["(?P<note%d>%s)" % (i, NOTE.replace("(%s)", re.escape(n))) for i, n in enumerate(order, 1)]
        if links:
            labels = sorted({re.escape(m[1]) for m in (*DEFINED.finditer(raw), *REFERENCE.finditer(raw)) if named(m[1]) in links})
            own += [r"^ {0,3}\[(?!\^)[^\[\]\n]+\]:[ \t]*\S[^\n]*", r"\[(?=(?:" + "|".join(labels) + r")\](?![\[(]))",
                    r"\](?:" + "|".join(r"(?<=\[" + label + r"\])" for label in labels) + r")(?![\[(])"]
        return re.compile("|".join((*own, PROSE)), re.I | re.S | re.M) if own else MARKDOWN_TOKENS
    if ext in MARKUP:
        return JSX if ext in (".jsx", ".tsx") else STRUCT


def rule(doc):
    if doc.tokens is None:
        doc.tokens = tokens(doc.ext, doc.raw)
    return doc.tokens


def cuts(text, pattern, ext):
    """The text in stretches: (start, end, None) is shown as written, (start, end, new) is shown as new."""
    at = 0
    for m in pattern.finditer(text) if pattern else ():
        new = shown(m, ext)
        if new == m[0]:
            continue
        yield at, m.start(), None
        at = m.end()
        if ext in MARKDOWN and VERBATIM.fullmatch(m[0]):
            inner = m.start() + m[0].index(new)
            yield m.start(), inner, ""
            yield inner, inner + len(new), None
            yield inner + len(new), at, ""
        else:
            yield m.start(), at, new
    yield at, len(text), None


def display(chars, ext, pattern=None):
    result = []
    for a, b, new in cuts("".join(c[0] for c in chars), pattern or tokens(ext), ext):
        result.extend(chars[a:b] if new is None else ((c, chars[a][1], chars[b - 1][2]) for c in new))
    return result


def translation_text(chars):
    # i18next Trans uses paired, numbered tags for inline components.
    text = "".join(c for c, _, _ in chars)
    if "</" not in text:
        return chars
    skip = [
        m for m in re.finditer(r"</?(\d+)>", text) if "<" + m[1] + ">" in text and "</" + m[1] + ">" in text
    ]
    result, start = [], 0
    for m in skip:
        result.extend(chars[start : m.start()])
        start = m.end()
    return result + chars[start:]


def json_views(raw, notebook):
    # The decoder identifies values and paths. Keep raw string escapes mapped to source columns.
    decoder = json.JSONDecoder()
    ws = re.compile(r"\s*")
    pos = lambda i: ws.match(raw, i).end()

    def string_at(i):
        match = STR.match(raw, i)
        if not match:
            raise ValueError("JSON string")
        chars = []
        for m in re.finditer(
            r"\\u[dD][89aAbB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}|\\u[0-9a-fA-F]{4}|\\.|[^\\]",
            raw[i + 1 : match.end() - 1],
            re.S,
        ):
            unit = m[0]
            val = json.loads('"' + unit + '"') if unit.startswith("\\") else unit
            chars.extend((c, i + 1 + m.start(), i + 1 + m.end()) for c in val)
        return chars, match.end()

    def walk(i, path):
        i = pos(i)
        if (
            notebook
            and path
            and (
                path[0] != "cells"
                or len(path) >= 2
                and (cells[path[1]].get("cell_type") != "markdown" or len(path) >= 3 and path[2] != "source")
            )
        ):
            return decoder.raw_decode(raw, i)[1]
        if raw[i] == '"':
            chars, end = string_at(i)
            values.append((path, chars))
            return end
        if raw[i] not in "[{":
            return decoder.raw_decode(raw, i)[1]
        obj = raw[i] == "{"
        i, n = pos(i + 1), 0
        while raw[i] not in "}]":
            key = n
            if obj:
                key, i = decoder.raw_decode(raw, i)
                i = pos(i) + 1
            i = pos(walk(i, path + (key,)))
            if raw[i] == ",":
                i = pos(i + 1)
            n += 1
        return i + 1

    parsed, values = json.loads(raw), []
    cells = parsed.get("cells", []) if notebook and isinstance(parsed, dict) else []
    walk(0, ())
    if not notebook:
        return [(translation_text(chars), "json") for _, chars in values]
    groups = {}
    for path, chars in values:
        if (
            len(path) >= 3
            and path[0] == "cells"
            and path[2] == "source"
            and cells[path[1]].get("cell_type") == "markdown"
        ):
            groups.setdefault(path[1], []).extend(chars)
    return [(display(chars, ".md"), "json") for chars in groups.values()]


# A value that YAML does not read as text: a number, a date, true, null.
TYPED = re.compile(r"[\W\d_]*|[-+]?[\d.]+e[-+]?\d+|0[xo][\da-f]+|true|false|yes|no|on|off|y|n|null|[-+]?\.(?:inf|nan)"
                   r"|\d{4}-\d\d?-\d\d?[t ].*", re.I)


def yaml_views(raw):
    """Translation mapping values, including folded/literal blocks and quoted scalars."""
    views = []
    lines = list(re.finditer(r"[^\n]*\n|[^\n]+$", raw))
    i = 0
    while i < len(lines):
        line = lines[i]
        m = re.match(r"^( *)(?:- +)?(?:[\w.-]+|'[^']+'|\"[^\"]+\"):[ \t]+(.*)$", line[0].rstrip("\n"))
        i += 1
        if not m:
            continue
        value = m[2].strip()
        off = line.start() + m.start(2) + len(m[2]) - len(m[2].lstrip())
        if re.fullmatch(r"[>|][+-]?(?:\s+#.*)?", value):
            chars = []
            while i < len(lines):
                v = lines[i][0]
                indent = len(v) - len(v.lstrip(" "))
                if v.strip() and indent <= len(m[1]):
                    break
                chars.extend(literal(v[indent:], lines[i].start() + indent))
                i += 1
            if chars:
                views.append((chars, "yaml-block"))
        elif value.startswith('"'):
            try:
                # The JSON subset of YAML double-quoted escapes has unambiguous source offsets.
                token = STR.match(value)
                if token:
                    unit = json_views(token[0], False)[0][0]
                    views.append(([(c, a + off, b + off) for c, a, b in unit], "json"))
            except (ValueError, IndexError):
                continue
        elif value.startswith("'"):
            token = re.match(r"'((?:''|[^'])*)'", value)
            if token:
                chars = [
                    ("'" if t[0] == "''" else t[0], off + 1 + t.start(), off + 1 + t.end())
                    for t in re.finditer(r"''|.", token[1])
                ]
                views.append((chars, "yaml-single"))
        elif value and value[0] not in "#&*!{[":
            scalar = re.split(r"\s+#", value, maxsplit=1)[0].rstrip()
            if not TYPED.fullmatch(scalar):
                views.append((literal(scalar, off), "yaml-plain"))
    return views


TOML = re.compile(r"""#[^\n]*|\"{3}.*?\"{3}|'{3}.*?'{3}|"(?:\\.|[^"\\\n])*"|'[^'\n]*'""", re.S)


def toml_views(raw):
    """The strings of a TOML file, but not its keys."""
    views = []
    for m in TOML.finditer(raw):
        token, at = m[0], m.start()
        line = raw[raw.rfind("\n", 0, at) + 1:at]
        if token[0] == "#" or re.match(r"[ \t]*[=.]", raw[m.end():m.end() + 50]) or re.fullmatch(r"\s*\[[^=]*", line):
            continue                                            # a comment, a key, the name of a table
        chars, kind = literal(token[1:-1], at + 1), "unknown"
        if token[0] == "'" and token[:3] != "'''":
            kind = "toml-single"
        elif token[:3] != '"""':
            try:
                chars, kind = [(c, a + at, b + at) for c, a, b in json_views(token, False)[0][0]], "json"
            except ValueError:
                pass                                            # an escape that only TOML has
        views.append((chars, kind))
    return views


@lru_cache(maxsize=32)
def values(doc):
    """Where the named values of a file end, and the texts among them: a data file, or what stands before a page."""
    from .routes import FRONT, PLUS
    raw = doc.raw
    if doc.ext in (".yaml", ".yml", ".toml"):
        return len(raw), (toml_views if doc.ext == ".toml" else yaml_views)(raw)
    for pattern, read in ((FRONT, yaml_views), (PLUS, toml_views)) if doc.ext not in (".astro", ".json", ".ipynb") else ():
        if front := pattern.match(raw):
            return front.end(), read(front[0])
    return 0, []


def template_matches(doc, target, offsets):
    """Match the entire paragraph, allowing only displayed numbers at explicit template fields."""
    found = []
    for para in re.finditer(r"[^\n]+(?:\n(?!\s*\n)[^\n]+)*", doc.raw):
        if "{{" not in para[0]:
            continue
        chars = literal(para[0], para.start())
        rendered, spans = normal(chars)
        trim = len(rendered) - len(rendered.lstrip())
        rendered = rendered.strip()
        spans = spans[trim : trim + len(rendered)]
        fields = list(re.finditer(r"\{\{[^{}]+\}\}", rendered))
        if not fields:
            continue
        literals = []
        last = 0
        for field in fields:
            literals.append(rendered[last : field.start()])
            last = field.end()
        literals.append(rendered[last:])
        if sum(map(len, literals)) < 30:
            continue
        pattern = r"([+−–-]?[0-9][0-9 .,%–−-]{0,30}?)".join(re.escape(t) for t in literals)
        match = re.fullmatch(pattern, target)
        if not match:
            continue
        mapped, at = [], 0
        for n, field in enumerate(fields, 1):
            mapped.extend(spans[at : field.start()])
            mapped.extend([(spans[field.start()][0], spans[field.end() - 1][1])] * len(match[n]))
            at = field.end()
        mapped.extend(spans[at:])
        found.append((doc, mapped, "template", offsets))
    return found


def compact(text):
    """The same as normal, without the offsets."""
    return re.sub(r"\s+", " ", re.sub(r"-{2,}", "-", text.translate(PUNCT))).replace("...", "…")


def views(doc):
    """Keep searchable text. Build character offsets only for actual hits."""
    raw, ext = doc.raw, doc.ext
    if ext == ".json":
        # Validate once, then jump between strings. Numeric arrays need no Python walk.
        json.loads(raw)
        for token in STR.finditer(raw):
            if KEY_END.match(raw, token.end()):
                continue
            value = json.loads(token[0])
            if "</" in value:
                value = "".join(c for c, _, _ in translation_text(literal(value)))
            yield compact(value), "json", token.span()
    elif ext == ".ipynb":
        for chars, mode in json_views(raw, True):
            rendered, spans = normal(chars)
            yield rendered, mode, spans
    elif ext in (".yaml", ".yml", ".toml"):
        from . import windows
        for chars, kind in values(doc)[1]:
            rendered, spans = normal(chars)
            yield rendered, windows.Literal(kind), spans
    else:
        pattern = rule(doc)
        text = pattern.sub(lambda m: shown(m, ext), raw) if pattern else raw
        yield compact(text), ext, None
        from . import windows
        for chars, quote in windows.scripted(doc):
            rendered, spans = normal(chars)
            yield rendered, windows.Literal(quote), spans


def offsets_of(doc):
    """Where each stretch starts in the rendered text. A common word can be in every file, so nothing here is per character."""
    if doc.offsets is None:
        starts, pieces, size, last = array("I"), [], 0, ""
        short = ((i, min(i + 500, b), None) if new is None else (a, b, new)
                 for a, b, new in cuts(doc.raw, rule(doc), doc.ext) for i in (range(a, b, 500) if new is None else (a,)))
        for a, b, new in short:
            shown = compact(doc.raw[a:b] if new is None else new)
            joined = last in (" ", "-") and shown[:1] == last   # one space on the page, on both sides of a tag
            starts.append(size - joined)
            pieces.append((a, b, new))
            size += len(shown) - joined
            last = shown[-1:] or last
        if size != len(doc.views[0][0]):                        # an ellipsis cut in two, say: count every character
            starts, pieces = array("I", [0]), [(0, len(doc.raw), "")]
        doc.offsets = starts, pieces
    return doc.offsets


def source_spans(doc, start, end):
    """The source range of each rendered character in start:end."""
    starts, pieces = offsets_of(doc)
    if pieces[0] == (0, len(doc.raw), ""):
        return normal(display(literal(doc.raw), doc.ext, rule(doc)))[1][start:end]
    k = max(0, bisect.bisect_left(starts, start) - 1)          # a space or a dash can begin in the stretch before
    first, chars = starts[k], []
    while k < len(pieces) and starts[k] < end:
        a, b, new = pieces[k]
        chars.extend(literal(doc.raw[a:b], a) if new is None else ((c, a, b) for c in new))
        k += 1
    return normal(chars)[1][start - first:end - first]


def matches(doc, target, offsets):
    ext, raw = doc.ext, doc.raw
    if doc.views is None:
        try:
            doc.views = list(views(doc))
        except (ValueError, KeyError, IndexError, TypeError):
            doc.views = []
    found = []
    whole = re.compile("(?<![^\\W_])" * target[0].isalnum() + re.escape(target) + "(?![^\\W_])" * target[-1].isalnum())
    for rendered, mode, location in doc.views:
        if target not in rendered:
            continue
        spans = None
        for m in whole.finditer(rendered):
            if location is None:
                found.append((doc, source_spans(doc, *m.span()), mode, offsets))
            else:
                if spans is None and ext == ".json":
                    start, stop = location
                    chars = json_views(raw[start:stop], False)[0][0]
                    spans = [(a + start, b + start) for a, b in normal(chars)[1]]
                found.append((doc, (spans or location)[m.start():m.end()], mode, offsets))
            if len(found) >= CROWD:
                return found
    if not found and ext in MARKDOWN and "{{" in raw and re.search("[0-9]", target):
        found = template_matches(doc, target, offsets)
    return found


MANY, CROWD = 8, 200  # places to choose from, and copies after which nobody needs the next one
HEADING = re.compile(r"^ {0,3}(#{1,6})[ \t]+")
FENCE = re.compile(r"^[ \t]*(`{3,}|~{3,})[^\n]*\n.*?(?:^[ \t]*\1[\t ~`]*\r?$|\Z)", re.M | re.S)
HIDDEN = re.compile(r"<!--.*?-->|<(pre|template|script|style|head)\b[^>]*>.*?</\1\s*>", re.I | re.S)
# A component keeps its page in <template> and its words in <script>.
ASIDE = re.compile(r"<!--.*?-->|<(pre|style)\b[^>]*>.*?</\1\s*>", re.I | re.S)


@lru_cache(maxsize=32)
def hidden(doc):
    raw, found = doc.raw, []
    if doc.ext in MARKDOWN:
        # A `<script>` in code is an example, not the start of a script.
        found = [m.span() for m in FENCE.finditer(raw)]
        for pattern in (FENCE, VERBATIM):
            raw = pattern.sub(lambda m: re.sub(r"[^\n]", " ", m[0]), raw)
    if doc.ext in MARKUP | MARKDOWN:
        found += [m.span() for m in (ASIDE if doc.ext in COMPONENT else HIDDEN).finditer(raw)]
    return found


def visible(hit):
    doc, spans = hit[:2]
    return not any(a <= spans[0][0] < b for a, b in hidden(doc))


def body_match(doc, spans, block):
    """A contents link and a heading may differ only by a generated anchor."""
    raw, tag = doc.raw, block.get("tag")
    start, end = spans[0][0], spans[-1][1]
    left = raw[raw.rfind("\n", 0, start) + 1:start]
    stop = raw.find("\n", end)
    right = raw[end:stop if stop >= 0 else len(raw)].strip()
    heading = HEADING.match(left)
    if heading:
        tail = re.sub(r"\s*\{#[\w.-]+\}$", "", right)
        return tag == "h" + str(len(heading[1])) and not left[heading.end():].strip("*_ `[") and not tail.strip("*_` #")
    if tag and re.fullmatch("h[1-6]", tag):
        under = re.match(r"[^\n]*\n {0,3}(=+|-+)[ \t]*\r?(?:\n|\Z)", raw[end:])
        if under and not left.strip() and not right:
            return tag == ("h1" if under[1][0] == "=" else "h2")
        return bool(re.search(r"<" + tag + r"\b[^>]*>\s*$", left, re.I))
    if left.lstrip().startswith((":::", "<!--", "{%", "{{")):
        return False
    if tag in ("p", "li", "div", "a", "span") and (
        re.search(r"\n\s*\n", raw[start:end]) or re.search(r"\w", re.sub(r"<[^>]*>|^\s*\d+[.)]\s+", "", left))
        or right[:1].isalnum() or right.startswith(("”", "’"))
    ):
        return False
    return True


def titled(hit, tag):
    """The source is a heading of this level, not a mention of it or an entry in a list of contents."""
    doc, spans = hit[:2]
    start, end = spans[0][0], spans[-1][1]
    if doc.ext in MARKDOWN:
        return body_match(doc, spans, {"tag": tag})
    return bool(re.search(r"<" + tag + r"\b[^>]*>\s*$", doc.raw[max(0, start - 500):start], re.I)
                and re.match(r"\s*</" + tag + r"\s*>", doc.raw[end:end + 100], re.I))


def adjacent(raw, start, end, block):
    """Match a complete neighbouring paragraph, allowing the page's 400 character cut."""
    def render(text):
        return compact(MARKDOWN_TOKENS.sub(lambda m: displayed(m[0], ".md"), text)).strip()

    left = raw[raw.rfind("\n", 0, start) + 1:start]
    prev, following = compact(block.get("prev", "")), compact(block.get("next", ""))
    before = raw[max(0, start - 3000):start - len(left)].rstrip()
    last = render(re.split(r"\n\s*\n", before)[-1])
    if len(prev) >= 20 and last[:400] == prev:
        return True
    if block["tag"] == "p" and block.get("heading") and end - start >= 50:
        if last.startswith("#") and last.lstrip("# ") == prev == compact(block["heading"]):
            return True
    following_text = raw[end:end + 1500].lstrip()
    return len(following) >= 20 and render(following_text).startswith(following)


def everywhere(scope, change, target, offsets):
    """Every visible copy: in the page's own file, then in the files that several pages can share, then in other pages."""
    from .routes import own_page
    docs, own, hits = scope.docs, own_page(scope, change) if change else None, []
    if own:
        docs = [own, *(d for d in docs if d.page is None), *(d for d in docs if d.page is not None and d is not own)]
    for doc in docs:
        hits += [h for h in matches(doc, target, offsets) if visible(h)]
        if len(hits) >= CROWD:
            break
    return hits


def page_hit(scope, change, hits):
    from .routes import FRONT, own_page
    block = change.get("block") or {}
    tag, region = block.get("tag", ""), block.get("region")
    if tag not in ("h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "td", "th") or region not in (
        None, "", "main", "article", "content"
    ):
        return
    if not region and tag in ("li", "th", "td"):
        return
    if any(h[0].page is None for h in hits):
        return
    doc = own_page(scope, change)
    if not doc:
        return
    local = [h for h in hits if h[0] is doc]
    front = FRONT.match(doc.raw)
    if len(local) > 1 and tag.startswith("h") and not (front and local[0][1][0][0] < front.end()):
        # An entry in a list of contents repeats its heading. A title in the front matter may be the one on the page.
        local = [h for h in local if titled(h, tag)]
    if len(local) != 1:
        return
    hit, raw = local[0], doc.raw
    start, end = hit[1][0][0], hit[1][-1][1]
    # An include can render another file that also looks like a page.
    if re.search(r"(?m)^\s*--8<--|(?:\{%|\{\{<|<!--@)\s*include\b", raw):
        return
    if not region:
        # Without a region, require a complete body passage immediately beside
        # another rendered passage. A matching slug alone says nothing about a menu.
        left = raw[raw.rfind("\n", 0, start) + 1:start]
        if not (HEADING.match(left) if tag.startswith("h") else not left.strip()):
            return
        if not adjacent(raw, start, end, block):
            return
    return hit


def html_cell(hit, tag):
    doc, spans = hit[:2]
    start, end = spans[0][0], spans[-1][1]
    left = doc.raw[max(0, start - 500):start]
    right = doc.raw[end:end + 500]
    return (re.search(r"<" + tag + r"\b[^>]*>\s*(?:<a\b[^>]*>\s*)?$", left, re.I)
            and re.match(r"\s*(?:</a>\s*)?</" + tag + r">", right, re.I))


SILENT = re.compile(r"<!--.*?-->|<(pre|template|script|style|head|svg|noscript|textarea|select|iframe|object)\b[^>]*>.*?</\1\s*>", re.I | re.S)
APART = re.compile(r"</?(?:p|div|h[1-6]|table|t[drh]|thead|tbody|tfoot|caption|[uod]l|li|dt|dd|section|article|main|header|footer|aside|nav"
                   r"|figure|figcaption|blockquote|button|address|details|summary|form|fieldset|legend|hr|br)\b[^>]*>", re.I)


@lru_cache(maxsize=8)
def spoken(doc):
    blank = lambda m: re.sub(r"[^\n]", " ", m[0])
    return SILENT.sub(blank, FENCE.sub(blank, doc.raw) if doc.ext in MARKDOWN else doc.raw)


def labels(raw, start):
    """What names the row and the column of this place in an HTML table, or the term of a definition."""
    table, row, term = (raw.lower().rfind(tag, 0, start) for tag in ("<table", "<tr", "<dt"))
    cells = re.split(r"(?=<t[dh]\b)", raw[max(row, 0):start], flags=re.I)[1:]
    head = re.search(r"<thead\b.*?</thead\s*>", raw[max(table, 0):], re.I | re.S)
    heads = re.split(r"(?=<t[dh]\b)", re.split(r"<tr\b", head[0], flags=re.I)[-1], flags=re.I)[1:] if head else []
    return (raw[term:raw.lower().find("</dt", term)] if term > row else cells[0] if len(cells) > 1 else "",
            heads[len(cells) - 1] if 0 < len(cells) <= len(heads) else "")


def around(hit, block):
    """What an HTML file has around this place, against what the page had around the passage: how many of its two neighbours are
    the same, or None under another heading, in another row or in another column."""
    raw, start, end = spoken(hit[0]), hit[1][0][0], hit[1][-1][1]

    def passages(part):
        texts = (html.unescape(re.sub(r"<[^>]*>", "", p)) for p in APART.split(part))
        return [found for text in texts if (found := source.words(compact(text)))]

    def same(key, found):
        words, found = source.words(compact(block.get(key, ""))), sum(found, [])
        if len(block.get(key, "")) >= 400:                      # cut by the page
            words, found = words[:-1], found[:len(words) - 1]
        return not words or words == found

    titles = (passages(m[2]) for m in re.finditer(r"<(h[1-6])\b[^>]*>(.*?)</\1\s*>", raw[:start], re.I | re.S))
    if block.get("heading") and not same("heading", ([t for t in titles if t] or [[]])[-1]):
        return None
    if block.get("row") or block.get("column"):
        row, column = labels(raw, start)
        if not same("row", passages(row)) or not same("column", passages(column)):
            return None
    return same("prev", passages(raw[max(0, start - 5000):start])[-1:]) + same("next", passages(raw[end:end + 5000])[:1])


def stands(hits, nth, block):
    """The page counted these copies when the change was saved. The file can have its rows or its sections in another order by now."""
    near = around(hits[nth], block)
    return near == 2 or near is not None and all((-1 if (n := around(h, block)) is None else n) < near for h in hits if h is not hits[nth])


# A title, or the start or the end of a box as in ::: note
TITLES = re.compile(r"<(h[1-6])\b[^>]*>(.*?)</\1\s*>|^[ \t]*:{3,}[ \t]*(\S?)|^ {0,3}\#{1,6}[ \t]+([^\n]*)"
                    r"|^(?![ \t]*(?:[|>#+*-]|$))([^\n]+)\n {0,3}(?:=+|-+)[ \t]*$", re.I | re.S | re.M)


def elsewhere(hit, block):
    """Few words can be written once here and be those of another row by now, or of another section while their own is still there."""
    doc, start = hit[0], hit[1][0][0]
    raw = spoken(doc)

    def told(key, text):
        found = source.words(compact(html.unescape(re.sub(r"<[^>]*>", "", text))))
        return not found or set(source.words(compact(block.get(key, "")))[:40]) <= set(found)

    titles, boxes = [], 0
    for m in TITLES.finditer(raw, values(doc)[0]):
        if m[3] is not None:
            boxes = max(0, boxes + (1 if m[3] else -1))
        elif not boxes and (m[1] or doc.ext in MARKDOWN):       # that of a box can be a label on the page, or a tab
            titles.append((m.end(), m[2] or m[4] or m[5] or ""))
    above = [title for end, title in titles if end <= start]
    if block.get("heading") and above and not told("heading", above[-1]) and any(told("heading", title) for _, title in titles):
        return True
    row, column = labels(raw, start)
    if doc.ext in MARKDOWN:
        *lines, left = raw[:start].split("\n")
        head = ""
        while lines and "|" in lines[-1]:
            head = lines.pop()
        if head:
            cells, heads = (re.split(r"(?<!\\)\|", text.strip().removeprefix("|")) for text in (left + ".", head))
            row, column = cells[0] if len(cells) > 1 else "", heads[len(cells) - 1] if len(cells) <= len(heads) else ""
    return not told("row", row) or not told("column", column)


def likely(scope, change, hits):
    """The page's own file first, then the places written beside the same paragraphs."""
    from .routes import own_page
    block, own = change.get("block") or {}, own_page(scope, change)
    return sorted(hits, key=lambda h: 4 * (h[0] is own) + beside(h[0], h[1][0][0], h[1][-1][1], block), reverse=True)


def find(project, before, after, prev, next_, block, change=None):
    """The one place that writes these words. Without certainty, no place, and the choices left to the author."""
    if not source.words(before):
        return {"how": "none", "places": []}
    target, offsets = normal(literal(before))
    from . import windows
    changes = source.hunks(before, after) if after is not None else []
    scoped = change and not project.reason
    page = scoped and len(project.docs) == 1 and project.docs[0].ext in (".html", ".htm")
    tag, copies, nth = block.get("tag") or "", block.get("same", 1), block.get("nth", -1)
    if scoped:
        hits = [h for h in windows.locate(project, change, target, offsets, changes) if visible(h)] if changes else []
    else:
        hits = everywhere(project, change, target, offsets)
    every = hits
    if page and len(hits) > 1 and copies == 1 and tag in ("td", "th"):
        cells = [h for h in hits if html_cell(h, tag)]
        hits = cells if len(cells) == 1 else hits
    if change and not scoped and len(hits) > 1:
        own = page_hit(project, change, hits)
        hits = [own] if own else hits
    if len(hits) > 1 and tag in ("th", "td") and len({h[0].path for h in hits}) == 1 and hits[0][0].ext in MARKDOWN:
        # A phrase in a paragraph is not a second copy of a whole Markdown cell.
        raw = hits[0][0].raw
        cells = [h for h in hits if raw[:h[1][0][0]].rstrip(" \t").endswith("|")
                 and raw[h[1][-1][1]:].lstrip(" \t").startswith("|")]
        hits = cells if len(cells) == 1 else hits
    # The same words several times on the page can share one source, so the page alone cannot tell which was meant.
    repeated = change and copies > 1
    if page and repeated and len(hits) == copies and 0 <= nth < copies and stands(hits, nth, block):
        # A plain HTML file is the page itself: its copies of the same words come in the order the page shows them.
        # Templates stay refused, because a component, a loop or a condition can reorder what the page shows.
        hits, repeated = [hits[nth]], False
    elif repeated and block.get("only") and len(hits) == 1 and re.fullmatch("h[1-6]", tag) and titled(hits[0], tag):
        # The other copies are not headings. A list of contents and a menu take their words from this one.
        repeated = False
    if len(hits) > 1 and not change:
        if len({h[0].path for h in hits}) == 1 and copies == len(hits) and 0 <= nth < len(hits):
            hits = [hits[nth]]
        else:
            beside = []
            for h in hits:
                raw, start, end = h[0].raw, h[1][0][0], h[1][-1][1]
                left, right = raw[max(0, start - 700):start], raw[end:end + 700]
                beside.append(sum(bool(t.strip()) and t.strip() in x for t, x in ((prev[-120:], left), (next_[:120], right))))
            if max(beside) and beside.count(max(beside)) == 1:
                hits = [hits[beside.index(max(beside))]]
    settle = lambda hit, chosen: written(project, hit, before, after, changes, block, change, chosen)
    moved = (change and len(hits) == 1 and not repeated and len(source.words(before)) < 6 and not re.fullmatch("h[1-6]", tag)
             and (page or hits[0][0].ext in MARKDOWN) and elsewhere(hits[0], block))
    if len(hits) == 1 and not repeated and not moved and not (change and project.partial):
        return settle(hits[0], False)
    reason = "not found" if not every else "moved" if moved else "partial" if len(hits) == 1 and not repeated else "ambiguous"
    choices = [settle(h, True)["places"][0] for h in likely(project, change, every)[:MANY]] if change else []
    return {"how": "none", "reason": reason, "places": [], "choices": choices}


# A label that other pages, addresses or programs may look up: the value of tags: or slug:, alone or in a list, or the
# words that a translation is found by.
LABEL = re.compile(r"""(?:\b(?:tags?|categor(?:y|ies)|keywords|topics|series|slugs?|permalink|url|href|alias(?:es)?|layout|template
    |type|id|key|lang|date)["']?\s*[:=]\s*(?:\[[^\[\]]*|(?:\n\s*-\s[^\n]*)*\n\s*-\s+)?
    |(?<![\w.])(?:\$?t|i18n|__?|gettext|translate|tr)\(\s*|^msg(?:id|ctxt)(?:_plural)?\s(?:\s*"[^\n]*"\n)*\s*)["'`]?\Z""", re.I | re.X | re.M)


TITLE = re.compile(r"""(?:^|[\s{,])["']?(?:link)?title["']?\s*[:=]\s*["'`]?\Z""", re.I)


def beside(doc, start, end, block):
    """How many words of the blocks before and after this one, on the page, are also around this place."""
    around = " ".join(source.words(doc.raw[max(0, start - 600):start])), " ".join(source.words(doc.raw[end:end + 600]))
    last, first = source.words(block.get("prev", ""))[-4:], source.words(block.get("next", ""))[:4]
    return sum(len(w) for w, text in zip((last, first), around) if w and re.search(r"\b" + " ".join(w) + r"\b", text))


def doubt(project, doc, spans, block, change):
    """These are the page's words, but perhaps not the page's source, or not only words."""
    from .routes import draft, own_page
    start, end = spans[0][0], spans[-1][1]
    front, own = start < values(doc)[0], own_page(project, change) if project.reason else None
    if (front or doc.ext in SCRIPT | COMPONENT | {".json", ".po"}) and LABEL.search(doc.raw[max(0, start - 400):start]):
        return True
    # A number or a lone word can be anywhere, and a page can count or draw its own. Its neighbours tell more.
    spoken = sum(bool(re.search(r"[^\W\d]", w)) for w in source.words(change["before"]))
    title = front and spoken and TITLE.search(doc.raw[max(0, start - 40):start])
    known = doc is own and not front or title or not project.reason and (spoken or len(project.docs) == 1)
    if spoken < 2 and not known and beside(doc, start, end, block) < 2:
        return True
    if doc.ext not in MARKDOWN:
        return False
    if draft(doc):
        return True
    if front:
        return False
    if not body_match(doc, spans, block):
        return True
    return doc.page is not None and own not in (None, doc) and not re.search(
        r'(?m)^--8<--\s+["\x27]' + re.escape(doc.rel) + r'["\x27]', own.raw)


CODE = re.compile(r"\{\{.*?\}\}|\{%.*?%\}|<%.*?%>|<\?(?:php\b|=).*?\?>", re.S)


def code(doc, lo, hi):
    """Whether a change touches the code of a template, and not the words beside it."""
    return doc.ext not in SCRIPT | COMPONENT and any(
        m.start() < hi and lo < m.end() for m in CODE.finditer(doc.raw, max(0, lo - 5000), hi + 5000))


def verbatim(raw, lo, hi):
    """The code or <link> around a change, where nothing is escaped."""
    a, b = raw.rfind("\n\n", 0, lo) + 1, raw.find("\n\n", hi)
    return next((m for m in VERBATIM.finditer(raw, a, b if b >= 0 else len(raw)) if m.start() < lo and hi < m.end()), None)


def after_marks(doc, at):
    """Past the marks that close here, for words typed after the end of a link or of bold text."""
    raw, pattern = doc.raw, rule(doc)
    if doc.ext in MARKDOWN and (m := verbatim(raw, at, at)):
        at = m.end()
    while pattern and (m := pattern.match(raw, at)) and m[0].startswith(("</", "]", "*", "_", "~")) and not shown(m, doc.ext):
        at = m.end()
    return at


# What surrounds the whole of a formatted text: an element, a pair of marks, a link.
INLINE = r"(a|abbr|b|cite|code|del|dfn|em|i|ins|kbd|mark|q|s|small|span|strong|sub|sup|time|u|var)\b[^<>]*>"
LINKED = r"\](?:" + TARGET + "|" + NAMED + ")"
AROUND = [(re.compile(a + r"\Z"), b) for a, b in (
    ("<" + INLINE, r"</{0}\s*>"), (r"(?<!\\)(\*\*|__|~~|\*|_)", r"{0}"), (r"(?<!\\)()\[", LINKED))]
DRAWN = [(re.compile("<" + INLINE + r"(?:[ \t\r]*\n\s*)?\Z"), r"(?:[ \t\r]*\n\s*)?</{0}\s*>")]     # React shows no line break there
TAGS = re.compile("(?:</?" + INLINE + ")*")
LINES = re.compile("(?:</?" + INLINE + r"|\s)*")                 # the same in a component, where the page shows no line break beside a tag
MARKS = re.compile("(?:</?" + INLINE + r"|[*_~`\[]|" + LINKED + r"|\])*")
# What gives a line of Markdown its kind. A change must not add or lose one.
KIND = re.compile(r"[ \t]*(?:(?:>|(?:[-+*]|\d+[.)]|\#{1,6})(?=\s|$))[ \t]*)*(?:```|~~~|:::|(?:=+|-+|\*{3,}|_{3,})[ \t]*$)?")
ENDING = re.compile(r"(?:[ ]{2}|\\|(?:^|[ \t])\#+[ \t]*)$")
QUOTED = re.compile(r"[ \t]{0,3}(?:>[ \t]?)+")
TAGGED = re.compile(r"^[ \t]*(?:(?:[-+*>]|\d+[.)])[ \t]+)*<([!?/]?[\w-]*)", re.M)
# A space or a dash on the page can stand for several characters. Marks between them are not a part of it.
JOINED = re.compile(r"""(?:[\s.…–—-]|<br\b[^<>]*>|\{["'] ["']\}|&\#?\w+;|>|\\(?=\n))*""")


def flanks(before, after, mark):
    """Whether a run of marks can open and can close a formatting, by the rules of Markdown."""
    space, sign = (lambda c: not c or c.isspace()), (lambda c: unicodedata.category(c or " ")[0] in "PS")
    opens = not space(after) and (not sign(after) or space(before) or sign(before))
    closes = not space(before) and (not sign(before) or space(after) or sign(after))
    return (opens and (not closes or sign(before)), closes and (not opens or sign(after))) if mark == "_" else (opens, closes)


def kinds(text):
    """The lines that do more than go on with the paragraph or the quote of the line before."""
    found = [(KIND.match(line)[0].split(), (TAGGED.match(line) or [None, None])[1], bool(ENDING.search(line))) for line in text.split("\n")]
    return [k for before, k in zip([None, *found], found)
            if (k[0] or k[1] is not None or k[2]) and not (k == before and set(k[0]) == {">"} and k[1] is None and not k[2])]


def intact(raw, patches):
    """The marks beside each change still open and close what they did, code still ends where it did, and each line is
    still of the same kind."""
    final = raw
    for lo, hi, new in reversed(patches):
        final = final[:lo] + new + final[hi:]
    moved = lambda pos: pos + sum(len(new) - (hi - lo) for lo, hi, new in patches if hi <= pos)
    if any(final.count(mark) > raw.count(mark) for mark in ("![", "](", "][")):
        return False                                            # two signs that now touch would make a link or an image
    for lo, hi, new in patches:
        code = verbatim(raw, lo, hi)
        if code:
            still = VERBATIM.match(final, moved(code.start()))
            if not still or still.end() != moved(code.end()):
                return False
            continue
        left = (re.search(r"(?<!\\)(?:\*+|_+|~+)\Z", raw[max(0, lo - 9):lo]) or [""])[0]
        right = (re.match(r"\*+|_+|~+", raw[hi:hi + 9]) or [""])[0]
        for at, run in (lo - len(left), left), (hi, right):
            sides = [(text[max(0, k - 1):k], text[k + len(run):k + len(run) + 1]) for text, k in ((raw, at), (final, moved(at)))]
            was, now = (flanks(*side, run[:1]) for side in sides)
            if run and (any(w and not n for w, n in zip(was, now)) or run[0] in sides[1]):
                return False
            if run and was != now:                              # it can now also open, or also close: with no other mark to meet
                a, b = raw.rfind("\n\n", 0, lo) + 1, raw.find("\n\n", hi)
                if not any(was) or was[0] and run[0] in raw[a:at] or run[0] * 3 in raw[a:b if b >= 0 else len(raw)]:
                    return False
        start, end = raw.rfind("\n", 0, lo) + 1, raw.find("\n", hi)
        end = len(raw) if end < 0 else end
        if kinds(raw[start:end]) != kinds(final[moved(start - 1) + 1 if start else 0:moved(end)]):
            return False
        tagged = TAGGED.match(raw, start)
        if "\n" in raw[lo:hi] and tagged and tagged[1][:1] in ("!", "?"):
            return False                                        # Markdown reads no marks in a line that begins with a comment
    return True


def removed(doc, parts, extent):
    """The ranges to take out of (start, end, formatting, characters), with the marks that are left without a word.
    extent: the first and the last character of each formatting on the page."""
    raw, drawn = doc.raw, doc.ext in (".jsx", ".tsx")
    marks = AROUND if doc.ext in MARKDOWN else DRAWN if drawn else AROUND[:1]
    while True:
        wider = []
        for lo, hi, style, (first, last) in parts:
            if style and first <= extent[style][0] and extent[style][1] <= last:
                code = verbatim(raw, lo, hi) if doc.ext in MARKDOWN else None
                words = raw.index(displayed(code[0], doc.ext), code.start()) if code else 0
                if code and lo <= words and words + len(displayed(code[0], doc.ext)) <= hi:
                    lo, hi, style = *code.span(), style[:-1]
                for before, after in marks if style and not code else ():
                    left = before.search(raw, max(0, lo - 500), lo)
                    right = left and re.compile(after.format(re.escape(left[1]))).match(raw, hi)
                    if right and (left[0][0] not in "*_~" or flanks(raw[max(0, left.start() - 1):left.start()], raw[lo:lo + 1], left[0][0])[0]
                                  and flanks(raw[hi - 1:hi], raw[right.end():right.end() + 1], left[0][0])[1]):
                        lo, hi, style = left.start(), right.end(), style[:-1]
                        break
            if wider and (lo <= wider[-1][1] or drawn and raw[wider[-1][1]:lo].isspace()):
                lo, _, beside, (first, _) = wider.pop()
                style = beside if style is None else style if beside is None else os.path.commonprefix([style, beside])
            wider.append((lo, hi, style, (first, last)))
        if wider == parts:
            return [(lo, hi) for lo, hi, *_ in parts]
        parts = wider


def refers(doc, lo, hi):
    """In the text of a [link] that finds its address by that very text."""
    raw = doc.raw
    a, b = raw.rfind("\n\n", 0, lo) + 1, raw.find("\n\n", hi)
    labels = {named(m[1]) for m in DEFINED.finditer(raw)}
    return bool(labels) and any(m.start() < lo and hi < m.end() and named(m[1]) in labels
                                for m in REFERENCE.finditer(raw, a, b if b >= 0 else len(raw)))


def styles(change, key, text):
    """The formatting of each character, as the page has it. A space at the edge of a formatting is outside of it."""
    flat = [tuple(seg[1]) for seg in (change or {}).get(key) or () for _ in seg[0]]
    if len(flat) != len(text):
        return None
    for m in re.finditer(r"[ \n]+", text):
        a, b = m.span()
        flat[a:b] = [os.path.commonprefix([flat[a - 1] if a else (), flat[b] if b < len(flat) else ()])] * (b - a)
    return flat


def from_source(before, flat, spans, starts, at):
    """Whether the formatting of a character has its marks in the source. A generator can make its own, like a link
    on every issue number, and what it will do with other words is unknown."""
    k = bisect.bisect_right(starts, at) - 1
    for step in (-1, 1) if flat[at] else ():
        edge = n = k
        while 0 <= n < len(spans) and (flat[starts[n]] == flat[at] or before[starts[n]].isspace()):
            edge = n if flat[starts[n]] == flat[at] else edge
            n += step
        if 0 <= n < len(spans) and all(spans[i][1] == spans[i + 1][0] for i in range(min(edge, n), max(edge, n))):
            return False
    return True


def spots(doc, spans, positions, was, now, hunk, early):
    """Where one change goes: (start, end, the words there, the new words). ValueError when that takes a person.
    early: of two equal places side by side, take the first one."""
    (before, before_styles), (after, after_styles), (a, b, x, y) = was, now, hunk
    styled = before_styles is not None and after_styles is not None
    if styled:
        # Only the characters that changed, not their whole words, and the space on the side that lost its word.
        same = lambda i, k: before[i] == after[k] and before_styles[i] == after_styles[k]
        a, x = (a - 1, x - 1) if a and x else (a, x)
        b, y = (b + 1, y + 1) if b < len(before) and y < len(after) else (b, y)
        for end in (early, not early):
            while a < b and x < y and same(*((b - 1, y - 1) if end else (a, x))):
                a, x, b, y = (a, x, b - 1, y - 1) if end else (a + 1, x + 1, b, y)
    starts = [p[0] for p in positions]
    if styled:
        look = {style for style, c in zip(after_styles[x:y], after[x:y]) if style and not c.isspace()}
        near = ({a, b - 1} if b > a else {a - 1, a}) | {at for at in (a - 1, b) if 0 <= at < len(before) and before_styles[at] in look}
        if not all(from_source(before, before_styles, spans, starts, at) for at in near if 0 <= at < len(before)):
            raise ValueError("formatted by the generator")
    i = bisect.bisect_right(starts, a) - 1 if a < len(before) else len(spans)
    lo, new = spans[i][0] if i < len(spans) else spans[-1][1], after[x:y]
    if i < len(spans) and starts[i] != a:
        raise ValueError("part of something shown as one piece")
    if not all(JOINED.fullmatch(doc.raw, *spans[k]) for k in (range(i, bisect.bisect_left(starts, b)) if b > a else (i - 1, i))
               if 0 <= k < len(spans) and before[starts[k]] in " \n-–—…"):
        raise ValueError("a space on both sides of a mark")
    if b > a:
        j = bisect.bisect_left(starts, b)
        if positions[j - 1][1] != b:
            raise ValueError("part of something shown as one piece")
        around = spans[max(0, i - 1):j + 1]
        if any(q[0] < p[1] for p, q in zip(around, around[1:])):
            raise ValueError("part of something shown as one piece")
        edges = [i, *(k for k in range(i + 1, j) if spans[k][0] != spans[k - 1][1]), j]
        parts = [(spans[p][0], spans[q - 1][1], {before_styles[n] for n in range(starts[p], starts[q] if q < len(starts) else b)
                                                 if not before[n].isspace()} if styled else set(),
                  (starts[p], positions[q - 1][1] - 1)) for p, q in zip(edges, edges[1:])]
        if any(len(p[2]) > 1 for p in parts):
            raise ValueError("formatted by the generator")
        for p, q in zip(parts, parts[1:]):
            between = MARKS if doc.ext in MARKDOWN else LINES if doc.ext in (".jsx", ".tsx") else TAGS
            if not between.fullmatch(doc.raw, p[1], q[0]) or p[2] & q[2]:
                raise ValueError("more than a formatting in between")
        look = {style for style, c in zip(after_styles[x:y], new) if not c.isspace()} if styled else None
        if new and len(parts) == 1:
            # A space has the formatting of the words it touches in the source.
            beside = {before_styles[starts[n]] for n, m in ((i - 1, i), (j, j - 1)) if styled and 0 <= n < len(spans)
                      and spans[min(n, m)][1] == spans[max(n, m)][0]}
            if styled and len(look | (parts[0][2] or beside or {before_styles[a]})) > 1:
                raise ValueError("other formatting than the words it replaces")
            return [(lo, parts[0][1], before[a:b], new)]
        # Across the edge of a link or of bold words. New words go to the part that has their formatting.
        keep = next((p for p in parts if new and p[2] == look), None)
        if new and not keep:
            raise ValueError("across formattings")
        extent = {}
        for n, style in enumerate(before_styles or ()):
            for depth in range(1, len(style) + 1):
                extent[style[:depth]] = extent.get(style[:depth], (n, n))[0], n
        out = [(*r, None, "") for r in removed(doc, [(*p[:2], next(iter(p[2]), None), p[3]) for p in parts if p is not keep], extent)]
        return sorted(out + ([(*keep[:2], None, new)] if keep else []), key=lambda spot: spot[0])
    if 0 < i < len(spans) and spans[i - 1] == spans[i]:
        raise ValueError("inside something shown as one piece")
    if not styled:
        return [(lo, lo, "", new)]
    left, right = before_styles[a - 1] if a else None, before_styles[a] if a < len(before) else ()
    inside = 0
    while left != right and inside < len(new) and after_styles[x + inside] == left:
        inside += 1
    if any(style != right for style in after_styles[x + inside:y]):
        raise ValueError("new formatting")
    if (left != right and 0 < i < len(spans) and spans[i - 1][1] == spans[i][0]
            and (new[inside:] and before[a].isspace() or new[:inside] and before[a - 1].isspace())):
        raise ValueError("the space here is inside the mark")
    if i == len(spans) and left != right and new[inside:]:
        past = after_marks(doc, lo)
        if past == lo:
            raise ValueError("formatted by the generator")
        lo = past
    out = [(spans[i - 1][1],) * 2 + ("", new[:inside])] if inside else []
    return out + ([(lo, lo, "", new[inside:])] if new[inside:] else [])


def escaped(doc, mode, lo, hi, shown, new):
    """The new words as this place in the source needs them. ValueError when that takes a person."""
    from . import windows
    raw, old = doc.raw, doc.raw[lo:hi]
    if mode == windows.Literal("unknown") or "\n" in new:
        raise ValueError("no known kind of text, or a new line")
    if new and re.search(r"\{[{%#]|[}%#]\}|<%|%>", raw[max(0, lo - 1):lo] + new + raw[hi:hi + 1]):
        raise ValueError("the start or the end of code in a template")
    if code(doc, lo, hi):
        raise ValueError("the code of a template")
    if (mode in SCRIPT or mode == windows.Literal("`")) and "${" in raw[max(0, lo - 1):lo] + new.replace("${", " ") + raw[hi:hi + 1]:
        raise ValueError("the start of code in a string")
    script = isinstance(mode, windows.Literal) and mode.mode in ("'", '"', "`") and doc.ext in MARKUP       # a string in the <script> of a page
    if script and re.search("</script|<!--", raw[max(0, lo - 8):lo] + re.sub("<[/!]", " ", new) + raw[hi:hi + 8], re.I):
        raise ValueError("the end of a script")
    if new[:1] == "\xa0" and raw[lo - 1:lo].isspace() or new[-1:] == "\xa0" and raw[hi:hi + 1].isspace():
        raise ValueError("two spaces")
    if doc.ext in MARKDOWN and refers(doc, lo, hi):
        raise ValueError("would lose its address")
    if doc.ext in MARKDOWN and not new and lo and hi < len(raw) and raw[lo - 1] == raw[hi] and raw[hi] in "*_`":
        raise ValueError("nothing left between two marks")
    if shown is None and not new:
        return ""                                               # whole characters of the source, with their marks
    prose = doc.ext in MARKDOWN and mode in (*MARKDOWN, windows.Literal("markdown"))
    around = verbatim(raw, lo, hi) if prose else None
    if prose and not around and windows.markdown_escape(new) != new and TAGGED.search(
            re.split(r"\n[ \t]*\n", raw[max(0, lo - 5000):lo])[-1]):
        raise ValueError("HTML inside Markdown, where Markdown's own escapes would be shown")
    if around and re.search("`" if around[0][0] == "`" else r"[<>\s]", new):
        raise ValueError("would end the code or the link")
    if around and "|" in new and "|" in raw[raw.rfind("\n", 0, lo) + 1:lo] + raw[hi:].partition("\n")[0]:
        raise ValueError("would end the cell")
    if isinstance(mode, windows.Literal):
        value = new if around else windows.escape(mode.mode, new)
        return re.sub("<(?=[/!])", r"<\\", value) if script else value
    if shown is None:
        shown = normal(literal(html.unescape(old)))[0]
    if mode == "json":
        if json.loads('"' + old + '"') != shown:
            raise ValueError("another text")
        if doc.ext == ".ipynb" and windows.markdown_escape(new) != new:
            raise ValueError("characters with a meaning here")
        return json.dumps(new, ensure_ascii=False)[1:-1]
    if normal(literal(html.unescape(old)))[0] != normal(literal(shown))[0]:
        raise ValueError("another text")
    if mode in MARKDOWN:
        return new if around else windows.markdown_escape(new)
    if mode in MARKUP:
        return windows.escape("html", new)
    # The other formats have no escape that is known here, so only plain words can be written.
    signs = (r"""['"\x60\\\r\n]|\$\{""" if mode in SCRIPT else r"[<>{}&%$#\x60\\|\[\]*_~^]" if mode in PLAIN
             else r"""[<>{}&%$#\x60\\|\[\]*_~^'",;\t]""" if mode in (".csv", ".tsv") else r"""[<>{}&%$#\x60\\|\[\]*_~^'"]""")
    if re.search(signs, new):
        raise ValueError("characters with a meaning here")
    return new


def still_text(doc, patches):
    """Whether the values of the file are the same as before, but for one, which is still a text."""
    until, texts = values(doc)
    raw = doc.raw[:until]
    for lo, hi, new in reversed(patches):
        raw = raw[:lo] + new + raw[hi:]
    now = (toml_views if doc.ext == ".toml" or raw.startswith("+++") else yaml_views)(raw)
    text = lambda view: ("".join(c for c, _, _ in view[0]), view[1])
    return len(now) == len(texts) and sum(text(a) != text(b) for a, b in zip(texts, now)) == 1


def reads_back(doc, hit, before, after, patches):
    """Whether this place, once changed, shows what the author typed."""
    _, spans, _, positions = hit
    lo, hi = min(spans[0][0], patches[0][0]), after_marks(doc, max(spans[-1][1], patches[-1][1]))
    while doc.ext in MARKDOWN and lo and doc.raw[lo - 1] in "*_~[":
        lo -= 1                                                 # a mark is one only with the other of its pair
    first, last = positions[0][0], positions[-1][1]
    read = lambda text: normal(display(literal(text), doc.ext, rule(doc)))[0].strip()
    if read(doc.raw[lo:hi]) != normal(literal(before[first:last]))[0].strip():
        return True                                             # it was not read this way: nothing to compare
    new = doc.raw[lo:hi]
    for a, b, words in reversed(patches):
        new = new[:a - lo] + words + new[b - lo:]
    return read(new) == normal(literal(after[first:last + len(after) - len(before)]))[0].strip()


def written(project, hit, before, after, changes, block, change, chosen):
    """The replacements at one place. chosen: the author picked it, so only the writing itself can still be refused."""
    from . import windows
    doc, spans, mode, positions = hit
    raw = doc.raw
    line = lambda pos: raw.count("\n", 0, pos) + 1
    place = {"file": doc.rel, "line": line(spans[0][0]), "end_line": line(spans[-1][1]), "match": 1}
    unsafe, (named_until, texts) = False, values(doc)
    if change:
        if not chosen and doubt(project, doc, spans, block, change):
            unsafe = True
        if spans[0][0] < named_until and not isinstance(mode, windows.Literal):
            scalars = [kind for chars, kind in texts if chars and chars[0][1] == spans[0][0] and chars[-1][2] == spans[-1][1]]
            mode = windows.Literal(scalars[0] if len(scalars) == 1 else "unknown")
        mark = r"(?m)^(?:[:>#]|[-+*] |\d+[.)] )"
        if (doc.ext in (".py", ".rb", ".go", ".php", ".r", ".jl")
                or doc.ext in MARKDOWN and re.search(mark, after or "") and not re.search(mark, before)):
            mode = windows.Literal("unknown")
    if change and project.reason and doc.ext in SCRIPT | {".astro", ".jsx", ".tsx"}:
        # Even a whole-folder fallback must prove what surrounds the words that change.
        starts = [p[0] for p in positions]
        modes = {windows.kind(doc, spans, bisect.bisect_right(starts, a) - 1 if a < len(before) else len(spans), bisect.bisect_left(starts, b))
                 for a, b, *_ in changes}
        mode = windows.Literal((modes.pop() if len(modes) == 1 else "") or "unknown")
    if after is not None:
        was, now = (before, styles(change, "before_segs", before)), (after, styles(change, "after_segs", after))
        prose = mode in (*MARKDOWN, windows.Literal("markdown")) and doc.ext in MARKDOWN
        markup = mode in (*MARKUP, *MARKDOWN, windows.Literal("html"), windows.Literal("markdown"))
        kept = True
        if was[1] and now[1]:
            ends = [(0, 0), *((b, y) for _, b, _, y in changes)], [*((a, x) for a, _, x, _ in changes), (len(before), len(after))]
            kept = all(was[1][i] == now[1][k] or before[i].isspace()
                       for (b, y), (a, x) in zip(*ends) for i, k in zip(range(b, a), range(y, x)))
        # A word can go with the space before it or with the one after it. The page is the same, the source may not be.
        for early in (False, True):
            edits, patches, manual = [], [], not kept
            for hunk in changes:
                try:
                    for lo, hi, shown, new in spots(doc, spans, positions, was, now, hunk, early):
                        new = escaped(doc, mode, lo, hi, shown, new)
                        # The > of a quote goes with the line break before it.
                        quote = doc.ext in MARKDOWN and raw[lo:hi].endswith("\n") and QUOTED.match(raw, hi)
                        patches.append((lo, quote.end() if quote else hi, new))
                except ValueError:
                    manual = True
            if (any(q[0] < p[1] for p, q in zip(patches, patches[1:])) or prose and not intact(raw, patches)
                    or spans[0][0] < named_until and not manual and not still_text(doc, patches)
                    or markup and patches and not manual and not reads_back(doc, hit, before, after, patches)):
                manual = True
            if not manual or not kept:
                break
        groups = []
        for patch in patches:
            if groups and patch[0] - groups[-1][-1][1] <= 100:
                groups[-1].append(patch)
            else:
                groups.append([patch])
        for group in groups:
            lo, hi = group[0][0], group[-1][1]
            new = raw[lo:hi]
            for a, b, value in reversed(group):
                new = new[: a - lo] + value + new[b - lo :]
            start, end = lo, hi
            if isinstance(mode, windows.Literal):
                # Include one real character for insertions. Keep unrelated bytes out of overlap tests.
                if start == end:
                    if start > spans[0][0]:
                        start = next(left for left, right in reversed(spans) if right <= start)
                    else:
                        end = spans[0][1]
            for _ in range(0 if isinstance(mode, windows.Literal) else 3):
                while start and raw[start - 1] in " \t":
                    start -= 1
                while start and not raw[start - 1].isspace():
                    start -= 1
                while end < len(raw) and raw[end] in " \t":
                    end += 1
                while end < len(raw) and not raw[end].isspace():
                    end += 1
                if raw[start:end].strip() and raw.count(raw[start:end]) == 1:
                    break
            old = raw[start:end]
            edit = {
                "line": line(start),
                "column": start - raw.rfind("\n", 0, start),
                "old": old,
                "new": raw[start:lo] + new + raw[hi:end],
            }
            times = raw.count(old) if old else 0
            if times != 1:
                edit["times"] = times
            edits.append(edit)
        if edits:
            place["edits"] = edits
        if manual:
            place["by_hand"] = [raw[spans[0][0] : spans[-1][1]][:300]]
    if unsafe:
        return {"how": "none", "reason": "unsafe", "places": [], "choices": [place]}
    return {"how": "exact", "places": [place]}
