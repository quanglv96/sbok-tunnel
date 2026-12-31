"""
book_reflow.py - Dựng lại bố cục sách từ PDF: ghép dòng thành đoạn đúng nghĩa.

Cài đặt:   pip install pdfplumber
Dòng lệnh: python book_reflow.py sach.pdf -o sach.html     (.html | .json | .txt)
Trong app: from book_reflow import reflow_pdf
           book = reflow_pdf("sach.pdf")
           for b in book["blocks"]: print(b["type"], b["text"])

Các loại block: heading, paragraph, dialogue, list_item, poem, footnote.
Phần lõi reflow_pages() không phụ thuộc thư viện PDF: có thể đưa vào các từ
kèm tọa độ từ OCR hoặc nguồn khác (xem lớp Word và Page).
Module không sửa câu chữ, chỉ quyết định nối hay tách dòng.
"""
from __future__ import annotations

import argparse
import html
import json
import re
import unicodedata
from collections import Counter, defaultdict
from dataclasses import dataclass
from statistics import median


# ---------------------------------------------------------------- Cấu hình
@dataclass
class Config:
    paragraph_gap: float = 1.4      # khoảng cách dòng > x lần bình thường -> đoạn mới
    indent: float = 0.8             # thụt đầu dòng, tính theo cỡ chữ
    heading_size: float = 1.15      # cỡ chữ >= x lần thân bài -> tiêu đề
    footnote_size: float = 0.9      # cỡ chữ <= x lần thân bài -> có thể là chú thích
    margin_zone: float = 0.12       # vùng đầu/chân trang (tỉ lệ chiều cao trang)
    repeat_pages: int = 3           # lặp lại từ x trang -> header/footer
    short_line: float = 0.15        # dòng hụt > x bề rộng cột -> dòng ngắn
    poem_min_lines: int = 4
    drop_hyphen: bool | None = None  # None: tự đoán (tiếng Việt giữ, tiếng khác bỏ)
    body_only: bool = False         # bỏ chú thích, chữ nhỏ, chú thích ảnh (app đọc thành tiếng)


# ---------------------------------------------------------------- Dữ liệu
@dataclass
class Word:
    text: str
    x0: float
    x1: float
    top: float                      # gốc tọa độ ở góc trên bên trái trang
    bottom: float
    size: float
    bold: bool = False


@dataclass
class Page:
    number: int
    width: float
    height: float
    words: list[Word]


@dataclass
class Line:
    text: str
    x0: float
    x1: float
    top: float
    bottom: float
    size: float
    bold: bool
    first_word: float               # bề rộng từ đầu tiên
    page: int
    column: int = 0                 # 0: một cột/cả trang, 1: cột trái, 2: cột phải
    band: int = 0
    left: float = 0                 # lề của cột chứa dòng này
    right: float = 0
    justified: bool = False         # cột căn đều hai bên
    kind: str = "text"

    @property
    def slack(self) -> float:
        return self.right - self.x1

    @property
    def width(self) -> float:
        return max(self.right - self.left, 1)


# ---------------------------------------------------------------- Mẫu nhận diện
CHAPTER = re.compile(
    r"^(chương|phần|hồi|quyển|tập|bài|chapter|part)\s+(\d+|[ivxlcdm]+|thứ\s+\w+|"
    r"một|hai|ba|bốn|năm|sáu|bảy|tám|chín|mười)(?!\w)", re.I)
CHAPTER_ONLY = re.compile(CHAPTER.pattern + r"\s*[.:]?$", re.I)
SECTION_WORD = re.compile(
    r"^(lời nói đầu|lời mở đầu|lời tựa|lời giới thiệu|mục lục|phụ lục|kết luận|"
    r"tài liệu tham khảo|lời kết|lời cảm ơn)$", re.I)
DIALOGUE = re.compile(r"^[-–—―]\s*(?=\S)")
LIST_ITEM = re.compile(r"^([•●▪◦‣*+]\s*|\d{1,3}[.)]\s+|[a-zđA-ZĐ]\)\s+)")
PAGE_NUMBER = re.compile(
    r"^[-–—~\[(|\s]*(?:(?:trang|page)\s*)?(\d{1,4}|[ivxlcdm]{1,7})"
    r"(\s*/\s*\d+)?[-–—~\])|\s]*$", re.I)
