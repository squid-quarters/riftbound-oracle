"""Rules inside PDF tables must not be emitted twice."""
import contextlib
import importlib.util
import io
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch


class Page:
    def extract_text(self):
        return "100. Game Concepts\n101. Deck Construction\n101.1. Keep this rule once."

    def extract_tables(self):
        return [[['101.', 'Deck Construction'], ['101.1.', 'Keep this\nrule once.']]]


class PDF:
    pages = [Page()]
    def __enter__(self): return self
    def __exit__(self, *args): pass


class ExtractionTests(unittest.TestCase):
    @staticmethod
    def load_module():
        spec = importlib.util.spec_from_file_location("pdf_extract", Path(__file__).with_name("pdf-extract.py"))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def load_extractor(self):
        # The unit fixture supplies page data; no installed PDF library or
        # network is required to test the extraction policy.
        fake = types.SimpleNamespace(open=lambda _: PDF())
        with patch.dict(sys.modules, {"pdfplumber": fake}):
            return self.load_module()

    def test_rule_table_prose_has_one_representation(self):
        extractor = self.load_extractor()
        with contextlib.redirect_stderr(io.StringIO()) as progress:
            text = extractor.extract_text("fixture.pdf")
        self.assertEqual(text, Page().extract_text())
        self.assertNotIn("|", text)
        self.assertEqual(text.count("101.1."), 1)
        self.assertIn("PROGRESS:1/1", progress.getvalue())

    def test_additional_tables_require_explicit_opt_in(self):
        extractor = self.load_extractor()
        with contextlib.redirect_stderr(io.StringIO()):
            text = extractor.extract_text("fixture.pdf", include_tables=True)
        self.assertIn("| 101.1. | Keep this\nrule once. |", text)


    @unittest.skipUnless(importlib.util.find_spec("pdfplumber"), "optional PDF environment")
    def test_locked_engine_extracts_a_local_document(self):
        stream = b"BT /F1 12 Tf 72 720 Td (A local extraction fixture) Tj ET"
        objects = [
            b"<< /Type /Catalog /Pages 2 0 R >>",
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
            f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream",
        ]
        pdf = bytearray(b"%PDF-1.4\n")
        offsets = []
        for number, body in enumerate(objects, 1):
            offsets.append(len(pdf))
            pdf.extend(f"{number} 0 obj\n".encode() + body + b"\nendobj\n")
        xref = len(pdf)
        pdf.extend(b"xref\n0 6\n0000000000 65535 f \n")
        for offset in offsets:
            pdf.extend(f"{offset:010} 00000 n \n".encode())
        pdf.extend(f"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
        extractor = self.load_module()
        with tempfile.TemporaryDirectory() as scratch, contextlib.redirect_stderr(io.StringIO()):
            path = Path(scratch) / "fixture.pdf"
            path.write_bytes(pdf)
            self.assertIn("A local extraction fixture", extractor.extract_text(path))


if __name__ == "__main__":
    unittest.main()
