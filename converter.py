from __future__ import annotations

import html
import re
import tempfile
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable

import pdfplumber
from docx import Document
from docx.table import Table
from docx.text.paragraph import Paragraph


SUPPORTED_SUFFIXES = {".pdf", ".docx"}
BUILTIN_PDF_WATERMARKS = ["287573谢卓彦"]


@dataclass
class ConversionError(Exception):
    message: str
    suggestion: str
    stage: str = "解析阶段"


def convert_file(filename: str, content: bytes, settings: dict[str, Any]) -> dict[str, str]:
    suffix = Path(filename).suffix.lower()
    if suffix not in SUPPORTED_SUFFIXES:
        raise ConversionError(
            "暂不支持此文件格式。",
            "第一版仅支持可复制文字 PDF 和 .docx 文件；.doc 后续再支持。",
            "文件检查阶段",
        )

    if suffix == ".pdf":
        markdown = convert_pdf(content, settings)
    else:
        markdown = convert_docx(content, settings)

    return {"filename": filename, "markdown": markdown.strip() + "\n"}


def get_pdf_watermarks(settings: dict[str, Any]) -> list[str]:
    return BUILTIN_PDF_WATERMARKS + get_custom_watermarks(settings, "pdf")


def get_custom_watermarks(settings: dict[str, Any], target: str) -> list[str]:
    scope = str(settings.get("watermarkScope", "pdf"))
    if scope not in (target, "both"):
        return []
    raw = str(settings.get("customWatermarks", ""))
    return [line.strip() for line in raw.splitlines() if line.strip()]


def remove_watermarks(text: str, watermarks: list[str]) -> str:
    cleaned = text
    for watermark in watermarks:
        pattern = loose_watermark_pattern(watermark)
        if pattern:
            cleaned = re.sub(pattern, "", cleaned, flags=re.IGNORECASE)
    return re.sub(r"[ \t]{2,}", " ", cleaned).strip()


def loose_watermark_pattern(watermark: str) -> str:
    chars = [char for char in watermark if not char.isspace()]
    if not chars:
        return ""
    return r"\s*".join(re.escape(char) for char in chars)


def apply_watermarks_to_rows(rows: list[list[str]], watermarks: list[str]) -> list[list[str]]:
    if not watermarks:
        return rows
    return [[remove_watermarks(cell, watermarks) for cell in row] for row in rows]


def convert_docx(content: bytes, settings: dict[str, Any]) -> str:
    watermarks = get_custom_watermarks(settings, "word")
    try:
        with tempfile.NamedTemporaryFile(suffix=".docx", delete=False) as tmp:
            tmp.write(content)
            tmp_path = Path(tmp.name)
        doc = Document(tmp_path)
    except Exception as exc:
        raise ConversionError(
            "无法读取 Word 文件。",
            "请确认文件不是加密文件，且可以被 Word 或兼容软件正常打开。",
            "Word 读取阶段",
        ) from exc
    finally:
        if "tmp_path" in locals():
            tmp_path.unlink(missing_ok=True)

    parts: list[str] = []
    counters = {"image": 0, "formula": 0, "footnote": 0}

    for block in iter_docx_blocks(doc):
        if isinstance(block, Paragraph):
            text = paragraph_to_markdown(block, counters)
            text = remove_watermarks(text, watermarks)
            if text:
                parts.append(text)
        elif isinstance(block, Table):
            rows = apply_watermarks_to_rows(read_docx_table(block), watermarks)
            parts.append(table_to_markdown(rows, settings, is_docx_complex_table(block)))

    footnotes = extract_docx_footnotes(content)
    for note in footnotes:
        counters["footnote"] += 1
        note = remove_watermarks(note, watermarks)
        if note:
            parts.append(f"[文档中脚注{counters['footnote']}] {note}")

    if not parts:
        raise ConversionError(
            "没有提取到可转换文本。",
            "请确认文件中包含可复制文字，而不是纯图片内容。",
            "Word 转换阶段",
        )
    return "\n\n".join(parts)


def iter_docx_blocks(doc: Document) -> Iterable[Paragraph | Table]:
    body = doc.element.body
    for child in body.iterchildren():
        if child.tag.endswith("}p"):
            yield Paragraph(child, doc)
        elif child.tag.endswith("}tbl"):
            yield Table(child, doc)


