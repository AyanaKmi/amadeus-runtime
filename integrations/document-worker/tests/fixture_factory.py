"""Self-authored synthetic fixtures for document-worker tests.

Everything is generated locally with the Python standard library plus the
installed openpyxl / python-pptx packages. No private or external content.
"""
from __future__ import annotations

import re
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

from openpyxl import Workbook
from pptx import Presentation
from pptx.util import Inches


class _PdfBuilder:
    def __init__(self) -> None:
        self.objects: list[bytes] = []

    def reserve(self) -> int:
        self.objects.append(b"")
        return len(self.objects)

    def add(self, body: bytes) -> int:
        self.objects.append(body)
        return len(self.objects)

    def set(self, index: int, body: bytes) -> None:
        self.objects[index - 1] = body

    def build(self, *, root: int = 1, trailer_extra: bytes = b"") -> bytes:
        out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
        offsets = [0]
        for idx, body in enumerate(self.objects, start=1):
            offsets.append(len(out))
            out.extend(f"{idx} 0 obj\n".encode("ascii"))
            out.extend(body)
            out.extend(b"\nendobj\n")
        xref_pos = len(out)
        out.extend(f"xref\n0 {len(self.objects) + 1}\n".encode("ascii"))
        out.extend(b"0000000000 65535 f \n")
        for off in offsets[1:]:
            out.extend(f"{off:010d} 00000 n \n".encode("ascii"))
        trailer = (
            f"trailer\n<< /Size {len(self.objects) + 1} /Root {root} 0 R ".encode("ascii")
            + trailer_extra
            + b" >>\n"
            + f"startxref\n{xref_pos}\n%%EOF\n".encode("ascii")
        )
        out.extend(trailer)
        return bytes(out)


def _stream_obj(data: bytes, extra_dict: bytes = b"") -> bytes:
    header = b"<< /Length " + str(len(data)).encode("ascii")
    if extra_dict:
        header += b" " + extra_dict
    header += b" >>\nstream\n"
    return header + data + b"\nendstream"


def _to_unicode_cmap(cid_map: dict[int, int]) -> bytes:
    # cid_map: codepoint -> cid (1-based)
    entries = []
    for codepoint, cid in sorted(cid_map.items(), key=lambda item: item[1]):
        encoded = chr(codepoint).encode("utf-16-be").hex().upper()
        entries.append(f"<{cid:04X}> <{encoded}>")
    lines = [
        "/CIDInit /ProcSet findresource begin",
        "12 dict begin",
        "begincmap",
        "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
        "/CMapName /Adobe-Identity-UCS def",
        "/CMapType 2 def",
        "1 begincodespacerange",
        "<0000> <FFFF>",
        "endcodespacerange",
    ]
    for start in range(0, len(entries), 100):
        chunk = entries[start : start + 100]
        lines.append(f"{len(chunk)} beginbfchar")
        lines.extend(chunk)
        lines.append("endbfchar")
    lines.extend(
        [
            "endcmap",
            "CMapName currentdict /CMap defineresource pop",
            "end",
            "end",
        ]
    )
    return ("\n".join(lines) + "\n").encode("ascii")


