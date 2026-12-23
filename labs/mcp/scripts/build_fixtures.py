"""Build self-authored, non-private MarkItDown sandbox fixtures.

Run with a Python environment that has openpyxl (the lab's full MarkItDown
environment, e.g. `.venv/Scripts/python.exe scripts/build_fixtures.py`).
All files are synthetic and contain no private data or external resources.
"""
from __future__ import annotations

import io
import pathlib
import zipfile
from xml.sax.saxutils import escape

from openpyxl import Workbook

ROOT = pathlib.Path(__file__).resolve().parents[1]
OUT = ROOT / "fixtures" / "files"
OUT.mkdir(parents=True, exist_ok=True)


def write(name: str, data: bytes) -> None:
    (OUT / name).write_bytes(data)


def build_txt() -> None:
    # Mixed LF / CRLF line endings to observe newline handling.
    data = (
        "# 标题 Title\r\n"
        "第一行 中文测试\n"
        "Second line English\r\n"
        "日本語のテキスト\n"
        "\n"
        "结束行。"
    ).encode("utf-8")
    write("cjk_newlines.txt", data)


def build_md() -> None:
    text = """# 产品周报 Product Weekly

## 摘要 Summary

- 新增客户 **12** 家
- 完成 MCP 评估
- 日本語のサンプル

| 指标 | 本周 | 上周 |
| --- | ---: | ---: |
| 活跃用户 | 120 | 100 |
| Revenue | 12000 | 10000 |

[详情](https://example.invalid/report)
"""
    write("sample.md", text.encode("utf-8"))


def build_html() -> None:
    html = """<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>网页标题 Web Title</title>
<style>.hidden { color: red; }</style>
<script>window.fixtureMarker = "synthetic-script-marker";</script></head>
<body>
<h1>季度报告 Quarterly Report</h1>
<p>这是 <strong>HTML</strong> 段落，包含 English 和 日本語。</p>
<h2>表格 Table</h2>
<table>
<thead><tr><th>地区</th><th>销售额</th></tr></thead>
<tbody><tr><td>华东</td><td>1200</td></tr><tr><td>华南</td><td>980</td></tr></tbody>
</table>
<ul><li>项目一</li><li>Item two</li></ul>
<p><a href="https://example.invalid/x">示例链接</a></p>
</body></html>
"""
    write("sample.html", html.encode("utf-8"))


