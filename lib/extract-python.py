#!/usr/bin/env python3
"""Document extraction for dsh-kb-layers.

Invoked as a child process so a pathological PDF cannot stall the Harness event
loop. Writes the extracted Markdown to ``out`` and prints one JSON object of
statistics on stdout.

    extract.py <kind> <source> <out> [extra]

kinds:
    pdf        page markers + page text + per-page figure signal
    docx       headings, paragraphs, tables; embedded pictures saved to [extra]
    doc        legacy .doc: OLE2 piece table, or RTF/HTML/docx under a .doc name
    pptx       one section per slide, pictures saved to [extra]
    xlsx       one section per sheet, markdown tables
    pdf-page   render one page to PNG (extra = 1-based page number)
    xlsx-sheet dump one sheet as a markdown table (extra = sheet name)
"""

import html
import json
import os
import re
import struct
import sys


def fail(message, code=3):
    sys.stderr.write(str(message))
    sys.exit(code)


def write_text(path, text):
    parent = os.path.dirname(os.path.abspath(path))
    if parent and not os.path.isdir(parent):
        os.makedirs(parent, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)


def cell_text(value):
    text = "" if value is None else str(value)
    return text.replace("\r", " ").replace("\n", " ").replace("|", "\\|").strip()


def markdown_table(rows):
    width = max((len(row) for row in rows), default=0)
    if width == 0:
        return ""
    padded = [row + [""] * (width - len(row)) for row in rows]
    lines = ["| " + " | ".join(padded[0]) + " |", "|" + "|".join([" --- "] * width) + "|"]
    for row in padded[1:]:
        lines.append("| " + " | ".join(row) + " |")
    return "\n".join(lines)


# A numbered heading, in the shapes Chinese standards and manuals actually use:
# "第3章", "3.2.1 概述", "（二）运行方式", "附录A", "A.1 术语".
HEADING_NUMBERED = re.compile(
    r"^(?:"
    r"第\s*[一二三四五六七八九十百千零〇0-9]{1,4}\s*[章节篇部卷]"
    r"|附\s*[录件]\s*[A-Za-z一二三四五六七八九十0-9]{0,3}"
    r"|\d{1,2}(?:\.\d{1,4}){0,4}[\s、.．:：]"
    r"|[（(]\s*[一二三四五六七八九十0-9]{1,3}\s*[)）]"
    r"|[A-Z]{1,3}(?:\.\d{1,3}){1,4}\s"
    r")"
)

# A page number, a running head, or a bare figure caption is not a heading.
NOT_HEADING = re.compile(
    r"^(?:[-—–\s]*\d{1,4}[-—–\s]*|第\s*\d+\s*页\s*/?\s*共\s*\d+\s*页|共\s*\d+\s*页.*)$"
)


def norm_title(text):
    """Compare titles ignoring the spaces a PDF inserts between CJK glyphs."""
    return re.sub(r"\s+", "", text or "")


def clean_line(text):
    return re.sub(r"[ \t\u3000]+", " ", (text or "")).strip()


def toc_marks(document):
    """Bookmark tree as ``{page: [(level, title), ...]}``, or {} when absent."""
    try:
        toc = document.get_toc(simple=True)
    except Exception:
        return {}
    marks = {}
    for entry in toc or []:
        if not isinstance(entry, (list, tuple)) or len(entry) < 3:
            continue
        try:
            level = int(entry[0])
            page = int(entry[2])
        except (TypeError, ValueError):
            continue
        title = clean_line(str(entry[1] or ""))
        # page <= 0 is an external link, not a place in this document.
        if page < 1 or len(title) < 2 or len(title) > 120:
            continue
        if level < 1 or level > 6:
            continue
        marks.setdefault(page, []).append((level, title))
    # A single stray bookmark is not a table of contents.
    if sum(len(items) for items in marks.values()) < 3:
        return {}
    for page in marks:
        marks[page] = marks[page][:40]
    return marks


def font_marks(document):
    """Rebuild headings from font size and weight when the PDF has no bookmarks.

    Two passes because body text size is only knowable across the whole file,
    and because a running head repeats on hundreds of pages — the repeat count
    is the cheapest way to tell it apart from a real chapter title.
    """
    per_page = {}
    sizes = {}
    total_pages = document.page_count
    for index in range(total_pages):
        page = document.load_page(index)
        try:
            blocks = page.get_text("dict")["blocks"]
        except Exception:
            continue
        lines = []
        for block in blocks:
            for line in block.get("lines", []):
                spans = line.get("spans", [])
                text = clean_line("".join(str(span.get("text") or "") for span in spans))
                if text == "":
                    continue
                size = max((float(span.get("size") or 0) for span in spans), default=0.0)
                bold = any(int(span.get("flags") or 0) & 16 for span in spans)
                lines.append((text, size, bold))
                key = round(size, 1)
                sizes[key] = sizes.get(key, 0) + len(text)
        if lines:
            per_page[index + 1] = lines
    if not sizes:
        return {}

    body = max(sizes.items(), key=lambda item: item[1])[0]
    if body <= 0:
        return {}

    counts = {}
    raw = {}
    for page_no, lines in per_page.items():
        for text, size, bold in lines:
            if len(text) < 2 or len(text) > 80:
                continue
            if NOT_HEADING.match(text):
                continue
            big = size >= body * 1.15
            if not big and not bold:
                continue
            # A bold word inside a paragraph has no heading numbering and no
            # size lift; requiring one of the two keeps prose out of the tree.
            if not big and not HEADING_NUMBERED.match(text):
                continue
            if big and size < body * 1.3 and not HEADING_NUMBERED.match(text):
                continue
            if text.endswith(("。", "，", "；", ",", ";", "：")):
                continue
            key = norm_title(text)
            if key == "":
                continue
            counts[key] = counts.get(key, 0) + 1
            raw.setdefault(key, (size, text))
    if not raw:
        return {}

    # Running heads repeat; real headings do not.
    ceiling = max(3, int(total_pages * 0.08))
    kept = {key: value for key, value in raw.items() if counts.get(key, 0) <= ceiling}
    if len(kept) < 3:
        return {}

    marks = {}
    for key, (size, text) in kept.items():
        if size >= body * 1.55:
            level = 1
        elif size >= body * 1.28:
            level = 2
        else:
            level = 3
        page_no = next(
            (page for page, lines in per_page.items() if any(norm_title(line[0]) == key for line in lines)),
            0,
        )
        if page_no < 1:
            continue
        marks.setdefault(page_no, []).append((level, text))
    for page in marks:
        marks[page] = marks[page][:40]
    return marks


