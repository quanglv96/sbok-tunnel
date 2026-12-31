"""Test python/book_reflow.py, chạy từ test/bookReflow.test.js. Không cần pdfplumber."""
import json
import os
import sys
import tempfile
import types
import unittest
from unittest import mock

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "python"))
import book_reflow as br  # noqa: E402

LONG = "Nội dung thân bài đủ dài để chạm lề phải của trang"


def words(text, top, size=12.0, x=50.0, right=None):
    """Một dòng; có `right` thì giãn chữ để chạm lề phải (khe hẹp, không bị nhận nhầm là hai cột)."""
    parts = text.split()
    gap = size * 0.3
    char = size * 0.5
    if right:
        char = (right - x - gap * (len(parts) - 1)) / sum(map(len, parts))
    widths = [len(p) * char for p in parts]
    out = []
    for p, w in zip(parts, widths):
        out.append(br.Word(p, x, x + w, top, top + size, size))
        x += w + gap
    return out


def page(number, rows):
    """rows = [(text, top, size, đầy dòng)]"""
    ws = [w for text, top, size, full in rows
          for w in words(text, top, size, right=450 if full else None)]
    return br.Page(number, 500, 800, ws)


def book(pages, body_only=True):
    return br.reflow_pages(pages, br.Config(body_only=body_only))


def body(first, count):
    return [(LONG, first + 16 * i, 12.0, True) for i in range(count)]


class ReflowTest(unittest.TestCase):
    def test_ac1_ac2_join_across_pages_and_drop_page_number(self):
        r = book([
            page(1, body(100, 9) + [("câu này chưa hết và còn chạy tiếp sang", 244, 12.0, True),
                                    ("1", 770, 12.0, False)]),
            page(2, [("trang sau mới hết.", 100, 12.0, False)] + body(148, 9)
                 + [("2", 770, 12.0, False)]),
        ])
        joined = [b for b in r["blocks"] if "chạy tiếp sang trang sau mới hết." in b["text"]]
        self.assertEqual([b["page"] for b in joined], [1])
        self.assertEqual(r["removed"], ["1", "2"])

    def notes_page(self):
        p = page(1, body(100, 10) + [
            ("Hình 1.2: Sơ đồ nhà máy", 300, 12.0, False),
            ("1 Chú thích cỡ nhỏ.", 650, 9.0, False),
            ("2 Chú thích gần bằng thân bài.", 690, 10.6, False)])
        last = max((w for w in p.words if w.top == 244), key=lambda w: w.x1)
        p.words.append(br.Word("12", last.x1 + 1, last.x1 + 7, 243, 250, 7.0))
        return p

    def test_ac4_body_only_drops_notes_captions_markers(self):
        r = book([self.notes_page()])
        text = " ".join(b["text"] for b in r["blocks"])
        self.assertIn(LONG, text)
        for gone in ("Chú thích", "Hình 1.2", "12"):
            self.assertNotIn(gone, text)
        self.assertEqual(len(r["removed"]), 3)

    def test_ac10_default_keeps_notes_captions_markers(self):
        r = book([self.notes_page()], body_only=False)
        text = " ".join(b["text"] for b in r["blocks"])
        for kept in ("Chú thích cỡ nhỏ", "Hình 1.2", "12"):
            self.assertIn(kept, text)
        self.assertIn("footnote", {b["type"] for b in r["blocks"]})

    def test_ac5_toc_lines_stay_separate(self):
        toc = ["Chương 1: Khởi đầu ........ 5", "Chương 2: Đi tiếp ........ 19",
               "Chương 3: Về nhà 40", "Chương 4: Kết 55"]
        r = book([page(1, [(t, 100 + 16 * i, 12.0, True) for i, t in enumerate(toc)]),
                  page(2, [("Chương 1", 100, 12.0, False)] + body(132, 10))])
        self.assertEqual([b["text"] for b in r["blocks"]][:5], toc + ["Chương 1"])

    def test_ac5_year_at_line_end_still_joins(self):
        r = book([page(1, body(100, 9) + [("mọi chuyện bắt đầu từ mùa thu năm 1995", 244, 12.0, True),
                                          ("khi ông về quê.", 260, 12.0, False)])])
        self.assertTrue(any("năm 1995 khi ông về quê." in b["text"] for b in r["blocks"]))

    def test_long_book_keeps_every_page(self):
        r = book([page(n, body(100, 20) + [(str(n), 770, 12.0, False)]) for n in range(1, 301)])
        self.assertEqual(sum(b["text"].count(LONG) for b in r["blocks"]), 6000)
        self.assertEqual(len(r["removed"]), 300)


def fake_pdfplumber(word_chars):
    """pdfplumber giả: một trang, mỗi từ là [(ký tự, cỡ chữ)]."""
    found = []
    for i, chars in enumerate(word_chars):
        cs = [{"text": t, "size": s, "fontname": "Arial", "x1": 50.0 + 60 * i + 6 * (k + 1)}
              for k, (t, s) in enumerate(chars)]
        found.append({"text": "".join(t for t, _ in chars), "x0": 50.0 + 60 * i, "x1": cs[-1]["x1"],
                      "top": 100.0, "bottom": 112.0, "chars": cs})
    pg = types.SimpleNamespace(extract_words=lambda **_: found, images=[], page_number=1,
                               width=500, height=800, close=lambda: None)
    pdf = mock.MagicMock()
    pdf.__enter__.return_value.pages = [pg]
    return types.SimpleNamespace(open=lambda _path: pdf)


def chars(text, size=12.0):
    return [(c, size) for c in text]


class ReadPdfTest(unittest.TestCase):
    WORDS = [chars("câu") + chars("12", 7.0), chars("nhà") + chars("3", 7.0) + chars(","),
             chars("1995"), chars("a") + chars("12", 7.0)]

    def read(self, **kw):
        with mock.patch.dict(sys.modules, pdfplumber=fake_pdfplumber(self.WORDS)):
            return [w.text for w in br.read_pdf("x.pdf", **kw)[0][0].words]

    def test_ac4_drop_small_markers_keep_normal_numbers(self):
        self.assertEqual(self.read(drop_markers=True), ["câu", "nhà,", "1995", "a"])

    def test_ac10_markers_kept_by_default(self):
        self.assertEqual(self.read(), ["câu12", "nhà3,", "1995", "a12"])

    def test_ac4_ac10_command_line(self):
        with tempfile.TemporaryDirectory() as d, \
                mock.patch.dict(sys.modules, pdfplumber=fake_pdfplumber(self.WORDS)):
            for flags, first in (([], "câu12"), (["--body-only"], "câu")):
                for ext in ("json", "html", "txt"):
                    out = os.path.join(d, "b." + ext)
                    with mock.patch.object(sys, "argv", ["x", "x.pdf", "-o", out, *flags]):
                        br.main()
                    with open(out, encoding="utf-8") as f:
                        data = f.read()
                    self.assertIn(first + " nhà", data)
                    if ext == "json":
                        self.assertIn("removed", json.loads(data))


if __name__ == "__main__":
    unittest.main()