def paragraph_to_markdown(paragraph: Paragraph, counters: dict[str, int]) -> str:
    text = "".join(run_to_markdown(run, counters) for run in paragraph.runs).strip()
    if not text:
        return ""

    style = paragraph.style.name if paragraph.style is not None else ""
    heading_match = re.fullmatch(r"Heading ([1-6])", style or "", re.IGNORECASE)
    if heading_match:
        level = int(heading_match.group(1))
        return f"{'#' * level} {text}"

    if is_list_paragraph(paragraph):
        if "number" in style.lower():
            return f"1. {text}"
        return f"- {text}"

    return text


def run_to_markdown(run: Any, counters: dict[str, int]) -> str:
    text = run.text or ""
    markers: list[str] = []

    if run._element.xpath(".//*[local-name()='blip']"):
        counters["image"] += 1
        markers.append(f"[文档中图片{counters['image']}]")
    if run._element.xpath(".//*[local-name()='oMath' or local-name()='oMathPara']"):
        counters["formula"] += 1
        markers.append(f"[文档中公式{counters['formula']}]")

    escaped = text.replace("\n", " ")
    if escaped:
        markers.insert(0, escaped)
    return "".join(markers)


def is_list_paragraph(paragraph: Paragraph) -> bool:
    style = paragraph.style.name.lower() if paragraph.style is not None else ""
    if "list" in style:
        return True
    p_pr = paragraph._p.pPr
    return bool(p_pr is not None and p_pr.numPr is not None)


def read_docx_table(table: Table) -> list[list[str]]:
    rows: list[list[str]] = []
    for row in table.rows:
        rows.append([clean_cell_text(cell.text) for cell in row.cells])
    return rows


def is_docx_complex_table(table: Table) -> bool:
    for row in table.rows:
        cell_ids = [id(cell._tc) for cell in row.cells]
        if len(cell_ids) != len(set(cell_ids)):
            return True
        for cell in row.cells:
            tc_pr = cell._tc.tcPr
            if tc_pr is not None and (tc_pr.gridSpan is not None or tc_pr.vMerge is not None):
                return True
    return False


def extract_docx_footnotes(content: bytes) -> list[str]:
    try:
        with zipfile.ZipFile(tempfile.SpooledTemporaryFile()) as _:
            pass
    except Exception:
        pass

    try:
        with tempfile.NamedTemporaryFile(suffix=".docx", delete=False) as tmp:
            tmp.write(content)
            tmp_path = Path(tmp.name)
        with zipfile.ZipFile(tmp_path) as zf:
            if "word/footnotes.xml" not in zf.namelist():
                return []
            xml = zf.read("word/footnotes.xml").decode("utf-8", errors="ignore")
    except Exception:
        return []
    finally:
        if "tmp_path" in locals():
            tmp_path.unlink(missing_ok=True)

    notes: list[str] = []
    for chunk in re.findall(r"<w:footnote\b.*?</w:footnote>", xml, re.DOTALL):
        if 'w:type="separator"' in chunk or 'w:type="continuationSeparator"' in chunk:
            continue
        texts = re.findall(r"<w:t[^>]*>(.*?)</w:t>", chunk, re.DOTALL)
        note = clean_cell_text("".join(html.unescape(t) for t in texts))
        if note:
            notes.append(note)
    return notes


def convert_pdf(content: bytes, settings: dict[str, Any]) -> str:
    watermarks = get_pdf_watermarks(settings)
    try:
        with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
            tmp.write(content)
            tmp_path = Path(tmp.name)
        with pdfplumber.open(tmp_path) as pdf:
            parts: list[str] = []
            for index, page in enumerate(pdf.pages, start=1):
                page_parts = convert_pdf_page(page, index, settings, watermarks)
                if page_parts:
                    parts.append(page_parts)
    except Exception as exc:
        raise ConversionError(
            "无法读取 PDF 文件。",
            "请确认 PDF 未加密、未损坏，并且属于可复制文字 PDF。",
            "PDF 读取阶段",
        ) from exc
    finally:
        if "tmp_path" in locals():
            tmp_path.unlink(missing_ok=True)

    if not parts:
        raise ConversionError(
            "没有提取到可复制文字。",
            "第一版不支持扫描版 PDF；请换用可复制文字 PDF。",
            "PDF 转换阶段",
        )
    return "\n\n".join(parts)


