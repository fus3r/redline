"""Find one editable literal in a rendered block assembled from several sources."""

from dataclasses import dataclass
import bisect
import html
import json
import re

from . import routes, source, verified

# Keep comments, import specifiers, regular expressions and program identifiers
# out of the prose index. Template interpolations delimit separate literals.
JS = re.compile(
    r"""//[^\n]*|/\*.*?\*/|/(?![/*])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n\[])+/[a-z]*"""
    r"""|'(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*"|`|[{}]|<(?=[A-Za-z>])""",
    re.S,
)
TEMPLATE = re.compile(r"\\.|\$\{|`", re.S)
UNIT = re.compile(r"\\(?:u[\da-fA-F]{4}|u\{[\da-fA-F]+\}|x[\da-fA-F]{2}|\r\n|.)|[^\\]", re.S)
TAG = re.compile(
    r"""<!--.*?-->|<(script|style|title)\b[^>]*>.*?</\1\s*>|</?[\w:.-]*(?:\s+(?:"[^"]*"|'[^']*'|\{[^{}]*\}|[^'"<>])*)?\s*/?>""",
    re.S | re.I,
)
ATTR = re.compile(
    r"""\s(?:title|alt|aria-label|placeholder|label|text|caption|description)\s*=\s*(".*?"|'.*?')""", re.S
)
PARAGRAPH = re.compile(r"[^\n]+(?:\n(?!\s*\n)[^\n]+)*")
ENTITY = re.compile(r"&(?:#\w+|\w+);")


def js_chars(text, offset):
    escapes = {"b": "\b", "n": "\n", "r": "\r", "f": "\f", "v": "\v", "t": "\t", "\n": "", "\r": "", "\r\n": ""}
    for unit in UNIT.finditer(text):
        value = unit[0]
        if value.startswith("\\"):
            if value[1] in "xu":
                try:
                    value = chr(int(value[2:].strip("{}"), 16))
                except ValueError:
                    return
            elif value[1].isdigit():
                return
            else:
                value = escapes.get(value[1:], value[1:])
        if value:
            yield value, offset + unit.start(), offset + unit.end()


def html_chars(text, offset):
    at = 0
    for m in ENTITY.finditer(text):
        yield from verified.literal(text[at : m.start()], offset + at)
        for c in html.unescape(m[0]):
            yield c, offset + m.start(), offset + m.end()
        at = m.end()
    yield from verified.literal(text[at:], offset + at)


def scan(raw, start, end, mode, jsx=True):
    """Switch between tag text, embedded JS and template chunks at their delimiters."""
    stack = []
    pos = start
    while pos < end:
        if mode == "template":
            match = TEMPLATE.search(raw, pos, end)
            while match and match[0].startswith("\\"):
                match = TEMPLATE.search(raw, match.end(), end)
            if not match:
                return
            yield js_chars(raw[pos : match.start()], pos), "`"
            if match[0] == "${":
                stack.append(mode)
                mode = "js"
            else:
                mode = stack.pop()
            pos = match.end()
        elif mode == "js":
            token = JS.search(raw, pos, end)
            if not token:
                return
            pos = token.end()
            if token[0][0] in "'\"":
                prefix = raw[max(0, token.start() - 50) : token.start()].rstrip()
                if not re.search(r"\b(?:from|import)\s*\(?$", prefix):
                    quote = token[0][0]
                    if verified.KEY_END.match(raw, pos):
                        quote = "key"  # Counts against uniqueness, never rewrite a lookup key.
                    yield js_chars(token[0][1:-1], token.start() + 1), quote
            elif token[0] == "`":
                stack.append(mode)
                mode = "template"
            elif token[0] == "{":
                stack.append(mode)
            elif token[0] == "}" and stack:
                mode = stack.pop()
            elif token[0] == "<" and jsx and TAG.match(raw, pos - 1, end):
                pos -= 1
                mode = "tag"
        else:
            if raw[pos] == "<" and (tag := TAG.match(raw, pos, end)):
                pos = tag.end()
                if tag[1] or tag[0].startswith("<!--"):
                    if mode == "tag":
                        mode = "js"
                    continue
                if tag[0].startswith("</"):
                    if stack:
                        mode = stack.pop()
                else:
                    for m in ATTR.finditer(tag[0]):
                        yield html_chars(m[1][1:-1], tag.start() + m.start(1) + 1), "attr"
                    parent = "js" if mode == "tag" else mode
                    if tag[0].endswith("/>") or re.match(
                        r"<(?:br|hr|img|input|link|meta|source|wbr)\b", tag[0], re.I
                    ):
                        mode = parent
                    else:
                        stack.append(parent)
                        mode = "html"
            elif raw[pos] == "{" and jsx:
                stack.append(mode)
                mode = "js"
                pos += 1
            else:
                stop = pos + 1
                while stop < end and raw[stop] != "<" and (not jsx or raw[stop] != "{"):
                    stop += 1
                yield html_chars(raw[pos:stop], pos), "html"
                pos = stop