def render_page(page_no, text, marks, figures=0):
    """One page with its page marker and heading lines in place.

    A bookmark's page is where the chapter starts, but the title usually also
    appears as the first body line. Replacing that line with the heading keeps
    one copy instead of stacking a duplicate above it; when no body line
    matches, the heading is prepended so the chapter boundary still exists.

    ``figures`` is the "there is a picture on this page" signal. Without it the
    agent reads the text layer, sees no clue that a diagram exists, and never
    calls the page-render tool — the picture becomes invisible rather than
    merely un-indexed.
    """
    lines = text.split("\n") if text.strip() != "" else []
    prepend = []
    for level, title in marks:
        want = norm_title(title)
        hit = -1
        if want != "" and lines:
            seen = 0
            for index, line in enumerate(lines):
                if line.strip() == "":
                    continue
                seen += 1
                if seen > 14:
                    break
                if norm_title(line) == want:
                    hit = index
                    break
        heading = "#" * max(1, min(6, level)) + " " + title
        if hit >= 0:
            lines[hit] = heading
        else:
            prepend.append(heading)
    out = ["<!-- page:%d -->" % page_no]
    if figures > 0:
        out.append("<!-- figures:%d -->" % figures)
    out.extend(prepend)
    if lines:
        out.append("\n".join(lines))
    return "\n".join(out).strip("\n")


# A raster image on the page, or this many Bezier curves, means a diagram.
#
# Straight lines are how a table is drawn, so counting path items does not tell
# the two apart; curves and fills do. `fill` is deliberately not counted: a
# table with shaded header cells has hundreds of filled paths and zero curves.
FIGURE_CURVES = 6


def page_figures(page):
    """How many figure-ish things sit on this page (0 = text only)."""
    try:
        raster = len(page.get_images(full=False))
    except Exception:
        raster = 0
    if raster > 0:
        return raster
    curves = 0
    try:
        for path in page.get_drawings():
            for item in path["items"]:
                if item[0] == "c":
                    curves += 1
                    if curves >= FIGURE_CURVES:
                        return 1
    except Exception:
        return 0
    return 0


# Restoring a table is only worth it when the text layer actually mangled one.
TABLE_ROW_LIMIT = 60
TABLE_CELL_LIMIT = 16


def page_tables(page):
    """Markdown tables detected on one page, or [] when there are none.

    ``find_tables()`` is the expensive call here, so it only runs on pages that
    look tabular: a drawn grid (a table border is straight lines) or several
    body lines with aligned columns. A prose page never pays for it, which keeps
    a 600-page manual's extraction time in the same range as before.
    """
    if not hasattr(page, "find_tables"):
        return []
    grid = 0
    try:
        for path in page.get_drawings():
            for item in path["items"]:
                if item[0] == "l":
                    grid += 1
                    if grid >= 8:
                        break
            if grid >= 8:
                break
    except Exception:
        grid = 0
    if grid < 8:
        try:
            text = page.get_text("text") or ""
        except Exception:
            text = ""
        aligned = sum(1 for line in text.split("\n") if re.search(r"\S {2,}\S", line))
        if aligned < 6:
            return []
    try:
        finder = page.find_tables()
    except Exception:
        return []
    out = []
    for table in getattr(finder, "tables", None) or []:
        try:
            rows = table.extract()
        except Exception:
            continue
        cleaned = []
        for row in rows or []:
            cells = [cell_text(cell) for cell in row]
            if any(cell != "" for cell in cells):
                cleaned.append(cells)
        if len(cleaned) < 2:
            continue
        width = max(len(row) for row in cleaned)
        if width < 2:
            continue
        cleaned = [row + [""] * (width - len(row)) for row in cleaned]
        # A "table" that is mostly empty cells is a layout artifact, not data.
        nonempty = sum(1 for row in cleaned for cell in row if cell != "")
        if nonempty < len(cleaned) * 2:
            continue
        cleaned = [row[:TABLE_CELL_LIMIT] for row in cleaned[:TABLE_ROW_LIMIT]]
        out.append(markdown_table(cleaned))
        if len(out) >= 3:
            break
    return out