def build_pdf() -> None:
    # Minimal single-page text PDF (Helvetica/WinAnsi ASCII). No external resources.
    lines = [
        ("/F1 18 Tf", "Quarterly Report 2026", 760),
        ("/F1 11 Tf", "Revenue grew 12 percent year over year.", 732),
        ("/F1 11 Tf", "Region: East 1200; South 980.", 714),
        ("/F1 11 Tf", "Page 1 of 1", 696),
    ]
    content_parts = []
    for font, text, y in lines:
        content_parts.append(f"BT {font} 1 0 0 1 72 {y} Tm ({text}) Tj ET")
    content = ("\n".join(content_parts) + "\n").encode("ascii")

    objs: list[bytes] = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        (b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
         b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>"),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
        b"<< /Length " + str(len(content)).encode("ascii") + b" >>\nstream\n" + content + b"endstream",
    ]
    buf = io.BytesIO()
    buf.write(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0]
    for idx, obj in enumerate(objs, start=1):
        offsets.append(buf.tell())
        buf.write(f"{idx} 0 obj\n".encode("ascii"))
        buf.write(obj)
        buf.write(b"\nendobj\n")
    xref_pos = buf.tell()
    buf.write(f"xref\n0 {len(objs) + 1}\n".encode("ascii"))
    buf.write(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        buf.write(f"{off:010d} 00000 n \n".encode("ascii"))
    buf.write(
        (f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\n"
         f"startxref\n{xref_pos}\n%%EOF\n").encode("ascii")
    )
    write("sample.pdf", buf.getvalue())


def build_docx() -> None:
    content_types = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>"""
    rels = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"""
    doc_rels = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>"""
    styles = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style>
</w:styles>"""

    def p(text: str, style: str | None = None) -> str:
        ppr = f'<w:pPr><w:pStyle w:val="{style}"/></w:pPr>' if style else ""
        return f"<w:p>{ppr}<w:r><w:t xml:space=\"preserve\">{escape(text)}</w:t></w:r></w:p>"

    def cell(text: str, bold: bool = False) -> str:
        rpr = "<w:rPr><w:b/></w:rPr>" if bold else ""
        return f'<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr><w:p><w:r>{rpr}<w:t>{escape(text)}</w:t></w:r></w:p></w:tc>'

    table = (
        "<w:tbl><w:tblPr><w:tblStyle w:val=\"TableGrid\"/><w:tblW w:w=\"6000\" w:type=\"dxa\"/></w:tblPr>"
        "<w:tblGrid><w:gridCol w:w=\"3000\"/><w:gridCol w:w=\"3000\"/></w:tblGrid>"
        "<w:tr>" + cell("地区 Region", True) + cell("销售额 Sales", True) + "</w:tr>"
        "<w:tr>" + cell("华东 East") + cell("1200") + "</w:tr>"
        "<w:tr>" + cell("华南 South") + cell("980") + "</w:tr>"
        "</w:tbl>"
    )
    body = "".join([
        p("项目报告 Project Report", "Heading1"),
        p("这是中文段落，包含 English text 和 日本語の文章。"),
        p("第二段用于验证段落与换行。"),
        p("数据表格 Data Table", "Heading2"),
        table,
        p("表格后的结束语。"),
    ])
    document = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f"<w:body>{body}<w:sectPr><w:pgSz w:w=\"11906\" w:h=\"16838\"/></w:sectPr></w:body></w:document>"
    )
    with zipfile.ZipFile(OUT / "sample.docx", "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types)
        zf.writestr("_rels/.rels", rels)
        zf.writestr("word/document.xml", document)
        zf.writestr("word/_rels/document.xml.rels", doc_rels)
        zf.writestr("word/styles.xml", styles)


def build_xlsx() -> None:
    wb = Workbook()
    ws = wb.active
    ws.title = "销售 Sales"
    ws["A1"] = "销售报告 Sales Report"
    ws["A3"], ws["B3"], ws["C3"] = "地区", "销售额", "备注"
    ws["A4"], ws["B4"], ws["C4"] = "华东", 1200, "增长 Growth"
    ws["A5"], ws["B5"], ws["C5"] = "华南", 980, "稳定"
    ws["A6"], ws["B6"], ws["C6"] = "日本", 760, "日本語メモ"
    ws2 = wb.create_sheet("Notes")
    ws2["A1"] = "Second sheet 第二页"
    ws2["A2"] = "plain note"
    wb.save(OUT / "sample.xlsx")


def build_pptx() -> None:
    # Minimal hand-written PresentationML: no template/master/layout/theme/docProps parts.
    ns_a = "http://schemas.openxmlformats.org/drawingml/2006/main"
    ns_p = "http://schemas.openxmlformats.org/presentationml/2006/main"
    ns_r = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    content_types = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
<Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>"""
    rels = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>"""
    presentation = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="{ns_a}" xmlns:r="{ns_r}" xmlns:p="{ns_p}">
<p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst>
<p:sldSz cx="9144000" cy="6858000"/>
<p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>"""
    presentation_rels = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>"""

    def text_shape(shape_id: int, name: str, ph_type: str, paragraphs: list[str]) -> str:
        body = "".join(
            f'<a:p><a:r><a:t>{escape(text)}</a:t></a:r></a:p>'
            for text in paragraphs
        )
        return (
            f'<p:sp><p:nvSpPr><p:cNvPr id="{shape_id}" name="{escape(name)}"/>'
            '<p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>'
            f'<p:nvPr><p:ph type="{ph_type}"/></p:nvPr></p:nvSpPr>'
            '<p:spPr><a:xfrm><a:off x="914400" y="457200"/>'
            '<a:ext cx="7315200" cy="1143000"/></a:xfrm></p:spPr>'
            f'<p:txBody><a:bodyPr/><a:lstStyle/>{body}</p:txBody></p:sp>'
        )

    def table_cell(text: str) -> str:
        return (
            '<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>'
            f'<a:p><a:r><a:t>{escape(text)}</a:t></a:r></a:p>'
            '</a:txBody><a:tcPr/></a:tc>'
        )

    rows = (
        ("地区 Region", "销售额 Sales"),
        ("华东 East", "1200"),
    )
    table_rows = "".join(
        '<a:tr h="685800">' + "".join(table_cell(value) for value in row) + "</a:tr>"
        for row in rows
    )
    table_frame = (
        '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="3" name="Table 2"/>'
        '<p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr>'
        '<p:nvPr/></p:nvGraphicFramePr>'
        '<p:xfrm><a:off x="914400" y="1828800"/>'
        '<a:ext cx="5486400" cy="1371600"/></p:xfrm>'
        '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">'
        '<a:tbl><a:tblPr firstRow="1" bandRow="1"/>'
        '<a:tblGrid><a:gridCol w="2743200"/><a:gridCol w="2743200"/></a:tblGrid>'
        f'{table_rows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>'
    )

    def slide_xml(shapes: str) -> str:
        return (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<p:sld xmlns:a="{ns_a}" xmlns:r="{ns_r}" xmlns:p="{ns_p}">'
            '<p:cSld><p:spTree>'
            '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
            '<p:grpSpPr/>'
            f'{shapes}'
            '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>'
        )

    slide1 = slide_xml(
        text_shape(2, "Title 1", "title", ["演示标题 Presentation"])
        + text_shape(
            3,
            "Content Placeholder 2",
            "body",
            ["第一点：MCP 与 MarkItDown", "Second bullet: local files only", "日本語の箇条書き"],
        )
    )
    slide2 = slide_xml(
        text_shape(2, "Title 1", "title", ["数据表 Data Table"]) + table_frame
    )
    parts = {
        "[Content_Types].xml": content_types,
        "_rels/.rels": rels,
        "ppt/presentation.xml": presentation,
        "ppt/_rels/presentation.xml.rels": presentation_rels,
        "ppt/slides/slide1.xml": slide1,
        "ppt/slides/slide2.xml": slide2,
    }
    with zipfile.ZipFile(OUT / "sample.pptx", "w", zipfile.ZIP_DEFLATED) as zf:
        for name, content in parts.items():
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3
            info.external_attr = 0o600 << 16
            zf.writestr(info, content)


def build_csv_and_edges() -> None:
    write(
        "sample.csv",
        "地区,Region,Score\n华东,East,95\n华南,South,88\n日本語,Japan,76\n".encode("utf-8"),
    )
    write("empty.txt", b"")
    write("corrupt.pdf", b"%PDF-1.4\nthis is truncated garbage\n")
    write("corrupt.docx", b"PK\x03\x04not a valid docx")
    write("unsupported.bin", bytes(range(256)) * 4)


if __name__ == "__main__":
    build_txt()
    build_md()
    build_html()
    build_pdf()
    build_docx()
    build_xlsx()
    build_pptx()
    build_csv_and_edges()
    for f in sorted(OUT.iterdir()):
        print(f"{f.name}\t{f.stat().st_size}")