FOOTNOTE = re.compile(r"^(\(?\d{1,3}\)?[.)]?|\*+|\[\d+\]|[¹²³⁴⁵⁶⁷⁸⁹])\s*\S")
TERMINAL = re.compile(r"[.!?…:;][\"'”’»)\]\d¹²³⁴⁵⁶⁷⁸⁹]*$")
# Dòng mục lục: chấm dẫn rồi số trang ("Chương 1: Abc ..... 12")
TOC_LINE = re.compile(r"(?:[.…·_]\s?){3,}\d{1,4}$")
# Ba quy tắc dưới giống src/extract/pdfText.js, chỉ dùng khi body_only
SMALL_RATIO = 0.85
MARKER = re.compile(r"^[\d*†‡,]+$")
CAPTION = re.compile(
    r"^(?:(?:hình|ảnh|bảng|biểu đồ|sơ đồ|minh hoạ|minh họa|figure|fig\.?|table|chart)"
    r"\s*\d+(?:[.\-]\d+)*\s*[:.\-–—)]|(?:ảnh|nguồn ảnh|photo|source)\s*:)", re.I)
VIETNAMESE = re.compile(r"[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]", re.I)


def clean(text: str) -> str:
    text = unicodedata.normalize("NFC", text)
    text = re.sub(r"[\u200b\u200c\u200d\ufeff]", "", text)
    for lig, plain in (("ﬁ", "fi"), ("ﬂ", "fl"), ("ﬀ", "ff"), ("ﬃ", "ffi"), ("ﬄ", "ffl")):
        text = text.replace(lig, plain)
    return re.sub(r"[ \t\u00a0]+", " ", text).strip()


def starts_lower(text: str) -> bool:
    for ch in text:
        if ch.isalpha():
            return ch.islower()
        if ch.isdigit():
            return False
    return False


# ---------------------------------------------------------------- Từ -> dòng
def _rows(words: list[Word]) -> list[list[Word]]:
    """Gom các từ chồng nhau theo chiều dọc thành một hàng."""
    rows: list[dict] = []
    for w in sorted(words, key=lambda w: (w.top + w.bottom) / 2):
        target = None
        for r in reversed(rows[-4:]):
            overlap = min(r["bottom"], w.bottom) - max(r["top"], w.top)
            if overlap > 0.5 * min(r["bottom"] - r["top"], w.bottom - w.top):
                target = r
                break
        if target is None:
            rows.append({"top": w.top, "bottom": w.bottom, "size": w.size, "words": [w]})
        else:
            target["words"].append(w)
            if w.size > target["size"]:     # chữ lớn quyết định khung hàng, không phải số mũ
                target.update(top=w.top, bottom=w.bottom, size=w.size)
    rows.sort(key=lambda r: r["top"])
    return [sorted(r["words"], key=lambda w: w.x0) for r in rows]


def _find_gutter(rows: list[list[Word]], page: Page) -> tuple[float, float] | None:
    """Tìm khe trắng dọc giữa trang; trả về None nếu trang chỉ có một cột."""
    if len(rows) < 6:
        return None
    size = median(w.size for r in rows for w in r)
    step = max(size / 4, 1)
    x, end = page.width * 0.3, page.width * 0.7
    samples = []
    while x < end:
        crossing = sum(any(w.x0 < x < w.x1 for w in r) for r in rows)
        # Đếm riêng từng bên vì hai cột có thể lệch dòng nhau
        lhs = sum(any(w.x1 <= x for w in r) for r in rows)
        rhs = sum(any(w.x0 >= x for w in r) for r in rows)
        samples.append((x, crossing <= 0.25 * len(rows) and min(lhs, rhs) >= 5))
        x += step
    best, start = None, None
    for x, ok in samples + [(end, False)]:
        if ok and start is None:
            start = x
        elif not ok and start is not None:
            if best is None or x - start > best[1] - best[0]:
                best = (start, x - step)
            start = None
    if best and best[1] - best[0] >= 0.6 * size:
        return best
    return None


