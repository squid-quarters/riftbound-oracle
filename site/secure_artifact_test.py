import re
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from secure_artifact import prepare, protect_document

SITE = Path(__file__).parent
META = re.compile(r'\n<meta http-equiv="Content-Security-Policy"[^>]+>\n<meta name="referrer"[^>]+>')
DOCUMENT = '<!doctype html><html><head><meta charset="utf-8"><title>Fixture</title></head>{}</html>'


class PagesResourcePolicyTests(unittest.TestCase):
    def test_served_copy_preserves_documents_and_report_scripts(self):
        with TemporaryDirectory() as scratch:
            output = Path(scratch) / "site"
            prepare(SITE, output)
            pages = list(SITE.rglob("*.html"))
            self.assertGreater(len(pages), 0)
            for source in pages:
                with self.subTest(source=source.name):
                    before = source.read_text()
                    page = (output / source.relative_to(SITE)).read_text()
                    self.assertEqual(META.sub("", page), before)
                    self.assertLess(page.index('Content-Security-Policy'), page.index("<title>"))
                    self.assertIn('name="referrer" content="no-referrer"', page)
                    if "<script>" in before:
                        self.assertIn("script-src 'sha256-", page)
                    else:
                        self.assertIn("script-src 'none'", page)
            self.assertEqual((output / "assets/site.css").read_bytes(), (SITE / "assets/site.css").read_bytes())
            self.assertEqual((output / "img/banner.png").read_bytes(), (SITE / "img/banner.png").read_bytes())

    def test_unreviewed_inline_script_or_competing_policy_refuses_build(self):
        with self.assertRaisesRegex(ValueError, "Review the changed site script"):
            protect_document(DOCUMENT.format("<script>console.log('unreviewed fixture')</script>"))
        with self.assertRaisesRegex(ValueError, "existing policy"):
            protect_document(DOCUMENT.format('<meta name="referrer" content="origin">'))


if __name__ == "__main__":
    unittest.main()