def make_text_pdf(path: Path, pages_lines: list[list[str]]) -> None:
    all_chars: list[str] = []
    for lines in pages_lines:
        for line in lines:
            for ch in line:
                if ch not in all_chars:
                    all_chars.append(ch)
    cid_map = {ord(ch): idx + 1 for idx, ch in enumerate(all_chars)}

    builder = _PdfBuilder()
    catalog = builder.reserve()
    pages_obj = builder.reserve()
    font_obj = builder.reserve()

    page_objects: list[int] = []
    for lines in pages_lines:
        ops: list[str] = []
        y = 742
        for line in lines:
            if line:
                hex_cids = "".join(f"{cid_map[ord(ch)]:04X}" for ch in line)
                ops.append(f"BT /F1 11 Tf 1 0 0 1 72 {y} Tm <{hex_cids}> Tj ET")
            y -= 18
        content = ("\n".join(ops) + ("\n" if ops else "")).encode("ascii")
        content_obj = builder.add(_stream_obj(content))
        page_obj = builder.add(
            (
                f"<< /Type /Page /Parent {pages_obj} 0 R /MediaBox [0 0 612 792] "
                f"/Resources << /Font << /F1 {font_obj} 0 R >> >> /Contents {content_obj} 0 R >>"
            ).encode("ascii")
        )
        page_objects.append(page_obj)

    cmap_obj = builder.add(_stream_obj(_to_unicode_cmap(cid_map)))
    descriptor_obj = builder.add(
        b"<< /Type /FontDescriptor /FontName /AmadeusTestCJK /Flags 4 "
        b"/FontBBox [0 -200 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 "
        b"/CapHeight 700 /StemV 80 >>"
    )
    cid_font_obj = builder.add(
        (
            f"<< /Type /Font /Subtype /CIDFontType2 /BaseFont /AmadeusTestCJK "
            f"/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> "
            f"/FontDescriptor {descriptor_obj} 0 R /DW 1000 >>"
        ).encode("ascii")
    )
    builder.set(
        font_obj,
        (
            f"<< /Type /Font /Subtype /Type0 /BaseFont /AmadeusTestCJK /Encoding /Identity-H "
            f"/DescendantFonts [{cid_font_obj} 0 R] /ToUnicode {cmap_obj} 0 R >>"
        ).encode("ascii"),
    )
    kids = " ".join(f"{obj} 0 R" for obj in page_objects)
    builder.set(
        pages_obj,
        f"<< /Type /Pages /Kids [{kids}] /Count {len(page_objects)} >>".encode("ascii"),
    )
    builder.set(catalog, b"<< /Type /Catalog /Pages 2 0 R >>")
    path.write_bytes(builder.build(root=catalog))


def make_blank_pdf(path: Path) -> None:
    builder = _PdfBuilder()
    catalog = builder.reserve()
    pages_obj = builder.reserve()
    content_obj = builder.add(_stream_obj(b""))
    page_obj = builder.add(
        (
            f"<< /Type /Page /Parent {pages_obj} 0 R /MediaBox [0 0 612 792] "
            f"/Resources << >> /Contents {content_obj} 0 R >>"
        ).encode("ascii")
    )
    builder.set(pages_obj, f"<< /Type /Pages /Kids [{page_obj} 0 R] /Count 1 >>".encode("ascii"))
    builder.set(catalog, b"<< /Type /Catalog /Pages 2 0 R >>")
    path.write_bytes(builder.build(root=catalog))


def make_scanned_pdf(path: Path) -> None:
    builder = _PdfBuilder()
    catalog = builder.reserve()
    pages_obj = builder.reserve()
    image_obj = builder.add(
        _stream_obj(
            b"\x80",
            b"/Type /XObject /Subtype /Image /Width 1 /Height 1 "
            b"/ColorSpace /DeviceGray /BitsPerComponent 8",
        )
    )
    content = b"q 120 0 0 120 72 620 cm /Im1 Do Q\n"
    content_obj = builder.add(_stream_obj(content))
    page_obj = builder.add(
        (
            f"<< /Type /Page /Parent {pages_obj} 0 R /MediaBox [0 0 612 792] "
            f"/Resources << /XObject << /Im1 {image_obj} 0 R >> >> /Contents {content_obj} 0 R >>"
        ).encode("ascii")
    )
    builder.set(pages_obj, f"<< /Type /Pages /Kids [{page_obj} 0 R] /Count 1 >>".encode("ascii"))
    builder.set(catalog, b"<< /Type /Catalog /Pages 2 0 R >>")
    path.write_bytes(builder.build(root=catalog))


