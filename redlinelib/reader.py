"""Rebuild local documents as a passive reading view. Only our nonced scripts run here."""

import html
from html.parser import HTMLParser
from urllib.parse import urlsplit

TAGS = set(
    """html head body title main article aside section header footer nav div span p h1 h2 h3 h4 h5 h6
a abbr b bdi bdo blockquote br caption cite code col colgroup dd del details dfn dl dt em figcaption figure
hr i img ins kbd li mark ol pre q s samp small strong sub summary sup table tbody td tfoot th thead time
tr u ul var wbr ruby rt rp style link math semantics mrow mi mn mo msup msub mfrac mtext annotation""".split()
)
VOID = set("br col hr img link wbr".split())
SKIP = set("script template noscript iframe object embed svg textarea xmp plaintext".split())
PLAIN = set("id class lang dir title alt colspan rowspan scope headers start open datetime encoding".split())


class ReadingHTML(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.parts, self.blocked = [], []

    def handle_starttag(self, name, attrs):
        if self.blocked or name in SKIP:
            if name in SKIP and name != "embed":
                self.blocked.append(name)
            return
        if name not in TAGS:
            return
        attrs = dict(attrs)
        if name == "link" and attrs.get("rel", "").lower() != "stylesheet":
            return
        picked = []
        for k, v in attrs.items():
            v = v or ""
            if k in ("href", "src"):
                try:
                    url = urlsplit(v)
                except ValueError:
                    continue
                if url.scheme or url.netloc or v.lstrip().startswith(("//", "\\")):
                    continue
            elif k not in PLAIN and not k.startswith("aria-") and not (k == "rel" and name == "link"):
                continue
            picked.append(' %s="%s"' % (k, html.escape(v, quote=True)))
        self.parts.append("<" + name + "".join(picked) + ">")

    def handle_endtag(self, name):
        if self.blocked:
            if self.blocked[-1] == name:
                self.blocked.pop()
        elif name in TAGS and name not in VOID:
            self.parts.append("</" + name + ">")

    def handle_startendtag(self, name, attrs):
        self.handle_starttag(name, attrs)
        self.handle_endtag(name)

    def handle_data(self, data):
        if not self.blocked:
            self.parts.append(
                html.escape(data, quote=False) if self.lasttag != "style" else data.replace("<", "\\3c ")
            )

    def handle_entityref(self, name):
        if not self.blocked:
            self.parts.append("&" + name + ";")

    def handle_charref(self, name):
        if not self.blocked:
            self.parts.append("&#" + name + ";")


def render(body, nonce, charset="utf-8"):
    parser = ReadingHTML()
    try:
        source = body.decode(charset, errors="replace")
    except LookupError:
        source = body.decode("utf-8", errors="replace")
    parser.feed(source)
    parser.close()
    page = "".join(parser.parts)
    scripts = "".join(
        '<script nonce="%s" data-redline="" src="/__redline/%s.js"></script>' % (nonce, name)
        for name in ("outbox", "language", "client")
    )
    end = page.lower().rfind("</body>")
    end = len(page) if end < 0 else end
    return ("<!doctype html>" + page[:end] + scripts + page[end:]).encode()


def policy(nonce=None):
    script = "'nonce-%s'" % nonce if nonce else "'none'"
    return (
        "default-src 'none'; script-src %s; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
        "font-src 'self'; connect-src 'self'; frame-src 'none'; frame-ancestors 'none'; form-action 'none'; "
        "worker-src 'none'; object-src 'none'; base-uri 'none'" % script
    )