def convert_pdf_page(page: Any, page_number: int, settings: dict[str, Any], watermarks: list[str]) -> str:
    blocks: list[tuple[float, str]] = []
    table_bboxes: list[tuple[float, float, float, float]] = []

    try:
        tables = page.find_tables()
    except Exception:
        tables = []

    for table in tables:
        table_bboxes.append(table.bbox)
        try:
            rows = [[clean_cell_text(cell or "") for cell in row] for row in table.extract()]
            rows = apply_watermarks_to_rows(rows, watermarks)
            if rows:
                blocks.append((float(table.bbox[1]), table_to_markdown(rows, settings)))
        except Exception:
            continue

    words = page.extract_words(use_text_flow=True, keep_blank_chars=False) or []
    outside_words = [word for word in words if not inside_any_table(word, table_bboxes)]
    for top, line in group_pdf_words(outside_words):
        line = remove_watermarks(line, watermarks)
        blocks.append((top, line))

    if not blocks:
        text = page.extract_text() or ""
        text = remove_watermarks(text, watermarks)
        text = text.strip()
        return f"<!-- 第{page_number}页 -->\n\n{text}" if text else ""

    body = "\n\n".join(text for _, text in sorted(blocks, key=lambda item: item[0]) if text.strip())
    if not body.strip():
        return ""
    return f"<!-- 第{page_number}页 -->\n\n{body}"


def inside_any_table(word: dict[str, Any], bboxes: list[tuple[float, float, float, float]]) -> bool:
    x0 = float(word.get("x0", 0))
    x1 = float(word.get("x1", 0))
    top = float(word.get("top", 0))
    bottom = float(word.get("bottom", 0))
    cx = (x0 + x1) / 2
    cy = (top + bottom) / 2
    return any(x0_ <= cx <= x1_ and top_ <= cy <= bottom_ for x0_, top_, x1_, bottom_ in bboxes)


def group_pdf_words(words: list[dict[str, Any]]) -> list[tuple[float, str]]:
    if not words:
        return []

    sorted_words = sorted(words, key=lambda word: (round(float(word.get("top", 0)) / 4) * 4, float(word.get("x0", 0))))
    lines: list[tuple[float, list[dict[str, Any]]]] = []
    for word in sorted_words:
        top = float(word.get("top", 0))
        for index, (line_top, line_words) in enumerate(lines):
            if abs(line_top - top) <= 4:
                line_words.append(word)
                lines[index] = ((line_top + top) / 2, line_words)
                break
        else:
            lines.append((top, [word]))

    result: list[tuple[float, str]] = []
    for top, line_words in lines:
        line_words.sort(key=lambda word: float(word.get("x0", 0)))
        text = " ".join(str(word.get("text", "")).strip() for word in line_words).strip()
        if text:
            result.append((top, text))
    return result


def table_to_markdown(rows: list[list[str]], settings: dict[str, Any], force_complex: bool = False) -> str:
    if not rows:
        return ""

    normalized = normalize_rows(rows)
    if not normalized:
        return ""
    complex_table = force_complex or len({len(row) for row in normalized}) > 1
    mode = settings.get("complexTableMode", "markdown")

    if complex_table and mode == "html":
        return "<!-- 此表格包含复杂结构，已保留为 HTML 表格。 -->\n" + table_to_html(normalized)

    note = "<!-- 此表格可能包含合并单元格或复杂结构，已简化为 Markdown 表格。 -->\n" if complex_table else ""
    width = max(len(row) for row in normalized)
    padded = [row + [""] * (width - len(row)) for row in normalized]
    header = padded[0]
    body = padded[1:] or [[""] * width]

    lines = [
        "| " + " | ".join(escape_table_cell(cell) for cell in header) + " |",
        "| " + " | ".join("---" for _ in header) + " |",
    ]
    for row in body:
        lines.append("| " + " | ".join(escape_table_cell(cell) for cell in row) + " |")
    return note + "\n".join(lines)


def normalize_rows(rows: list[list[str]]) -> list[list[str]]:
    return [[clean_cell_text(cell) for cell in row] for row in rows if any(clean_cell_text(cell) for cell in row)]


def table_to_html(rows: list[list[str]]) -> str:
    lines = ["<table>"]
    for row in rows:
        lines.append("  <tr>" + "".join(f"<td>{html.escape(cell)}</td>" for cell in row) + "</tr>")
    lines.append("</table>")
    return "\n".join(lines)


def clean_cell_text(value: str) -> str:
    return re.sub(r"\s+", " ", value or "").strip()


def escape_table_cell(value: str) -> str:
    return clean_cell_text(value).replace("|", "\\|")
