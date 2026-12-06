"""Check the static bundle as a GitHub Pages project, without a browser.

Run: python -m unittest discover -s tests -p 'test_static_site.py' -v
These checks deliberately do not claim that WebGL or camera tracking worked.
"""

from __future__ import annotations

import functools
import http.server
import json
import pathlib
import re
import threading
import unittest
import urllib.parse
import urllib.request
from html.parser import HTMLParser


ROOT = pathlib.Path(__file__).resolve().parents[1]


class ResourceParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.resources: list[str] = []
        self.local_links: list[str] = []
        self.import_maps: list[dict] = []
        self._import_map = False
        self._map_data = ""

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag in {"script", "img", "source", "video", "audio", "iframe"}:
            if attrs.get("src"):
                self.resources.append(attrs["src"])
        if tag == "video" and attrs.get("poster"):
            self.resources.append(attrs["poster"])
        if tag == "link" and attrs.get("href"):
            if attrs.get("rel") in {"stylesheet", "icon", "preload", "modulepreload", "manifest"}:
                self.resources.append(attrs["href"])
        if tag == "a" and attrs.get("href"):
            href = attrs["href"]
            if not urllib.parse.urlsplit(href).scheme and not href.startswith("#"):
                self.local_links.append(href)
        if tag == "script" and attrs.get("type") == "importmap":
            self._import_map = True
            self._map_data = ""

    def handle_data(self, data):
        if self._import_map:
            self._map_data += data

    def handle_endtag(self, tag):
        if tag == "script" and self._import_map:
            self.import_maps.append(json.loads(self._map_data))
            self._import_map = False


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


def local_path(owner: pathlib.Path, url: str) -> pathlib.Path | None:
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme or parsed.netloc or not parsed.path:
        return None
    if parsed.path.startswith("/"):
        raise AssertionError(f"Root-absolute path breaks a GitHub Pages project URL: {owner.name}: {url}")
    path = (owner.parent / urllib.parse.unquote(parsed.path)).resolve()
    if not path.is_relative_to(ROOT):
        raise AssertionError(f"Resource escapes the site directory: {owner.name}: {url}")
    return path


class StaticSiteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pages = {}
        for name in ("index.html", "ar.html", "target.html", "share.html"):
            path = ROOT / name
            parser = ResourceParser()
            if path.exists():
                parser.feed(path.read_text(encoding="utf-8"))
            cls.pages[path] = parser
        handler = functools.partial(QuietHandler, directory=str(ROOT.parent))
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = f"http://127.0.0.1:{cls.server.server_port}/{ROOT.name}/"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def test_entry_pages_are_real_html(self):
        for path in self.pages:
            with self.subTest(page=path.name):
                self.assertTrue(path.is_file(), f"Missing {path.name}")
                html = path.read_text(encoding="utf-8")
                self.assertIn("<html", html.lower())
                self.assertIn("<title", html.lower())
                self.assertRegex(html, r"(?i)name\s*=\s*[\"']viewport[\"']")

    def test_page_resources_work_from_project_subpath(self):
        for owner, parser in self.pages.items():
            for url in parser.resources + parser.local_links:
                with self.subTest(page=owner.name, resource=url):
                    path = local_path(owner, url)
                    if path is None:
                        continue
                    self.assertTrue(path.exists(), f"Missing {path.relative_to(ROOT)}")
                    relative = path.relative_to(ROOT).as_posix()
                    with urllib.request.urlopen(self.base + urllib.parse.quote(relative), timeout=5) as response:
                        self.assertEqual(response.status, 200)
                        self.assertGreater(len(response.read()), 0)

    def test_import_maps_resolve_to_shipped_files(self):
        found = False
        for owner, parser in self.pages.items():
            for import_map in parser.import_maps:
                for name, url in import_map.get("imports", {}).items():
                    found = True
                    with self.subTest(page=owner.name, module=name):
                        self.assertFalse(urllib.parse.urlsplit(url).scheme, f"External runtime dependency: {url}")
                        path = local_path(owner, url)
                        self.assertIsNotNone(path)
                        self.assertTrue(path.exists(), f"Missing import map path: {url}")
        self.assertTrue(found, "No import map found; update this check if bundling changes")

    def test_application_relative_imports_exist(self):
        pattern = re.compile(r"(?:from\s*|import\s*\(\s*|import\s*)[\"'](\.{1,2}/[^\"']+)[\"']")
        files = list((ROOT / "js").glob("*.js"))
        self.assertTrue(files, "Application JavaScript is missing")
        for owner in files:
            for url in pattern.findall(owner.read_text(encoding="utf-8")):
                with self.subTest(module=owner.name, dependency=url):
                    path = local_path(owner, url)
                    self.assertTrue(path and path.is_file(), f"Missing import {url}")

    def test_shipped_ar_target_is_not_empty(self):
        targets = list((ROOT / "assets" / "ar").glob("*.mind"))
        images = [p for p in (ROOT / "assets" / "ar").glob("*") if p.suffix.lower() in {".png", ".jpg", ".jpeg"}]
        self.assertTrue(targets, "Compiled image target is missing")
        self.assertTrue(images, "Printable target image is missing")
        for path in targets + images:
            with self.subTest(file=path.name):
                self.assertGreater(path.stat().st_size, 100)


if __name__ == "__main__":
    unittest.main(verbosity=2)
