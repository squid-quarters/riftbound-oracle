"""Prepare the served copy while preserving the checked-in sample and source HTML."""
import argparse
from base64 import b64encode
from hashlib import sha256
from html import escape
from html.parser import HTMLParser
from pathlib import Path
import re
from shutil import copytree, ignore_patterns

# The checked-in rulebook search and report clipboard/overlay scripts. Review and
# update these hashes when either renderer changes its executable source.
APPROVED_SCRIPTS = {
    "sha256-V90FH58l27zX8d2X8apJiH94+OyaCnFksq+zpCNl+gU=",
    "sha256-7GCFyzEdWmTkB7mncEchjZ8hHpQBzDMZ67M4hp4nf+0=",
}
DOCUMENT_HEAD = re.compile(
    r'^<!doctype html>\s*<html\b[^>]*>\s*<head>\s*<meta charset="utf-8">', re.I
)


class InlineScripts(HTMLParser):
    def __init__(self):
        super().__init__()
        self.active = None
        self.hashes = set()

    def handle_starttag(self, tag, attrs):
        if tag == "script":
            if attrs:
                raise ValueError("Expected a reviewed inline script")
            self.active = []

    def handle_data(self, data):
        if self.active is not None:
            self.active.append(data)

    def handle_endtag(self, tag):
        if tag == "script" and self.active is not None:
            source = "".join(self.active).encode()
            digest = "sha256-" + b64encode(sha256(source).digest()).decode()
            if digest not in APPROVED_SCRIPTS:
                raise ValueError("Review the changed site script before updating its CSP hash")
            self.hashes.add(digest)
            self.active = None


def protect_document(source):
    head = DOCUMENT_HEAD.match(source)
    if head is None:
        raise ValueError("Expected charset at the start of the document head")
    if re.search(r'<meta\b[^>]*(?:content-security-policy|\breferrer\b)', source, re.I):
        raise ValueError("Expected a source document without an existing policy")
    scripts = InlineScripts()
    scripts.feed(source)
    scripts.close()
    if scripts.active is not None:
        raise ValueError("Unclosed inline script")
    allowed_scripts = " ".join("'" + h + "'" for h in sorted(scripts.hashes)) or "'none'"
    policy = (
        "default-src 'none'; base-uri 'none'; form-action 'none'; "
        "img-src 'self' data: https://cmsassets.rgpub.io; style-src 'self' 'unsafe-inline'; "
        "frame-src 'self'; script-src " + allowed_scripts
    )
    meta = (
        '\n<meta http-equiv="Content-Security-Policy" content="' + escape(policy, quote=False)
        + '">\n<meta name="referrer" content="no-referrer">'
    )
    return source[:head.end()] + meta + source[head.end():]


def prepare(source, output):
    copytree(source, output, ignore=ignore_patterns("*.py", "__pycache__", ".DS_Store"))
    for page in sorted(output.rglob("*.html")):
        try:
            html = protect_document(page.read_text(encoding="utf-8"))
        except ValueError as error:
            raise ValueError(f"{page.relative_to(output)}: {error}") from error
        page.write_text(html, encoding="utf-8")


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--output", required=True, type=Path)
    prepare(Path(__file__).parent, cli.parse_args().output)