def extract_pdf(src, out):
    import fitz

    document = fitz.open(src)
    pages = document.page_count
    texts = []
    for index in range(pages):
        text = document.load_page(index).get_text("text") or ""
        texts.append(text.replace("\r\n", "\n").replace("\r", "\n").strip("\n"))

    marks = toc_marks(document)
    toc_source = "bookmark"
    if not marks:
        marks = font_marks(document)
        toc_source = "font" if marks else "none"

    parts = []
    scanned = []
    thin = []
    figure_pages = []
    table_pages = []
    table_count = 0
    for index, text in enumerate(texts, start=1):
        body = text.strip()
        if body == "":
            scanned.append(index)
            parts.append("<!-- page:%d -->" % index)
            parts.append("<!-- scanned-page:%d -->" % index)
            parts.append("")
            continue
        if len(body) < 40:
            thin.append(index)
        page = document.load_page(index - 1)
        figures = page_figures(page)
        if figures > 0:
            figure_pages.append(index)
        tables = page_tables(page)
        block = render_page(index, text, marks.get(index, []), figures)
        if tables:
            table_pages.append(index)
            table_count += len(tables)
            # Placed after the page's own text, never instead of it: the prose
            # around a parameter table still matters, and the raw text may carry
            # a caption the table extraction does not see.
            block += "\n\n<!-- tables:%d -->" % len(tables)
            for number, table in enumerate(tables, start=1):
                block += "\n\n**表 %d（结构化还原）**\n\n%s" % (number, table)
        parts.append(block)
        parts.append("")
    document.close()
    write_text(out, "\n".join(parts))
    return {
        "pages": pages,
        "tocSource": toc_source,
        "headings": sum(len(items) for items in marks.values()),
        "scannedPages": scanned[:400],
        "scannedCount": len(scanned),
        "thinPages": thin[:400],
        "figurePages": figure_pages[:600],
        "figureCount": len(figure_pages),
        "tablePages": table_pages[:600],
        "tableCount": table_count,
    }


IMAGE_EXT = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/bmp": "bmp",
    "image/tiff": "tif",
    "image/x-emf": "emf",
    "image/x-wmf": "wmf",
}


def image_dir_for(image_dir, fallback):
    target = image_dir if image_dir else fallback
    if target and not os.path.isdir(target):
        os.makedirs(target, exist_ok=True)
    return target


def save_image(blob, directory, stem, seq, ext):
    """Write one embedded picture and return the marker that points at it.

    The file name is derived from the document id, not from the picture's own
    name: Word and PowerPoint both allow names that are illegal or duplicated on
    Windows, and the extracted text only needs a stable handle.
    """
    name = "%s-img%02d.%s" % (stem, seq, ext)
    path = os.path.join(directory, name)
    with open(path, "wb") as handle:
        handle.write(blob)
    return "<!-- image:%s -->" % name


VML_IMAGEDATA = "{urn:schemas-microsoft-com:vml}imagedata"
RELATIONSHIP_ID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"


def _promote_headings(text):
    """Give a style-less document a tree from its numbering alone.

    Plenty of real .docx files (and every .doc that Word converts without
    carrying styles over) contain "第3章 概述" as an ordinary paragraph. With no
    heading style the chapter tree would be empty, so the numbering is promoted
    instead. Only runs when the document has no heading styles at all, which is
    why it can never override a real structure.
    """
    out = []
    found = 0
    for line in text.split("\n"):
        stripped = line.strip()
        if stripped == "" or "|" in stripped:
            out.append(line)
            continue
        level = doc_heading_level(stripped)
        if level:
            out.append("#" * level + " " + stripped)
            found += 1
        else:
            out.append(line)
    return "\n".join(out), found


def extract_docx(src, out, image_dir=""):
    import docx
    from docx.table import Table
    from docx.text.paragraph import Paragraph
    from docx.oxml.ns import qn

    document = docx.Document(src)
    parts = []
    stem = os.path.basename(out).rsplit(".", 1)[0]
    directory = image_dir_for(image_dir, os.path.join(os.path.dirname(os.path.abspath(out)), "images"))
    saved = 0
    headings = 0

    def paragraph_markdown(paragraph):
        text = paragraph.text.strip()
        if not text:
            return ""
        style = ""
        try:
            if paragraph.style is not None and paragraph.style.name:
                style = paragraph.style.name
        except Exception:
            style = ""
        heading = re.match(r"Heading (\d+)", style, re.IGNORECASE)
        if heading:
            level = min(6, max(1, int(heading.group(1))))
            return "#" * level + " " + text
        if style.lower().startswith("title"):
            return "# " + text
        return text

    def paragraph_images(paragraph):
        """Every picture anchored inside this paragraph, in run order.

        Two encodings mean the same thing here. `a:blip` is DrawingML, what Word
        writes today. `v:imagedata` is legacy VML, and it is what Word still
        writes when it converts a .doc: search only for blips and a converted
        document reports "no pictures" while its images sit in word/media.
        """
        found = []
        identifiers = []
        try:
            for blip in paragraph._p.iter(qn("a:blip")):
                rid = blip.get(qn("r:embed"))
                if rid is not None:
                    identifiers.append(rid)
        except Exception:
            pass
        for node in paragraph._p.iter():
            if node.tag == VML_IMAGEDATA:
                rid = node.get(RELATIONSHIP_ID) or node.get("r:id")
                if rid is not None:
                    identifiers.append(rid)
        for rid in identifiers:
            part = document.part.related_parts.get(rid)
            if part is None or not hasattr(part, "blob"):
                continue
            found.append(part)
        return found

    for child in document.element.body.iterchildren():
        tag = child.tag.split("}")[-1]
        if tag == "p":
            paragraph = Paragraph(child, document)
            block = paragraph_markdown(paragraph)
            if block:
                if block.startswith("#"):
                    headings += 1
                parts.append(block)
                parts.append("")
            # A picture with no caption is otherwise invisible to text search,
            # which is exactly the "search cannot find that diagram" hole.
            for part in paragraph_images(paragraph):
                ext = IMAGE_EXT.get(str(getattr(part, "content_type", "")).lower(), "png")
                try:
                    saved += 1
                    parts.append(save_image(part.blob, directory, stem, saved, ext))
                    parts.append("")
                except Exception:
                    saved -= 1
        elif tag == "tbl":
            table = Table(child, document)
            rows = []
            for row in table.rows:
                rows.append([cell_text(cell.text) for cell in row.cells])
            if rows:
                parts.append(markdown_table(rows))
                parts.append("")
    text = "\n".join(parts)
    toc_source = "style"
    if headings == 0:
        text, headings = _promote_headings(text)
        if headings:
            toc_source = "heuristic"
    write_text(out, text)
    # `headings` used to be missing here, so every real .docx reported "no
    # heading hierarchy" no matter how well its styles were set.
    return {"pages": 1, "images": saved, "headings": headings, "tocSource": toc_source}