def _make_line(words: list[Word], page: int, column: int, band: int) -> Line:
    weights = Counter()
    for w in words:
        weights[round(w.size, 1)] += len(w.text)
    chars = sum(len(w.text) for w in words)
    size = weights.most_common(1)[0][0]
    main = [w for w in words if w.size >= size * 0.9] or words
    return Line(
        text=clean(" ".join(w.text for w in words)),
        x0=words[0].x0, x1=max(w.x1 for w in words),
        top=min(w.top for w in main), bottom=max(w.bottom for w in main),
        size=size, bold=sum(len(w.text) for w in words if w.bold) > 0.6 * chars,
        first_word=words[0].x1 - words[0].x0, page=page, column=column, band=band)


def document_gutters(pages: list[Page]) -> dict[int, tuple[float, float] | None]:
    """Khe giữa của từng trang; trang ít chữ mượn khe của các trang khác."""
    rows = {p.number: _rows([w for w in p.words if w.text.strip()]) for p in pages}
    found = {p.number: _find_gutter(rows[p.number], p) for p in pages}
    known = [g for g in found.values() if g]
    if len(known) >= max(1, 0.5 * sum(bool(r) for r in rows.values())):
        mid = median((a + b) / 2 for a, b in known)
        for n, g in found.items():
            crossing = sum(any(w.x0 < mid < w.x1 for w in r) for r in rows[n])
            if not g and crossing <= 0.25 * len(rows[n]):
                found[n] = (mid, mid)
    return found


def page_lines(page: Page, gutter: tuple[float, float] | None) -> list[Line]:
    """Tách cột và trả về các dòng theo đúng thứ tự đọc."""
    rows = _rows([w for w in page.words if w.text.strip()])
    if not gutter:
        return [_make_line(r, page.number, 0, 0) for r in rows]
    mid = (gutter[0] + gutter[1]) / 2
    out, pending, band = [], [], 0

    def flush():
        # Dựng lại hàng riêng cho từng cột vì hai cột có thể lệch dòng nhau
        for column, side in ((1, [w for w in pending if w.x1 <= mid]),
                             (2, [w for w in pending if w.x1 > mid])):
            out.extend(_make_line(r, page.number, column, band) for r in _rows(side))
        pending.clear()

    for r in rows:
        if any(w.x0 < mid < w.x1 for w in r):       # dòng chạy ngang cả trang
            flush()
            out.append(_make_line(r, page.number, 0, band + 1))
            band += 2
        else:
            pending.extend(r)
    flush()
    return out


