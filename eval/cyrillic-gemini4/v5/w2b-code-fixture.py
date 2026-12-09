"""Builds OOXML bytes or parses a trusted synthetic module. All I/O uses pipes."""

import argparse
import ast
import io
import json
import sys
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


def workbook(rows):
    """Encodes one worksheet in a deterministic OPC package."""
    main_ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    rel_ns = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    package_ns = "http://schemas.openxmlformats.org/package/2006/relationships"
    mime = "application/vnd.openxmlformats-officedocument.spreadsheetml"
    sheet = []
    for index, row in enumerate(rows, 1):
        cells = []
        for col, value in enumerate(row):
            addr = f"{chr(65 + col)}{index}"
            if type(value) is int:
                cells.append(f'<c r="{addr}"><v>{value}</v></c>')
            else:
                cells.append(f'<c r="{addr}" t="inlineStr"><is><t>{escape(value)}</t></is></c>')
        sheet.append(f'<row r="{index}">{"".join(cells)}</row>')
    files = {
        "[Content_Types].xml": (
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            f'<Override PartName="/xl/workbook.xml" ContentType="{mime}.sheet.main+xml"/>'
            f'<Override PartName="/xl/worksheets/sheet1.xml" ContentType="{mime}.worksheet+xml"/></Types>'),
        "_rels/.rels": (f'<Relationships xmlns="{package_ns}"><Relationship Id="r1" '
                        f'Type="{rel_ns}/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
        "xl/workbook.xml": (f'<workbook xmlns="{main_ns}" xmlns:r="{rel_ns}"><sheets>'
                            '<sheet name="Ledger" sheetId="1" r:id="r1"/></sheets></workbook>'),
        "xl/_rels/workbook.xml.rels": (f'<Relationships xmlns="{package_ns}"><Relationship Id="r1" '
                                       f'Type="{rel_ns}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
        "xl/worksheets/sheet1.xml": f'<worksheet xmlns="{main_ns}"><sheetData>{"".join(sheet)}</sheetData></worksheet>',
    }
    output = io.BytesIO()
    with ZipFile(output, "w") as archive:
        for name, xml in files.items():
            entry = ZipInfo(name, date_time=(2000, 1, 1, 0, 0, 0))
            entry.create_system = 0
            archive.writestr(entry, xml.encode(), compress_type=ZIP_DEFLATED)
    return output.getvalue()


def skeleton(source):
    """Returns function signatures and the associated source bodies in module order."""
    parts = []
    for fn in ast.parse(source).body:
        if not isinstance(fn, ast.FunctionDef):
            raise ValueError("Expected synthetic top-level functions")
        body = "\n".join(ast.get_source_segment(source, stmt) for stmt in fn.body)
        fn.body = [ast.Expr(value=ast.Constant(value=Ellipsis))]
        signature = ast.unparse(fn).splitlines()[0]
        parts.append({"signature": signature, "body": body})
    return parts


def main():
    """Transforms trusted fixture data without loading or running the source module."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("xlsx", "skeleton"))
    operation = parser.parse_args().operation
    data = json.loads(sys.stdin.buffer.read().decode())
    result = workbook(data) if operation == "xlsx" else json.dumps(skeleton(data)).encode()
    sys.stdout.buffer.write(result)


if __name__ == "__main__":
    main()