# ---------------------------------------------------------------------------
# Legacy Word (.doc)
#
# A file saved as ".doc" is one of four different things, and guessing wrong is
# the difference between "3 000 useful lines" and "unsupported file":
#
#   OLE2/CFB   the real Word 97-2003 container
#   ZIP        a .docx someone renamed
#   RTF        "Save as RTF" kept under a .doc name (common from export tools)
#   HTML       "Save as web page" kept under a .doc name (common from web tools)
#
# The base environment has no `olefile` and python-docx reads only OOXML, so
# the container is parsed here directly: header -> FAT -> directory ->
# WordDocument stream -> piece table. The piece table (not fcMin/fcMac) is the
# only correct source of body text: a fast-saved .doc keeps its edits out of
# order, and reading the raw byte range returns stale and deleted paragraphs.
# ---------------------------------------------------------------------------

CFB_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
WORD_IDENT = 0xA5EC


def _u16(buf, off):
    return int.from_bytes(buf[off:off + 2], "little")


def _u32(buf, off):
    return int.from_bytes(buf[off:off + 4], "little")


class Compound:
    """Read-only Compound File Binary reader (MS-CFB), just enough for Word."""

    def __init__(self, blob):
        if blob[:8] != CFB_MAGIC:
            raise ValueError("不是 OLE2 复合文档")
        self.blob = blob
        self.sector = 1 << _u16(blob, 0x1E)
        self.mini_sector = 1 << _u16(blob, 0x20)
        self.dir_start = _u32(blob, 0x30)
        self.cutoff = _u32(blob, 0x38) or 4096
        self.minifat_start = _u32(blob, 0x3C)
        self.minifat_count = _u32(blob, 0x40)
        self.difat_start = _u32(blob, 0x44)
        self._fat = None
        self._entries = None
        self._mini_fat = None
        self._mini_data = None

    def _sector_bytes(self, index):
        start = (index + 1) * self.sector
        return self.blob[start:start + self.sector]

    def _fat_ids(self):
        ids = [_u32(self.blob, 0x4C + index * 4) for index in range(109)]
        cursor = self.difat_start
        guard = 0
        while cursor < 0xFFFFFFFA and guard < 4096:
            guard += 1
            block = self._sector_bytes(cursor)
            if len(block) < 4:
                break
            count = self.sector // 4 - 1
            ids.extend(_u32(block, index * 4) for index in range(count))
            cursor = _u32(block, count * 4)
        return [value for value in ids if value < 0xFFFFFFFA]

    @property
    def fat(self):
        if self._fat is None:
            raw = b"".join(self._sector_bytes(index) for index in self._fat_ids())
            usable = len(raw) - len(raw) % 4
            self._fat = list(struct.unpack("<%dI" % (usable // 4), raw[:usable])) if usable else []
        return self._fat

    def _chain(self, start, table):
        out = []
        cursor = start
        for _ in range(1 << 22):
            if cursor >= 0xFFFFFFFA or cursor >= len(table):
                break
            out.append(cursor)
            cursor = table[cursor]
        return out

    @property
    def entries(self):
        if self._entries is None:
            raw = b"".join(self._sector_bytes(index) for index in self._chain(self.dir_start, self.fat))
            items = []
            for off in range(0, len(raw) - 127, 128):
                item = raw[off:off + 128]
                length = _u16(item, 0x40)
                name = ""
                if 2 <= length <= 64:
                    name = item[:length - 2].decode("utf-16-le", "ignore")
                items.append({
                    "name": name,
                    "type": item[0x42],
                    "start": _u32(item, 0x74),
                    "size": _u32(item, 0x78),
                })
            self._entries = items
        return self._entries

    def _mini_stream(self):
        if self._mini_data is None:
            root = next((entry for entry in self.entries if entry["type"] == 5), None)
            raw = b""
            if root is not None:
                raw = b"".join(self._sector_bytes(index) for index in self._chain(root["start"], self.fat))
                if root["size"]:
                    raw = raw[:root["size"]]
            self._mini_data = raw
        return self._mini_data

    def _mini_fat_table(self):
        if self._mini_fat is None:
            raw = b""
            if self.minifat_count:
                raw = b"".join(
                    self._sector_bytes(index) for index in self._chain(self.minifat_start, self.fat)
                )
            usable = len(raw) - len(raw) % 4
            self._mini_fat = list(struct.unpack("<%dI" % (usable // 4), raw[:usable])) if usable else []
        return self._mini_fat

    def _read_entry(self, entry):
        size = entry["size"]
        # Small streams live in the mini stream, not in regular sectors: a
        # 400-page manual still keeps its 0Table/1Table stream under the cutoff.
        if size < self.cutoff:
            data = self._mini_stream()
            parts = []
            for index in self._chain(entry["start"], self._mini_fat_table()):
                off = index * self.mini_sector
                parts.append(data[off:off + self.mini_sector])
            return b"".join(parts)[:size]
        raw = b"".join(self._sector_bytes(index) for index in self._chain(entry["start"], self.fat))
        return raw[:size] if size else raw

    def stream(self, name):
        wanted = name.lower()
        for entry in self.entries:
            if entry["type"] == 2 and entry["name"].lower() == wanted:
                return self._read_entry(entry)
        return None


# Word 6/95 has no piece table; those files are one contiguous byte run in an
# ANSI code page picked by the document language id.
WORD_CODEPAGE = {0x0804: 936, 0x1004: 936, 0x0404: 950, 0x0C04: 950, 0x0411: 932, 0x0412: 949}


def _word_streams(blob):
    compound = Compound(blob)
    word = compound.stream("WordDocument")
    if word is None or len(word) < 0x200:
        raise ValueError("复合文档里没有 WordDocument 流，可能不是 Word 文件")
    if _u16(word, 0x00) != WORD_IDENT:
        raise ValueError("WordDocument 流头不对，可能不是 Word 97-2003 文档")
    flags = _u16(word, 0x0A)
    if flags & 0x0100:
        raise ValueError("文档设置了打开密码（已加密），请先在 Word 里取消密码再上传")
    table = compound.stream("1Table" if flags & 0x0200 else "0Table")
    return word, table or b""


def _word_pieces(word, table):
    """Parse the CLX into [(cp_start, cp_end, byte_offset, compressed)]."""
    fc_clx = _u32(word, 0x01A2)
    lcb_clx = _u32(word, 0x01A6)
    ccp_text = _u32(word, 0x004C)
    if lcb_clx == 0 or table == b"" or fc_clx + lcb_clx > len(table):
        return None, ccp_text
    clx = table[fc_clx:fc_clx + lcb_clx]
    pos = 0
    plc = None
    while pos < len(clx):
        kind = clx[pos]
        if kind == 1:  # Prc: a property modifier, skip its payload
            size = int.from_bytes(clx[pos + 1:pos + 3], "little", signed=True)
            if size <= 0:
                break
            pos += 3 + size
        elif kind == 2:  # Pcdt: the piece table itself
            size = _u32(clx, pos + 1)
            plc = clx[pos + 5:pos + 5 + size]
            break
        else:
            break
    if plc is None or len(plc) < 16:
        return None, ccp_text
    count = (len(plc) - 4) // 12
    if count <= 0:
        return None, ccp_text
    codes = [_u32(plc, index * 4) for index in range(count + 1)]
    base = (count + 1) * 4
    pieces = []
    for index in range(count):
        raw_fc = _u32(plc, base + index * 8 + 2)
        compressed = bool(raw_fc & 0x40000000)
        offset = raw_fc & 0x3FFFFFFF
        if compressed:
            offset //= 2
        pieces.append((codes[index], codes[index + 1], offset, compressed))
    return pieces, ccp_text


def _word_text(word, table):
    pieces, ccp_text = _word_pieces(word, table)
    if pieces:
        limit = ccp_text if 0 < ccp_text <= pieces[-1][1] else pieces[-1][1]
        parts = []
        for start_cp, end_cp, offset, compressed in pieces:
            if start_cp >= limit:
                break
            take = min(end_cp, limit) - start_cp
            if take <= 0:
                continue
            if compressed:
                parts.append(word[offset:offset + take].decode("cp1252", "replace"))
            else:
                parts.append(word[offset:offset + take * 2].decode("utf-16-le", "replace"))
        return "".join(parts)
    fc_min = _u32(word, 0x0018)
    fc_mac = _u32(word, 0x001C)
    if 0 < fc_min < fc_mac <= len(word):
        return word[fc_min:fc_mac].decode("cp%d" % WORD_CODEPAGE.get(_u16(word, 0x0006), 1252), "replace")
    return ""


def _word_clean(raw):
    """Turn the character stream into lines: resolve fields, drop controls."""
    out = []
    fields = []
    pictures = 0
    for char in raw:
        code = ord(char)
        if code == 0x13:  # field begin
            fields.append(False)
            continue
        if code == 0x14:  # field separator: the instruction ends here
            if fields:
                fields[-1] = True
            continue
        if code == 0x15:  # field end
            if fields:
                fields.pop()
            continue
        # Inside a field instruction (`PAGE`, `HYPERLINK "..."`) nothing but
        # noise is stored; the visible result follows the separator.
        if not all(fields):
            continue
        if code in (0x0D, 0x0B):  # paragraph end, line break
            out.append("\n")
        elif code == 0x07:  # cell end; a row ends with two in a row
            out.append("\n" if out and out[-1] == "\t" else "\t")
        elif code == 0x09:
            out.append("\t")
        elif code == 0x0C:  # manual page break only: not a real page boundary
            out.append("\n")
        elif code in (0x01, 0x08):  # inline picture, floating drawing
            pictures += 1
        elif code in (0x1E, 0x1F):  # non-breaking / optional hyphen
            out.append("-")
        elif code < 0x20:
            continue
        else:
            out.append(char)
    return "".join(out), pictures


def doc_heading_level(line):
    """Heading level for a legacy-.doc line, or 0 when the line is not one.

    A bare "1." is deliberately *not* a heading: numbered list items are far
    more common than single-level numbered chapters, and promoting them would
    bury the real chapter tree under a hundred false level-1 nodes.
    """
    if not line or len(line) > 48:
        return 0
    if NOT_HEADING.match(line) or line[-1] in "。；，、":
        return 0
    if re.match(r"^第\s*[一二三四五六七八九十百千零〇0-9]{1,4}\s*[章篇部卷]", line):
        return 1
    if re.match(r"^附\s*[录件]\s*[A-Za-z一二三四五六七八九十0-9]{0,3}", line):
        return 1
    match = re.match(r"^\d{1,2}((?:\.\d{1,4}){1,4})\s*[、.．:：]?", line)
    if match:
        return min(6, 1 + match.group(1).count("."))
    match = re.match(r"^[A-Z]{1,3}((?:\.\d{1,3}){1,4})\s", line)
    if match:
        return min(6, 1 + match.group(1).count("."))
    if re.match(r"^[（(]\s*[一二三四五六七八九十0-9]{1,3}\s*[)）]", line):
        return 2
    return 0


def _doc_markdown(text):
    parts = []
    headings = 0
    run = []
    table = []

    def flush_run():
        if run:
            parts.append("\n".join(run))
            parts.append("")
            del run[:]

    def flush_table():
        if table:
            width = len(table[0])
            if width >= 2 and all(len(row) == width for row in table):
                parts.append(markdown_table(table))
            else:
                # Ragged rows (a cell holding a line break) still read better
                # as one line per row than as a soup of loose fragments.
                parts.append("\n".join(" | ".join(cell.replace("|", "\\|") for cell in row) for row in table))
            parts.append("")
            del table[:]

    for raw_line in text.split("\n"):
        # A tab is the only trace of a table cell, so it has to be seen before
        # whitespace collapsing flattens the row into one plain sentence.
        if "\t" in raw_line:
            cells = [clean_line(cell) for cell in raw_line.split("\t")]
            while cells and cells[-1] == "":
                cells.pop()
            if cells:
                flush_run()
                table.append(cells)
            continue
        line = clean_line(raw_line)
        if line == "":
            flush_run()
            flush_table()
            continue
        flush_table()
        level = doc_heading_level(line)
        if level:
            flush_run()
            parts.append("#" * level + " " + line)
            parts.append("")
            headings += 1
            continue
        run.append(line)
    flush_run()
    flush_table()
    while parts and parts[-1] == "":
        parts.pop()
    return "\n".join(parts) + "\n", headings


CHARSET_CODEPAGE = {
    2: 1252, 77: 10000, 128: 932, 129: 949, 134: 936, 136: 950,
    161: 1253, 162: 1254, 163: 1258, 177: 1255, 178: 1256, 186: 1257,
    204: 1251, 222: 874, 238: 1250,
}


def _rtf_fonts(raw):
    """font id -> \\fcharset, so \\'hh bytes can be decoded per run."""
    start = raw.find("{\\fonttbl")
    if start < 0:
        return {}
    depth = 0
    index = start
    while index < len(raw):
        char = raw[index]
        if char == "{" and raw[index - 1] != "\\":
            depth += 1
        elif char == "}" and raw[index - 1] != "\\":
            depth -= 1
            if depth == 0:
                break
        index += 1
    fonts = {}
    for chunk in re.split(r"(?=\{\\f\d)", raw[start:index]):
        head = re.match(r"\{\\f(\d+)", chunk)
        if not head:
            continue
        charset = re.search(r"\\fcharset(\d+)", chunk)
        fonts[int(head.group(1))] = int(charset.group(1)) if charset else 0
    return fonts


RTF_SKIP = {
    "fonttbl", "colortbl", "stylesheet", "info", "pict", "object", "objdata",
    "themedata", "colorschememapping", "latentstyles", "datastore", "xmlnstbl",
    "listtable", "listoverridetable", "revtbl", "rsidtbl", "generator", "filetbl",
    "pgptbl", "wgrffmtfilter", "fldinst", "annotation",
    "header", "headerl", "headerr", "headerf", "footer", "footerl", "footerr", "footerf",
}

RTF_CHARS = {
    "emdash": "—", "endash": "–", "bullet": "·", "lquote": "‘", "rquote": "’",
    "ldblquote": "“", "rdblquote": "”", "emspace": " ", "enspace": " ",
}


def _rtf_text(blob):
    """Strip RTF down to its visible text.

    Two details decide whether a Chinese document survives this: `\\'hh` bytes
    belong to the *current font's* charset (a heading set in a Japanese font is
    Shift-JIS even when the document declares `\\ansicpg936`), and `\\uN` is
    followed by `\\ucN` throw-away characters rather than always one "?".
    """
    raw = blob.decode("latin-1")
    fonts = _rtf_fonts(raw)
    out = []
    pending = bytearray()
    stack = []
    skip = False
    ucskip = 1
    font = 0
    base = 1252
    current = 1252
    index = 0
    total = len(raw)

    def flush():
        if pending:
            out.append(bytes(pending).decode("cp%d" % current, "replace"))
            del pending[:]

    def emit_byte(value):
        # A font switch changes the code page of the bytes that follow, so the
        # buffer has to be drained before the next byte joins it.
        nonlocal current
        codepage = CHARSET_CODEPAGE.get(fonts.get(font, 0), 0) or base
        if pending and codepage != current:
            flush()
        current = codepage
        pending.append(value)

    def emit_text(value):
        flush()
        out.append(value)

    while index < total:
        char = raw[index]
        if char == "{":
            stack.append((skip, ucskip, font, current))
            index += 1
            if raw.startswith("\\*", index):
                skip = True
                index += 2
            continue
        if char == "}":
            flush()
            if stack:
                skip, ucskip, font, current = stack.pop()
            index += 1
            continue
        if char == "\\":
            index += 1
            if index >= total:
                break
            marker = raw[index]
            if marker in "\\{}":
                if not skip:
                    emit_text(marker)
                index += 1
                continue
            if marker == "'":
                hexpair = raw[index + 1:index + 3]
                if not skip and len(hexpair) == 2:
                    try:
                        emit_byte(int(hexpair, 16))
                    except ValueError:
                        pass
                index += 3
                continue
            # `\u31532` is a Unicode escape, but `\uc1` and `\useltbaln` are
            # ordinary control words that merely start with "u". Only the
            # escape form has a digit (or minus) right after the u.
            if marker == "u" and re.match(r"u-?\d", raw[index:index + 3]):
                cursor = index + 1
                sign = 1
                if raw[cursor] == "-":
                    sign = -1
                    cursor += 1
                digits = ""
                while cursor < total and raw[cursor].isdigit():
                    digits += raw[cursor]
                    cursor += 1
                if not skip:
                    value = sign * int(digits)
                    if value < 0:
                        value += 65536
                    emit_text(chr(value))
                    # A control word ends at the first space; that space is a
                    # delimiter and belongs to nobody. Only then do the
                    # `ucskip` fallback characters begin.
                    if cursor < total and raw[cursor] == " ":
                        cursor += 1
                    remaining = ucskip
                    while remaining > 0 and cursor < total:
                        if raw.startswith("\\'", cursor) and cursor + 3 < total:
                            cursor += 4
                        elif raw[cursor] in "\\{}":
                            break
                        else:
                            cursor += 1
                        remaining -= 1
                index = cursor
                continue
            cursor = index
            word = ""
            while cursor < total and raw[cursor].isalpha():
                word += raw[cursor]
                cursor += 1
            start = cursor
            if cursor < total and (raw[cursor] == "-" or raw[cursor].isdigit()):
                if raw[cursor] == "-":
                    cursor += 1
                while cursor < total and raw[cursor].isdigit():
                    cursor += 1
            param = raw[start:cursor]
            if cursor < total and raw[cursor] == " ":
                cursor += 1
            index = cursor
            if word in RTF_SKIP:
                skip = True
                continue
            if skip:
                continue
            if word == "ansicpg" and param.strip():
                flush()
                try:
                    base = int(param)
                except ValueError:
                    pass
            elif word == "uc" and param.strip():
                try:
                    ucskip = max(0, int(param))
                except ValueError:
                    pass
            elif word == "f" and param.strip():
                flush()
                try:
                    font = int(param)
                except ValueError:
                    pass
            elif word in ("par", "line", "sect", "row", "page"):
                emit_text("\n")
            elif word in ("tab", "cell"):
                emit_text("\t")
            elif word in RTF_CHARS:
                emit_text(RTF_CHARS[word])
            continue
        if not skip:
            emit_byte(ord(char) & 0xFF)
        index += 1
    flush()
    return "".join(out)


def _html_text(blob):
    text = None
    for encoding in ("utf-8", "gb18030", "cp1252"):
        try:
            text = blob.decode(encoding)
            break
        except UnicodeDecodeError:
            continue
    if text is None:
        text = blob.decode("utf-8", "replace")
    text = re.sub(r"<(script|style)[\s\S]*?</\1>", " ", text, flags=re.IGNORECASE)
    text = re.sub(r"<!--[\s\S]*?-->", " ", text)

    def cell(match):
        # A cell's own line breaks are layout, not content: keep the row on one
        # line so the tab survives into a markdown table.
        inner = re.sub(r"<[^>]+>", " ", match.group(1))
        return html.unescape(inner).replace("\n", " ").strip() + "\t"

    text = re.sub(r"<t[dh][^>]*>([\s\S]*?)</t[dh]>", cell, text, flags=re.IGNORECASE)
    text = re.sub(r"</tr>", "\n", text, flags=re.IGNORECASE)
    text = re.sub(r"</(?:p|div|section|article|li|h[1-6]|table|blockquote)>", "\n", text, flags=re.IGNORECASE)
    text = re.sub(r"<br\s*/?>", "\n", text, flags=re.IGNORECASE)
    text = re.sub(r"<[^>]+>", " ", text)
    text = html.unescape(text)
    return text.replace("\r\n", "\n").replace("\r", "\n")


def extract_doc(src, out, image_dir=""):
    """Legacy Word, by sniffing what the bytes actually are."""
    with open(src, "rb") as handle:
        blob = handle.read()
    head = blob[:8192]

    if head[:4] == b"PK\x03\x04":
        # A .docx renamed to .doc: the OOXML path is strictly better.
        try:
            meta = extract_docx(src, out, image_dir)
        except Exception:
            raise ValueError("这个 .doc 的文件头是 zip（看着像改名的 .docx），但打不开：文件可能损坏或没下载完整")
        meta["tocSource"] = "docx-renamed"
        return meta

    notes = []
    if blob[:8] == CFB_MAGIC:
        word, table = _word_streams(blob)
        text, pictures = _word_clean(_word_text(word, table))
        if pictures:
            notes.append(
                "旧版 .doc 里有 %d 处图片，这次只抽文字，图片没有导出；需要看图请另存为 .docx 重新上传。" % pictures
            )
        toc_source = "heuristic"
    elif blob.lstrip()[:5] == b"{\\rtf":
        text, pictures = _rtf_text(blob), 0
        toc_source = "rtf"
    elif b"<html" in head.lower() or b"<!doctype html" in head.lower() or b"<body" in head.lower():
        text, pictures = _html_text(blob), 0
        toc_source = "html"
    else:
        raise ValueError("这个 .doc 既不是 Word 97-2003 二进制，也不是 RTF/HTML，无法解析")

    markdown, headings = _doc_markdown(text)
    if markdown.strip() == "":
        raise ValueError("解析结果是空文本：文档可能是扫描件、已加密，或只有图片")
    write_text(out, markdown)
    return {
        # Word stores no layout, so there are no page boundaries to cite. The
        # rest of the plugin falls back to line addressing on its own.
        "pages": 1,
        "headings": headings,
        "tocSource": toc_source,
        "pictures": pictures,
        "note": "；".join(notes),
    }


def extract_pptx(src, out, image_dir=""):
    from pptx import Presentation

    presentation = Presentation(src)
    parts = []
    count = 0
    stem = os.path.basename(out).rsplit(".", 1)[0]
    directory = image_dir_for(image_dir, os.path.join(os.path.dirname(os.path.abspath(out)), "images"))
    saved = 0

    def slide_images(shapes):
        """Pictures, including the ones nested in groups."""
        found = []
        for shape in shapes:
            kind = getattr(shape, "shape_type", None)
            # 13 == MSO_SHAPE_TYPE.PICTURE, 6 == GROUP
            if kind == 13:
                image = getattr(shape, "image", None)
                if image is not None:
                    found.append(image)
            elif kind == 6:
                found.extend(slide_images(getattr(shape, "shapes", [])))
        return found

    for index, slide in enumerate(presentation.slides, start=1):
        count = index
        parts.append("<!-- slide:%d -->" % index)
        parts.append("## 第 %d 页" % index)
        for shape in slide.shapes:
            if getattr(shape, "has_text_frame", False):
                text = (shape.text_frame.text or "").strip()
                if text:
                    parts.append(text)
            if getattr(shape, "has_table", False):
                rows = []
                for row in shape.table.rows:
                    rows.append([cell_text(cell.text) for cell in row.cells])
                if rows:
                    parts.append(markdown_table(rows))
        for image in slide_images(slide.shapes):
            ext = str(getattr(image, "ext", "png") or "png").lower()
            try:
                saved += 1
                parts.append(save_image(image.blob, directory, stem, saved, ext))
            except Exception:
                saved -= 1
        parts.append("")
    write_text(out, "\n".join(parts))
    return {"pages": count, "images": saved}


def sheet_rows(worksheet, max_rows=400, max_cols=30):
    """Return (rows, shown, total, wide).

    The total is counted by streaming the sheet, not read from
    ``worksheet.max_row``: in read-only mode that dimension is frequently
    missing, and a missing total is exactly what makes a silent truncation look
    like the whole table. Counting costs one linear pass in a child process.
    """
    rows = []
    wide = False
    total = 0
    for row in worksheet.iter_rows(values_only=True):
        cells = [cell_text(value) for value in row[:max_cols]]
        while cells and cells[-1] == "":
            cells.pop()
        if not cells:
            continue
        total += 1
        if len(row) > max_cols:
            wide = True
        if len(rows) < max_rows:
            rows.append(cells)
    try:
        declared = int(worksheet.max_row or 0)
    except Exception:
        declared = 0
    return rows, len(rows), max(total, declared), wide


def truncation_note(shown, declared, wide, max_cols):
    parts = []
    if declared > shown:
        parts.append("total_rows=%d shown=%d" % (declared, shown))
    if wide:
        parts.append("max_cols=%d" % max_cols)
    if not parts:
        return ""
    return "<!-- truncated: %s -->\n\n> 表格已截断（%s）。完整数据请用 kb_inspect_raw 读取原始工作表。\n" % (
        ", ".join(parts),
        ", ".join(parts),
    )


def extract_xlsx(src, out):
    import openpyxl

    workbook = openpyxl.load_workbook(src, data_only=True, read_only=True)
    parts = []
    names = []
    for worksheet in workbook.worksheets:
        names.append(worksheet.title)
        parts.append("<!-- sheet:%s -->" % worksheet.title)
        parts.append("## " + worksheet.title)
        rows, shown, declared, wide = sheet_rows(worksheet)
        if rows:
            parts.append(markdown_table(rows))
            note = truncation_note(shown, declared, wide, 30)
            if note:
                parts.append("")
                parts.append(note)
        else:
            parts.append("（空表）")
        parts.append("")
    workbook.close()
    write_text(out, "\n".join(parts))
    return {"pages": len(names), "sheets": names}


def extract_xlsx_sheet(src, out, sheet_name):
    import openpyxl

    workbook = openpyxl.load_workbook(src, data_only=True, read_only=True)
    worksheet = workbook[sheet_name] if sheet_name in workbook.sheetnames else workbook.worksheets[0]
    rows, shown, declared, wide = sheet_rows(worksheet, max_rows=2000, max_cols=60)
    workbook.close()
    body = markdown_table(rows) if rows else "（空表）"
    note = truncation_note(shown, declared, wide, 60)
    text = body if note == "" else body + "\n\n" + note
    write_text(out, text)
    return {"sheet": worksheet.title, "rows": shown}


def render_pdf_page(src, out, page_number):
    import fitz

    document = fitz.open(src)
    index = max(0, min(document.page_count - 1, int(page_number) - 1))
    page = document.load_page(index)
    pixmap = page.get_pixmap(matrix=fitz.Matrix(2.2, 2.2), alpha=False)
    parent = os.path.dirname(os.path.abspath(out))
    if parent and not os.path.isdir(parent):
        os.makedirs(parent, exist_ok=True)
    pixmap.save(out)
    pages = document.page_count
    document.close()
    return {"page": index + 1, "pages": pages}


def main():
    # The host reads this pipe as UTF-8. Without this, every Chinese error
    # message arrives as mojibake and the panel shows gibberish instead of a
    # reason the user can act on.
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8")
    if len(sys.argv) < 4:
        fail("usage: extract.py <kind> <source> <out> [extra]")
    kind = sys.argv[1]
    src = sys.argv[2]
    out = sys.argv[3]
    extra = sys.argv[4] if len(sys.argv) > 4 else ""
    if not os.path.isfile(src):
        fail("source not found: %s" % src)
    if kind == "pdf":
        meta = extract_pdf(src, out)
    elif kind == "docx":
        meta = extract_docx(src, out, extra)
    elif kind == "doc":
        meta = extract_doc(src, out, extra)
    elif kind == "pptx":
        meta = extract_pptx(src, out, extra)
    elif kind == "xlsx":
        meta = extract_xlsx(src, out)
    elif kind == "xlsx-sheet":
        meta = extract_xlsx_sheet(src, out, extra)
    elif kind == "pdf-page":
        meta = render_pdf_page(src, out, extra or "1")
    else:
        fail("unknown kind: %s" % kind)
    sys.stdout.write(json.dumps(meta or {}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except ValueError as error:
        # A rejected file is a message for the user, not a crash report: the
        # panel shows this line verbatim, so no traceback belongs here.
        sys.stderr.write(str(error))
        sys.exit(3)
    except Exception:
        import traceback

        traceback.print_exc()
        sys.exit(3)