# ---------------------------------------------------------------- Header, footer
def strip_margins(pages: list[Page], body: float, cfg: Config) -> tuple[list[Page], list[str]]:
    """Bỏ số trang và dòng lặp lại. Chạy trước khi tách cột."""
    seen: dict = defaultdict(set)
    zone: list[tuple[int, Line, list[Word], tuple]] = []
    for p in pages:
        rows = _rows([w for w in p.words if w.text.strip()])
        for i in sorted({0, 1, len(rows) - 2, len(rows) - 1} & set(range(len(rows)))):
            l = _make_line(rows[i], p.number, 0, 0)
            at_top = l.bottom <= p.height * cfg.margin_zone
            at_bottom = l.top >= p.height * (1 - cfg.margin_zone)
            if not (at_top or at_bottom) or l.size > body * 1.1:
                continue
            # "Chương 1", "Chương 2"... là tiêu đề thật nên không gộp theo số
            key_text = l.text if CHAPTER.match(l.text) else re.sub(r"\d+", "#", l.text)
            key = (at_top, key_text.lower())
            seen[key].add((p.number, round(l.top)))
            zone.append((p.number, l, rows[i], key))
    removed, drop = [], set()
    need = max(2, min(cfg.repeat_pages, len(pages) // 2))   # tài liệu ngắn thì nới ngưỡng
    for number, l, words, key in zone:
        near = {n for n, y in seen[key] if abs(y - l.top) <= 6}
        if len(near) >= need or PAGE_NUMBER.match(l.text):
            drop.update(id(w) for w in words)
            removed.append(l.text)
    kept = [Page(p.number, p.width, p.height, [w for w in p.words if id(w) not in drop])
            for p in pages]
    return kept, removed


# ---------------------------------------------------------------- Lề, nhịp dòng
def _percentile(values: list[float], q: float) -> float:
    values = sorted(values)
    return values[min(len(values) - 1, max(0, round(q * (len(values) - 1))))]


def assign_margins(lines: list[Line], body: float) -> None:
    """Lề tính theo từng trang; trang ít chữ mượn lề của trang cùng chẵn/lẻ."""
    groups, shared = defaultdict(list), defaultdict(list)
    for l in lines:
        groups[(l.page, l.column)].append(l)
        if abs(l.size - body) <= 0.1 * body:
            shared[(l.page % 2, l.column)].append(l)
    everything = [l for l in lines if abs(l.size - body) <= 0.1 * body] or lines
    for (page, col), group in groups.items():
        own = [l for l in group if abs(l.size - body) <= 0.1 * body]
        ref = own if len(own) >= 8 else shared.get((page % 2, col)) or everything
        left = _percentile([l.x0 for l in ref], 0.1)
        right = _percentile([l.x1 for l in ref], 0.95)
        if own:
            right = max(right, max(l.x1 for l in own))
            left = min(left, min(l.x0 for l in own))
        flush = sum(abs(l.x1 - right) < 1.5 for l in ref) >= 0.5 * len(ref)
        for l in group:
            l.left, l.right, l.justified = left, right, flush


def line_pitch(lines: list[Line], body: float) -> float:
    gaps = [b.top - a.top for a, b in zip(lines, lines[1:])
            if same_flow(a, b) and abs(a.size - body) < 1 and abs(b.size - body) < 1]
    return _percentile(gaps, 0.4) if gaps else body * 1.3


def same_flow(a: Line, b: Line) -> bool:
    return (a.page, a.column, a.band) == (b.page, b.column, b.band) and b.top > a.top


# ---------------------------------------------------------------- Phân loại dòng
def is_centered(l: Line) -> bool:
    lgap, rgap = l.x0 - l.left, l.right - l.x1
    return lgap > 1.5 * l.size and rgap > 1.5 * l.size and abs(lgap - rgap) < 1.5 * l.size


def classify(lines: list[Line], heights: dict[int, float], body: float, pitch: float,
             cfg: Config) -> None:
    in_note = None
    for l in lines:
        here = (l.page, l.column)
        if l.size <= body * cfg.footnote_size and l.top > heights[l.page] * 0.5 and (
                in_note == here or FOOTNOTE.match(l.text)):
            l.kind, in_note = "footnote", here
            continue
        in_note = None
        if not any(c.isalnum() for c in l.text) or DIALOGUE.match(l.text):
            continue
        short = l.slack > cfg.short_line * l.width and len(l.text) < 120
        sentence = bool(re.search(r"[.!?…,;:][\"”’»]?$", l.text))
        letters = [c for c in l.text if c.isalpha()]
        caps = len(letters) > 2 and all(c.isupper() for c in letters)
        if (l.size >= body * cfg.heading_size
                or (SECTION_WORD.match(l.text) and short)
                or (CHAPTER.match(l.text) and short and
                    (l.bold or caps or is_centered(l) or CHAPTER_ONLY.match(l.text)))
                or (l.bold and short and not sentence)
                or (caps and is_centered(l) and not sentence)):
            l.kind = "heading"
    mark_poems(lines, pitch, cfg)


def mark_poems(lines: list[Line], pitch: float, cfg: Config) -> None:
    """Thơ: nhiều dòng ngắn liên tiếp, phần lớn không kết thúc bằng dấu câu."""
    def flush(run, before):
        # Dòng đầu có thể là phần cuối của đoạn văn đứng trước
        if run and before and before.kind == "text" and (
                not breaks_before(before, run[0], pitch, cfg)):
            run = run[1:]
        # Thơ thụt lề thì bỏ các dòng nằm sát lề trái ở hai đầu
        if run and median(l.x0 - l.left for l in run) > cfg.indent * run[0].size:
            while run and run[0].x0 - run[0].left < 0.3 * run[0].size:
                run = run[1:]
            while run and run[-1].x0 - run[-1].left < 0.3 * run[-1].size:
                run = run[:-1]
        # Dòng lẻ tách bằng khoảng trống ở hai đầu không thuộc bài thơ
        def apart(a, b):
            return same_flow(a, b) and b.top - a.top > cfg.paragraph_gap * pitch
        while len(run) > 1 and apart(run[0], run[1]):
            run = run[1:]
        while len(run) > 1 and apart(run[-2], run[-1]):
            run = run[:-1]
        if len(run) < cfg.poem_min_lines:
            return
        ended = sum(bool(TERMINAL.search(l.text)) for l in run)
        if ended <= 0.5 * len(run):
            for l in run:
                l.kind = "poem"

    run: list[Line] = []
    before = last = None
    for l in lines:
        if l.kind == "footnote":
            continue
        ok = (l.kind == "text" and l.slack > cfg.short_line * l.width
              and not DIALOGUE.match(l.text) and not LIST_ITEM.match(l.text))
        if ok:
            if not run:
                before = last
            run.append(l)
        else:
            flush(run, before)
            run = []
        last = l
    flush(run, before)


# ---------------------------------------------------------------- Quyết định nối/tách
def breaks_before(prev: Line, cur: Line, pitch: float, cfg: Config) -> bool:
    """True nếu cur mở đầu đoạn mới, False nếu cur nối tiếp prev."""
    if TOC_LINE.search(prev.text) or (prev.text[-1:].isdigit() and CHAPTER.match(cur.text)):
        return True
    size = cur.size
    ended = bool(TERMINAL.search(prev.text))
    indented = cur.x0 - cur.left > cfg.indent * size
    prev_indented = prev.x0 - prev.left > cfg.indent * size
    # Còn thừa chỗ cho từ kế tiếp mà vẫn xuống dòng -> xuống dòng có chủ ý
    # (cột căn đều hai bên: dòng hụt lề phải luôn là dòng cuối đoạn)
    left_room = prev.slack > (0.4 * size if prev.justified else cur.first_word + 0.8 * size)

    if same_flow(prev, cur) and cur.top - prev.top > cfg.paragraph_gap * pitch:
        return True
    if indented:
        # Khối trích dẫn thụt lề cả khối: các dòng cùng lề, câu chưa hết
        same_indent = prev_indented and abs((cur.x0 - cur.left) - (prev.x0 - prev.left)) < 2
        return not (same_indent and not left_room and not ended)
    if DIALOGUE.match(cur.text) or LIST_ITEM.match(cur.text):
        return ended or left_room
    if left_room:
        very_short = prev.slack > cfg.short_line * prev.width
        return ended or (very_short and not starts_lower(cur.text))
    return False


def join_text(a: str, b: str, drop_hyphen: bool) -> str:
    if a.endswith("\u00ad"):
        return a[:-1] + b
    if re.search(r"\w[-‐]$", a) and starts_lower(b):
        return (a[:-1] if drop_hyphen else a) + b
    return f"{a} {b}"


def block_type(l: Line) -> str:
    if l.kind != "text":
        return l.kind
    if DIALOGUE.match(l.text):
        return "dialogue"
    return "list_item" if LIST_ITEM.match(l.text) else "paragraph"


def build_blocks(lines: list[Line], body: float, pitch: float, cfg: Config,
                 drop_hyphen: bool) -> list[dict]:
    blocks: list[dict] = []
    last: dict[str, tuple[Line, dict]] = {}     # chú thích đi luồng riêng với thân bài
    for l in lines:
        stream = "note" if l.kind == "footnote" else "main"
        prev, block = last.get(stream, (None, None))
        new, sep = True, None
        if prev is not None and prev.kind == l.kind:
            gap = l.top - prev.top
            if l.kind == "text":
                new = breaks_before(prev, l, pitch, cfg)
            elif l.kind == "heading":
                new = not (same_flow(prev, l) and abs(prev.size - l.size) < 0.6
                           and prev.bold == l.bold and gap < 1.8 * l.size
                           and not CHAPTER_ONLY.match(prev.text) and not CHAPTER.match(l.text))
            elif l.kind == "poem":
                far = same_flow(prev, l) and gap > cfg.paragraph_gap * pitch
                new, sep = gap > 4 * pitch, "\n\n" if far else "\n"
            else:
                new = bool(FOOTNOTE.match(l.text)) and (
                    prev.page != l.page or bool(TERMINAL.search(prev.text))
                    or prev.slack > cfg.short_line * prev.width)
        if new:
            block = {"type": block_type(l), "text": l.text, "page": l.page, "page_end": l.page}
            if l.kind == "heading":
                top = CHAPTER.match(l.text) or l.size >= 1.5 * body
                block["level"] = 1 if top else 2
            blocks.append(block)
        else:
            block["text"] = (block["text"] + sep + l.text if sep
                             else join_text(block["text"], l.text, drop_hyphen))
            block["page_end"] = l.page
        last[stream] = (l, block)
    for b in blocks:
        b["text"] = b["text"].replace("\u00ad", "")
    return blocks


# ---------------------------------------------------------------- Chỉ thân bài (body_only)
def drop_marker_words(pages: list[Page], small: float) -> list[Page]:
    """Bỏ số chú thích nhỏ đứng riêng; giữ số đầu hàng vì classify cần nó để nhận ra chú thích."""
    return [Page(p.number, p.width, p.height,
                 [w for r in _rows(p.words) for i, w in enumerate(r)
                  if not (i and w.size < small and MARKER.match(w.text))]) for p in pages]


def drop_lines(lines: list[Line], removed: list[str], unwanted) -> list[Line]:
    """Trả các dòng còn lại; dòng bị bỏ được ghi vào removed."""
    kept = []
    for l in lines:
        if unwanted(l):
            removed.append(l.text)
        else:
            kept.append(l)
    return kept


def strip_markers(w: dict) -> dict:
    """Bỏ số chú thích nhỏ dính sau từ của pdfplumber ("câu¹²," thành "câu,")."""
    small = SMALL_RATIO * max(c["size"] for c in w["chars"])
    chars = [c for i, c in enumerate(w["chars"])
             if not (i and c["size"] < small and MARKER.match(c["text"]))]
    if len(chars) == len(w["chars"]):
        return w
    return {**w, "chars": chars, "text": "".join(c["text"] for c in chars),
            "x1": max(c["x1"] for c in chars)}


# ---------------------------------------------------------------- Hàm chính
def reflow_pages(pages: list[Page], cfg: Config | None = None) -> dict:
    """Lõi xử lý: nhận các từ kèm tọa độ, trả về các block theo thứ tự đọc."""
    cfg = cfg or Config()
    sizes = Counter()
    for p in pages:
        for w in p.words:
            sizes[round(w.size * 2) / 2] += len(w.text)
    if not sizes:
        return {"blocks": [], "removed": []}
    body = sizes.most_common(1)[0][0]

    pages, removed = strip_margins(pages, body, cfg)
    small = SMALL_RATIO * body if cfg.body_only else 0
    if cfg.body_only:
        pages = drop_marker_words(pages, small)
    gutters = document_gutters(pages)
    lines = [l for p in pages for l in page_lines(p, gutters[p.number])]
    if cfg.body_only:
        lines = drop_lines(lines, removed, lambda l: l.size < small or CAPTION.match(l.text))
    if not lines:
        return {"blocks": [], "removed": removed}
    assign_margins(lines, body)
    pitch = line_pitch(lines, body)
    classify(lines, {p.number: p.height for p in pages}, body, pitch, cfg)
    if cfg.body_only:
        lines = drop_lines(lines, removed, lambda l: l.kind == "footnote")
    drop = cfg.drop_hyphen
    if drop is None:
        text = " ".join(l.text for l in lines)
        drop = len(VIETNAMESE.findall(text)) < 0.02 * max(len(text), 1)
    blocks = build_blocks(lines, body, pitch, cfg, drop)
    return {"blocks": blocks, "removed": removed}


def read_pdf(path: str, first: int = 1, last: int | None = None, drop_markers: bool = False):
    """Đọc PDF bằng pdfplumber. Trả về (pages, trang cần OCR, font mã cũ)."""
    import pdfplumber
    pages, scans, legacy = [], [], set()
    with pdfplumber.open(path) as pdf:
        for p in pdf.pages[first - 1:last]:
            words = []
            for w in p.extract_words(x_tolerance_ratio=0.15, keep_blank_chars=False,
                                     use_text_flow=False, return_chars=True):
                if drop_markers:
                    w = strip_markers(w)
                fonts = [c["fontname"].split("+")[-1] for c in w["chars"]]
                legacy.update(f for f in fonts if re.match(r"(\.?Vn[A-Z]|VNI)", f))
                bold = sum(bool(re.search(r"bold|black|heavy", f, re.I)) for f in fonts)
                words.append(Word(w["text"], w["x0"], w["x1"], w["top"], w["bottom"],
                                  median(c["size"] for c in w["chars"]), bold > len(fonts) / 2))
            if p.images and sum(len(w.text) for w in words) < 20:
                scans.append(p.page_number)
            pages.append(Page(p.page_number, float(p.width), float(p.height), words))
            p.close()
    return pages, scans, sorted(legacy)


def reflow_pdf(path: str, cfg: Config | None = None, first: int = 1,
               last: int | None = None) -> dict:
    pages, scans, legacy = read_pdf(path, first, last, bool(cfg and cfg.body_only))
    book = reflow_pages(pages, cfg)
    book["pages_need_ocr"] = scans
    book["warnings"] = []
    if scans:
        book["warnings"].append(f"{len(scans)} trang là ảnh scan, cần OCR trước.")
    if legacy:
        book["warnings"].append(
            "Font mã cũ TCVN3/VNI, cần chuyển sang Unicode: " + ", ".join(legacy))
    return book


# ---------------------------------------------------------------- Xuất kết quả
def to_text(book: dict) -> str:
    return "\n\n".join(b["text"] for b in book["blocks"]) + "\n"


def to_html(book: dict, title: str = "Sách") -> str:
    out = []
    for b in book["blocks"]:
        t = html.escape(b["text"]).replace("\n", "<br>")
        tag = f"h{b['level']}" if b["type"] == "heading" else "p"
        out.append(f'<{tag} class="{b["type"]}" data-page="{b["page"]}">{t}</{tag}>')
    css = ("body{max-width:38em;margin:2em auto;padding:0 1em;font:1.1em/1.7 serif}"
           "p{margin:.6em 0}h1,h2{line-height:1.3;margin:1.6em 0 .6em}"
           ".poem{margin:1em 2em;font-style:italic}.list_item{margin-left:1.5em}"
           ".footnote{font-size:.85em;opacity:.75;border-left:2px solid;padding-left:.7em}")
    return (f'<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8">'
            f'<meta name="viewport" content="width=device-width"><title>{html.escape(title)}'
            f"</title><style>{css}</style></head><body>\n" + "\n".join(out) + "\n</body></html>\n")


def main() -> None:
    ap = argparse.ArgumentParser(description="Dựng lại bố cục sách từ PDF")
    ap.add_argument("pdf")
    ap.add_argument("-o", "--output", default="output.html", help=".html, .json hoặc .txt")
    ap.add_argument("--first", type=int, default=1, help="trang bắt đầu")
    ap.add_argument("--last", type=int, help="trang kết thúc")
    ap.add_argument("--body-only", action="store_true",
                    help="bỏ chú thích, chữ nhỏ, chú thích ảnh")
    a = ap.parse_args()
    book = reflow_pdf(a.pdf, Config(body_only=a.body_only), first=a.first, last=a.last)
    if a.output.endswith(".json"):
        data = json.dumps(book, ensure_ascii=False, indent=2)
    elif a.output.endswith(".txt"):
        data = to_text(book)
    else:
        data = to_html(book, a.pdf)
    with open(a.output, "w", encoding="utf-8") as f:
        f.write(data)
    print(f"{a.output}: {dict(Counter(b['type'] for b in book['blocks']))}, "
          f"bỏ {len(book['removed'])} dòng đầu/chân trang")
    for w in book["warnings"]:
        print("Cảnh báo:", w)


if __name__ == "__main__":
    main()