@dataclass(frozen=True)
class Literal:
    mode: str


SCRIPT = re.compile(r"<script\b[^>]*>(.*?)</script\s*>", re.I | re.S)


def scripted(doc):
    """The strings a Vue or Svelte component keeps in its script."""
    if doc.ext in (".vue", ".svelte"):
        for m in SCRIPT.finditer(doc.raw):
            yield from scan(doc.raw, m.start(1), m.end(1), "js", False)


def chunks(doc):
    raw, ext = doc.raw, doc.ext
    if ext in verified.SCRIPT or ext in {".jsx", ".tsx"}:
        yield from scan(raw, 0, len(raw), "js", ext in {".jsx", ".tsx"})
    elif ext == ".json":
        yield from verified.json_views(raw, False)
    elif ext in verified.MARKDOWN:
        start, texts = verified.values(doc)
        yield from texts
        if ext == ".mdx":
            for chars, mode in scan(raw, start, len(raw), "html"):
                yield (verified.display(list(chars), ".md"), "markdown") if mode == "html" else (chars, mode)
        else:
            # One authored paragraph can be joined to a template's own prose.
            for para in PARAGRAPH.finditer(raw, start):
                yield verified.display(verified.literal(para[0], para.start()), ext, verified.rule(doc)), "markdown"
    elif ext in verified.MARKUP:
        front = routes.FRONT.match(raw) if ext == ".astro" else None
        if front:
            yield from scan(raw, 0, front.end(), "js", False)
        yield from scan(raw, front.end() if front else 0, len(raw), "html", ext not in {".html", ".htm", ".xhtml"})
        yield from scripted(doc)


def literals(doc):
    if doc.literals is None:
        results = []
        for chars, mode in chunks(doc):
            text, spans = verified.normal(chars)
            left = len(text) - len(text.lstrip())
            text = text.strip()
            if text:
                results.append((text, spans[left : left + len(text)], mode))
        doc.literals = results
    return doc.literals


SPACE = re.compile(r"""(?:\s|\{["'] ["']\})+""")


def kind(doc, spans, i, j):
    """The kind of text that the changed characters i:j are in, by the delimiters around them. Empty when it is not one."""
    at = spans[i][0] if i < len(spans) else spans[-1][1]
    # literals() trims whitespace beside an inline tag, and {" "} is only a space.
    touched = [s for s in spans[i:j] if not SPACE.fullmatch(doc.raw, *s)] or [(at, at)]
    found = [{mode for _, s, mode in literals(doc) if s[0][0] <= lo and hi <= s[-1][1]} for lo, hi in touched]
    return found[0].pop() if len(found[0]) == 1 and all(f == found[0] for f in found) else ""


def markdown_escape(new):
    return re.sub(r"([\\`*_{}<>\[\]|~$])", r"\\\1", new).replace("&", "&amp;")


def escape(mode, new):
    if mode in ("'", '"', "`"):
        value = json.dumps(new, ensure_ascii=False)[1:-1]
        if mode != '"':
            value = value.replace('\\"', '"').replace(mode, "\\" + mode)
        return value.replace("${", "\\${") if mode == "`" else value
    if mode == "markdown":
        return markdown_escape(new)
    if mode == "json":
        return json.dumps(new, ensure_ascii=False)[1:-1]
    if mode == "yaml-single" and "\n" not in new:
        return new.replace("'", "''")
    if mode in ("yaml-plain", "yaml-block") and not re.search(r"""[\n:#'"{}\[\]]""", new) or mode == "toml-single" and not re.search(r"['\r\n]", new):
        return new
    if mode in ("html", "attr"):
        return html.escape(new, quote=mode == "attr").replace("{", "&#123;").replace("}", "&#125;")
    raise ValueError("unsafe literal")


