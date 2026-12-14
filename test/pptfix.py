"""Build the .pptx / .pdf pair that pins down the extractor's edge cases.

Test fixture only — the plugin never generates slides. It reproduces the four
things a real deck hides: a table inside a group box, a page with almost no text
but one big picture, speaker notes, and the same 32x32 logo on every page (the
master-logo behaviour the decorative filter has to remove). The PDF side adds a
repeated header bar (same xref on most pages), a vector-only page, mixed page
orientations and thin/thick text, which is what the figure/vector/landscape
signals are judged on.
"""
import io
import os
import sys

import fitz
from PIL import Image
from pptx import Presentation
from pptx.util import Inches, Pt

SENTENCE = "本页说明接口拓扑与权限配置的对应关系，变更前须核对资源编号及部署位置。"

# page -> target character count of its body text
PDF_BODIES = {1: 150, 2: 260, 3: 60, 4: 100, 5: 50, 6: 150}


def png_bytes(width, height, colour):
    buffer = io.BytesIO()
    Image.new("RGB", (width, height), colour).save(buffer, format="PNG")
    return buffer.getvalue()


def picture(shapes, blob, left, top, width):
    return shapes.add_picture(io.BytesIO(blob), left, top, width=width)


def build_pptx(target):
    presentation = Presentation()
    logo = png_bytes(32, 32, (12, 160, 60))
    architecture = png_bytes(400, 300, (40, 90, 170))
    topology = png_bytes(500, 340, (190, 70, 40))

    # --- slide 1: a real title, a group box with text + table, one big picture
    slide = presentation.slides.add_slide(presentation.slide_layouts[5])
    slide.shapes.title.text = "第一章 总体结构"

    textbox = slide.shapes.add_textbox(Inches(0.6), Inches(1.3), Inches(4.6), Inches(1.1))
    textbox.text_frame.text = "组合框内的正文：本页给出接口拓扑与权限配置的对应关系。"
    frame = slide.shapes.add_table(3, 3, Inches(0.6), Inches(2.5), Inches(4.6), Inches(1.4))
    table = frame.table
    for row, values in enumerate((("序号", "组件", "编号"), ("1", "网关", "801"), ("2", "缓存", "802"))):
        for column, value in enumerate(values):
            table.cell(row, column).text = value
    # GroupShapes has no add_table(), so the members are created flat and moved
    # into the group afterwards — which is exactly how PowerPoint saves them.
    slide.shapes.add_group_shape([textbox, frame])

    diagram = picture(slide.shapes, architecture, Inches(5.4), Inches(1.2), Inches(4.0))
    diagram._element.nvPicPr.cNvPr.set("descr", "图 1 接口拓扑示意")

    # --- slide 2: fewer than 100 characters plus one large picture
    slide = presentation.slides.add_slide(presentation.slide_layouts[6])
    box = slide.shapes.add_textbox(Inches(0.5), Inches(0.4), Inches(9.0), Inches(0.8))
    box.text_frame.text = "少字富图页：本页部署拓扑只用一张图说明。"
    topology_picture = picture(slide.shapes, topology, Inches(1.0), Inches(1.4), Inches(7.0))
    topology_picture._element.nvPicPr.cNvPr.set("descr", "图 2 部署拓扑示意")

    # --- slide 3: body text and speaker notes
    slide = presentation.slides.add_slide(presentation.slide_layouts[6])
    box = slide.shapes.add_textbox(Inches(0.5), Inches(0.4), Inches(9.0), Inches(0.8))
    box.text_frame.text = "第三页正文：部署方式按清单标注执行。"
    slide.notes_slide.notes_text_frame.text = "备注：本页为部署方式说明"

    # --- every page carries the same 32x32 logo, byte for byte
    for index in range(len(presentation.slides)):
        page = presentation.slides[index]
        picture(page.shapes, logo, Inches(0.15), Inches(0.15), Pt(24))

    presentation.save(target)


def build_pdf(target):
    document = fitz.open()
    logo = png_bytes(32, 32, (12, 160, 60))
    header = png_bytes(400, 300, (205, 195, 170))
    diagram = png_bytes(600, 400, (30, 60, 140))

    for page_no in range(1, 7):
        # 1-4 are slide-shaped (landscape), 5-6 are A4 portrait: 4 of 6 is over
        # the 0.6 majority the extractor reports as "landscape document".
        width, height = (842, 595) if page_no <= 4 else (595, 842)
        document.new_page(width=width, height=height)

    header_xref = 0
    for page_no in range(1, 7):
        page = document[page_no - 1]
        rect = page.rect
        text = (SENTENCE * 20)[: PDF_BODIES[page_no]]
        page.insert_textbox(
            fitz.Rect(40, 90, rect.width - 40, rect.height - 120),
            text,
            fontname="china-s",
            fontsize=11,
        )
        # A header bar shared by pages 1-4: same xref, so the repetition rule
        # (not the size rule) has to be what removes it.
        if page_no <= 4:
            box = fitz.Rect(rect.width / 2 - 130, 20, rect.width / 2 + 130, 60)
            if header_xref:
                page.insert_image(box, xref=header_xref)
            else:
                page.insert_image(box, stream=header)
                header_xref = page.get_images(full=True)[0][0]
        # The same tiny logo on every page, a fresh xref each time: this one is
        # caught by the icon-size rule instead.
        page.insert_image(fitz.Rect(20, 20, 52, 52), stream=logo)
        if page_no == 3:
            page.insert_image(fitz.Rect(80, 180, 680, 480), stream=diagram)
        if page_no == 5:
            # A vector-only page: 90 drawn lines and no raster figure.
            for step in range(90):
                y = 120 + step * 4
                page.draw_line(fitz.Point(80, y), fitz.Point(rect.width - 80, y))

    document.save(target)
    document.close()


def main():
    if len(sys.argv) < 2:
        sys.stderr.write("usage: pptfix.py <out.pptx> [<out.pdf>]\n")
        return 2
    build_pptx(sys.argv[1])
    print("pptx: %s (%d bytes)" % (sys.argv[1], os.path.getsize(sys.argv[1])))
    if len(sys.argv) > 2:
        build_pdf(sys.argv[2])
        print("pdf: %s (%d bytes)" % (sys.argv[2], os.path.getsize(sys.argv[2])))
        print("pdf bodies: %s" % ", ".join("p%d=%d" % (p, n) for p, n in PDF_BODIES.items()))
    return 0


if __name__ == "__main__":
    sys.exit(main())