def make_encrypted_pdf(path: Path) -> None:
    builder = _PdfBuilder()
    catalog = builder.reserve()
    pages_obj = builder.reserve()
    content_obj = builder.add(_stream_obj(b""))
    page_obj = builder.add(
        (
            f"<< /Type /Page /Parent {pages_obj} 0 R /MediaBox [0 0 612 792] "
            f"/Resources << >> /Contents {content_obj} 0 R >>"
        ).encode("ascii")
    )
    builder.set(pages_obj, f"<< /Type /Pages /Kids [{page_obj} 0 R] /Count 1 >>".encode("ascii"))
    builder.set(catalog, b"<< /Type /Catalog /Pages 2 0 R >>")
    path.write_bytes(
        builder.build(
            root=catalog,
            trailer_extra=b"/Encrypt << /Filter /Standard /V 1 /R 2 /O (test) /U (test) /P -4 >>",
        )
    )


def _docx_paragraph(text: str, style: str | None = None) -> str:
    ppr = f'<w:pPr><w:pStyle w:val="{style}"/></w:pPr>' if style else ""
    value = escape(text, {'"': "&quot;"})
    return f'<w:p>{ppr}<w:r><w:t xml:space="preserve">{value}</w:t></w:r></w:p>'


def _docx_table(rows: list[list[str]]) -> str:
    grid_cols = len(rows[0])
    grid = "".join('<w:gridCol w:w="3000"/>' for _ in range(grid_cols))
    out = [
        '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/>'
        f'<w:tblW w:w="{3000 * grid_cols}" w:type="dxa"/></w:tblPr>'
        f"<w:tblGrid>{grid}</w:tblGrid>"
    ]
    for row in rows:
        cells = []
        for value in row:
            escaped = escape(value, {'"': "&quot;"})
            cells.append(
                '<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr>'
                f'<w:p><w:r><w:t xml:space="preserve">{escaped}</w:t></w:r></w:p></w:tc>'
            )
        out.append("<w:tr>" + "".join(cells) + "</w:tr>")
    out.append("</w:tbl>")
    return "".join(out)


def _write_ooxml_zip(path: Path, files: dict[str, str]) -> None:
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, content in files.items():
            zf.writestr(name, content)


def _docx_package(document_xml: str) -> dict[str, str]:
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
    return {
        "[Content_Types].xml": content_types,
        "_rels/.rels": rels,
        "word/document.xml": document_xml,
        "word/_rels/document.xml.rels": doc_rels,
        "word/styles.xml": styles,
    }


def make_docx(path: Path) -> None:
    rows1 = [
        ["地区 Region", "销售额 Sales", "备注 Note"],
        ["华东 East", "1200", "增长 Growth | 稳定"],
        ["华南 South", "980", "特殊 <&> \"'"],
        ["日本 Japan", "760", "日本語メモ"],
    ]
    rows2 = [
        ["项目 Item", "数值 Value"],
        ["Alpha", "10"],
        ["Beta", "20"],
    ]
    body_xml = "".join(
        [
            _docx_paragraph("项目报告 Project Report", "Heading1"),
            _docx_paragraph("这是中文段落，包含 English text 和 日本語の文章。"),
            _docx_paragraph("特殊字符：<tag> & \"quote\" 'apostrophe' | pipe \\ slash"),
            _docx_paragraph("数据表格 Data Table", "Heading2"),
            _docx_table(rows1),
            _docx_paragraph("第二张表 Second Table", "Heading2"),
            _docx_table(rows2),
            _docx_paragraph("表格后的结束语。End of document."),
        ]
    )
    document = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f"<w:body>{body_xml}<w:sectPr><w:pgSz w:w=\"11906\" w:h=\"16838\"/></w:sectPr></w:body></w:document>"
    )
    _write_ooxml_zip(path, _docx_package(document))


def make_blank_docx(path: Path) -> None:
    document = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        "<w:body><w:p><w:r><w:t xml:space=\"preserve\">   </w:t></w:r></w:p>"
        "<w:sectPr><w:pgSz w:w=\"11906\" w:h=\"16838\"/></w:sectPr></w:body></w:document>"
    )
    _write_ooxml_zip(path, _docx_package(document))


