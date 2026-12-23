"""Create a small self-authored synthetic XLSX fixture for the cross-language example.

Requires openpyxl (optional format dependency of the document worker); never
downloads anything and writes only to the path provided by the caller.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path


def main() -> int:
    if len(sys.argv) != 2:
        print(json.dumps({"ok": False, "error": "usage: make_synthetic_xlsx.py OUT.xlsx"}))
        return 2
    target = Path(sys.argv[1])
    try:
        import openpyxl
        from openpyxl import Workbook
    except Exception as exc:  # pragma: no cover - optional dependency path
        print(json.dumps({"ok": False, "error": f"openpyxl unavailable: {type(exc).__name__}"}))
        return 1
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "Sales 销售"
    sheet["A1"] = "Synthetic Report 合成报告"
    sheet["A3"], sheet["B3"], sheet["C3"] = "Region 地区", "Units 数量", "Note 备注"
    sheet["A4"], sheet["B4"], sheet["C4"] = "East 华东", 1200, "Growth | 稳定"
    sheet["A5"], sheet["B5"], sheet["C5"] = "South 华南", 980, "Unnamed"
    sheet["A6"], sheet["B6"], sheet["C6"] = "Japan 日本", 760, "NaN"
    sheet["A8"], sheet["B8"] = "Line1\nLine2", 3.5
    workbook.create_sheet("Blank")
    workbook.save(target)
    print(json.dumps({"ok": True, "openpyxl": openpyxl.__version__, "fileName": target.name}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