def seed(text, start, end):
    """Anchor a pure insertion to a neighbouring word, once per block."""
    if not text[start:end].strip():
        left = list(source.WORD.finditer(text, 0, start))
        right = source.WORD.search(text, end)
        if left:
            start = left[-1].start()
        elif right:
            end = right.end()
    return start, end, text[start:end]


def windows(text, anchor, value, boundaries, script):
    """Grow through matching words. An intervening mismatch is not a delimiter."""
    start, end, needle = anchor
    pos = value.find(needle)
    while pos >= 0:
        a, b = start - pos, start - pos + len(value)
        if (
            a >= 0
            and b <= len(text)
            and not (a and a not in boundaries and text[a - 1].isalnum() and value[0].isalnum())
            and not (b < len(text) and b not in boundaries and text[b].isalnum() and value[-1].isalnum())
        ):
            # One word at a time until the delimiter. Never fold case in the edit.
            lo, hi = start, end
            while lo > a or hi < b:
                lo -= int(lo > a)
                hi += int(hi < b)
                while lo > a and text[lo - 1].isalnum():
                    lo -= 1
                while hi < b and text[hi].isalnum():
                    hi += 1
                if text[lo:hi] != value[lo - a : hi - a]:
                    if (
                        script
                        and lo == a
                        and lo < start
                        and text[lo] == value[0].lower()
                        and text[lo + 1 : hi] == value[1 : hi - a]
                    ):
                        continue
                    break
            else:
                yield a, b
        pos = value.find(needle, pos + 1)


def locate(scope, change, text, offsets, changes):
    """Retain every plausible source, including collisions with uneditable keys."""
    before = change["before"]
    starts = [a for a, _ in offsets] + [len(before)]
    a, b = changes[0][0], changes[-1][1]
    i, j = bisect.bisect_left(starts, a), bisect.bisect_left(starts, b)
    if starts[i] != a or starts[j] != b:
        return []
    boundaries, at = set(), 0
    for seg in change.get("before_segs") or ():
        stop = at + len(seg[0])
        if len(seg) > 2 and seg[2] and a < stop and b > at:
            return []
        boundaries.add(bisect.bisect_left(starts, at + len(seg[0]) - len(seg[0].lstrip())))
        boundaries.add(bisect.bisect_left(starts, at + len(seg[0].rstrip())))
        at = stop

    anchor = seed(text, i, j)
    hits = {}
    for doc in scope.docs:
        if doc.ext not in verified.SCRIPT | {".json"}:
            named_until = verified.values(doc)[0]
            for _, spans, mode, positions in verified.matches(doc, text, offsets):
                if spans[0][0] < named_until:
                    continue
                if doc.ext in verified.MARKUP - verified.MARKDOWN:
                    # For markup, a whole rendered block can prove the location
                    # of an isolated word or punctuation just after a link.
                    if kind(doc, spans, i, j) != "html":
                        continue
                    mode = Literal("html")
                # Deduplicate full matches and narrower windows by source offset.
                pos = spans[i][0] if i < len(text) else spans[-1][1]
                hits[doc.rel, pos] = doc, spans, mode, positions
        if doc.ext in (".htm", ".html"):
            # Static HTML has no interpolation. A shorter inline text node is
            # not a competing source for a complete block.
            continue
        for value, spans, mode in literals(doc):
            script = mode in ("'", '"', "`")
            for lo, hi in windows(text, anchor, value, boundaries, script):
                if mode == "markdown" and not lo and hi == len(text):
                    continue  # preserve the whole-block Markdown and table checks
                if lo or hi < len(text):
                    segment = (not lo or lo in boundaries) and (hi == len(text) or hi in boundaries)
                    if mode == "attr" or (len(source.WORD.findall(value)) < 2 and not segment):
                        continue
                    if i == j and ((i == hi < len(text)) or (i == lo > 0)):
                        continue  # insertion at a join could belong to either side
                pos = spans[i - lo][0] if i < hi else spans[-1][1]
                hits[doc.rel, pos] = doc, spans, Literal(mode), offsets[lo:hi]
    return list(hits.values())