def make_large_docx(path: Path) -> None:
    paragraphs = [
        _docx_paragraph(
            f"段落 {i:03d}: 长文本截断测试 long document truncation sample ABC-{i:03d} 日本語サンプル。",
            "Heading2" if i % 50 == 0 else None,
        )
        for i in range(300)
    ]
    document = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f"<w:body>{''.join(paragraphs)}<w:sectPr><w:pgSz w:w=\"11906\" w:h=\"16838\"/></w:sectPr></w:body></w:document>"
    )
    _write_ooxml_zip(path, _docx_package(document))


def make_bad_xml_docx(path: Path) -> None:
    package = _docx_package(
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        "<w:body><w:p><w:r><w:t>broken"
    )
    _write_ooxml_zip(path, package)


def _patch_xlsx_cached_value(path: Path, cell_ref: str, cached: str) -> None:
    with zipfile.ZipFile(path, "r") as source:
        entries = {name: source.read(name) for name in source.namelist()}
    sheet_name = "xl/worksheets/sheet1.xml"
    xml = entries[sheet_name].decode("utf-8")
    pattern = re.compile(rf"<c r=\"{cell_ref}\"[^>]*>.*?</c>", re.DOTALL)
    replacement = f'<c r="{cell_ref}"><f>SUM(B4:B5)</f><v>{cached}</v></c>'
    xml, count = pattern.subn(replacement, xml, count=1)
    if count != 1:
        raise RuntimeError(f"could not patch formula cell {cell_ref}")
    entries[sheet_name] = xml.encode("utf-8")
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as target:
        for name, data in entries.items():
            target.writestr(name, data)


def make_xlsx(path: Path) -> None:
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "销售 Sales"
    sheet["A1"] = "销售报告 Sales Report"
    sheet["A3"], sheet["B3"], sheet["C3"], sheet["D3"] = (
        "地区",
        "销售额",
        "备注",
        "缓存合计",
    )
    sheet["A4"], sheet["B4"], sheet["C4"], sheet["D4"] = (
        "华东",
        1200,
        "增长 Growth | 稳定",
        "=SUM(B4:B5)",
    )
    sheet["A5"], sheet["B5"], sheet["C5"] = "华南", 980, "Unnamed"
    sheet["A6"], sheet["B6"], sheet["C6"] = "日本", 760, "NaN"
    sheet["B8"] = "第二块 Second Block"
    sheet["B9"], sheet["C9"] = "项目 Item", "数值 Value"
    sheet["B10"], sheet["C10"] = "特殊 <&> \"' 日本語", 42
    sheet["B11"], sheet["C11"] = "换行 line1\nline2", 3.5

    blank_sheet = workbook.create_sheet("Blank")

    notes = workbook.create_sheet("Notes")
    notes["B2"] = "第二页 Second sheet 日本語"
    notes["B3"] = "plain note | メモ"
    notes["B4"] = "   "  # whitespace-only cell should act as blank

    workbook.save(path)
    _patch_xlsx_cached_value(path, "D4", "2180")


def make_bad_xml_xlsx(path: Path) -> None:
    content_types = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
</Types>"""
    rels = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"""
    _write_ooxml_zip(
        path,
        {
            "[Content_Types].xml": content_types,
            "_rels/.rels": rels,
            "xl/workbook.xml": "<workbook><broken",
        },
    )


def make_pptx(path: Path) -> None:
    presentation = Presentation()
    slide1 = presentation.slides.add_slide(presentation.slide_layouts[1])
    slide1.shapes.title.text = "演示标题 Presentation"
    frame = slide1.placeholders[1].text_frame
    frame.text = "第一点：本地文档转换 Local only"
    for line in (
        "Second bullet: CJK 日本語の箇条書き",
        "特殊字符 <&> \"' | pipe \\ slash",
    ):
        paragraph = frame.add_paragraph()
        paragraph.text = line
    notes_frame = slide1.notes_slide.notes_text_frame
    if notes_frame is not None:
        notes_frame.text = "演讲者备注 Speaker note 中文"

    slide2 = presentation.slides.add_slide(presentation.slide_layouts[5])
    slide2.shapes.title.text = "数据表 Data Table"
    table = slide2.shapes.add_table(3, 2, Inches(1), Inches(2), Inches(6), Inches(2)).table
    table.cell(0, 0).text = "地区 Region"
    table.cell(0, 1).text = "销售额 Sales"
    table.cell(1, 0).text = "华东 East"
    table.cell(1, 1).text = "1200"
    table.cell(2, 0).text = "日本 Japan"
    table.cell(2, 1).text = "日本語 760"
    presentation.save(path)


def make_blank_pptx(path: Path) -> None:
    presentation = Presentation()
    presentation.save(path)


def make_bad_xml_pptx(path: Path) -> None:
    content_types = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
</Types>"""
    rels = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>"""
    _write_ooxml_zip(
        path,
        {
            "[Content_Types].xml": content_types,
            "_rels/.rels": rels,
            "ppt/presentation.xml": "<p:presentation><broken",
        },
    )


def make_ole_containers(folder: Path) -> None:
    ole_header = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
    padding = b"\x00" * 512
    (folder / "encrypted.docx").write_bytes(
        ole_header + padding + "EncryptedPackage".encode("utf-16-le") + b"\x00" * 64
    )
    (folder / "legacy.docx").write_bytes(ole_header + padding + b"\x00" * 128)


def build_all_fixtures(root: Path) -> dict[str, Path]:
    root.mkdir(parents=True, exist_ok=True)
    files: dict[str, Path] = {}

    def target(name: str) -> Path:
        path = root / name
        files[name] = path
        return path

    make_text_pdf(
        target("sample.pdf"),
        [
            [
                "Quarterly Report 2026 季度报告",
                "Revenue grew 12 percent year over year.",
                "中文段落与日本語の文章を含みます。",
                "Special: <tag> & \"quote\" 'apostrophe' | pipe \\ slash",
                "Page 1 of 2",
            ],
            [
                "地区 Region | 销售额 Sales | 备注 Note",
                "华东 East | 1200 | 增长 Growth",
                "日本 Japan | 760 | 日本語メモ",
                "Page 2 of 2",
            ],
        ],
    )
    make_blank_pdf(target("blank.pdf"))
    make_scanned_pdf(target("scanned.pdf"))
    make_encrypted_pdf(target("encrypted.pdf"))
    make_docx(target("sample.docx"))
    make_blank_docx(target("blank.docx"))
    make_large_docx(target("large.docx"))
    make_bad_xml_docx(target("bad_xml.docx"))
    make_xlsx(target("sample.xlsx"))
    make_bad_xml_xlsx(target("bad_xml.xlsx"))
    make_pptx(target("sample.pptx"))
    make_blank_pptx(target("blank.pptx"))
    make_bad_xml_pptx(target("bad_xml.pptx"))
    make_ole_containers(root)

    # Corrupt / disguised files.
    target("corrupt.pdf").write_bytes(b"%PDF-1.4\nthis is truncated garbage\n")
    target("corrupt.docx").write_bytes(b"PK\x03\x04not a valid docx")
    target("corrupt.xlsx").write_bytes(b"PK\x03\x04not a valid xlsx")
    target("corrupt.pptx").write_bytes(b"PK\x03\x04not a valid pptx")
    target("empty.pdf").write_bytes(b"")
    target("plain.bin").write_bytes(bytes(range(256)) * 2)
    target("text_as_pdf.pdf").write_bytes("这不是 PDF，只是纯文本。 not a pdf\n".encode("utf-8"))
    target("pdf_as_docx.docx").write_bytes((root / "sample.pdf").read_bytes())
    target("docx_as_pdf.pdf").write_bytes((root / "sample.docx").read_bytes())
    target("xlsx_as_docx.docx").write_bytes((root / "sample.xlsx").read_bytes())
    target("text_as_xlsx.xlsx").write_bytes("col1,col2\n1,2\n".encode("utf-8"))
    return files


if __name__ == "__main__":
    import sys

    out_dir = Path(sys.argv[1] if len(sys.argv) > 1 else "fixtures")
    generated = build_all_fixtures(out_dir)
    for name, path in sorted(generated.items()):
        print(f"{name}\t{path.stat().st_size}")
