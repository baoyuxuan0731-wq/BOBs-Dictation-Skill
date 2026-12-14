#!/usr/bin/env python3
"""Inspect and extract vocabulary text or page renders from PDF files using PyMuPDF."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import List, Set

try:
    import pymupdf as fitz
except ImportError:
    try:
        import fitz  # PyMuPDF fallback
    except ImportError:
        print("Error: PyMuPDF is required. Install via: pip install pymupdf", file=sys.stderr)
        sys.exit(1)


def parse_page_spec(spec: str, total_pages: int) -> List[int]:
    """Parse 1-based page specification like '1-5,8,10-12' into sorted 0-based indices."""
    pages: Set[int] = set()
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            start_s, end_s = part.split("-", 1)
            start = max(1, int(start_s.strip()))
            end = min(total_pages, int(end_s.strip()))
            if start > end:
                raise ValueError(f"Invalid page range: {part}")
            pages.update(range(start - 1, end))
        else:
            p = int(part)
            if 1 <= p <= total_pages:
                pages.add(p - 1)
    return sorted(pages)


def has_pua_or_corrupt_chars(text: str) -> bool:
    for ch in text:
        code = ord(ch)
        if 0xE000 <= code <= 0xF8FF or code == 0xFFFD:
            return True
    return False


def extract_page_text_column_aware(page: "fitz.Page", two_column: bool = False) -> str:
    """Extract text blocks ordered for single-column or two-column layouts."""
    blocks = page.get_text("blocks")
    text_blocks = [b for b in blocks if b[6] == 0 and b[4].strip()]
    if not text_blocks:
        return ""

    if not two_column:
        text_blocks.sort(key=lambda b: (round(b[1] / 6), b[0]))
        return "\n".join(b[4].strip() for b in text_blocks)

    mid_x = page.rect.width / 2.0
    full_width = []
    left_col = []
    right_col = []
    for b in text_blocks:
        x0, y0, x1, _y1 = b[0], b[1], b[2], b[3]
        if x0 < mid_x * 0.85 and x1 > mid_x * 1.15:
            full_width.append(b)
        elif (x0 + x1) / 2.0 < mid_x:
            left_col.append(b)
        else:
            right_col.append(b)

    full_width.sort(key=lambda b: b[1])
    left_col.sort(key=lambda b: (round(b[1] / 6), b[0]))
    right_col.sort(key=lambda b: (round(b[1] / 6), b[0]))

    ordered = full_width + left_col + right_col
    return "\n".join(b[4].strip() for b in ordered)


def inspect_pdf(pdf_path: Path, sample_pages: int = 3) -> None:
    doc = fitz.open(pdf_path)
    total = len(doc)
    toc = doc.get_toc()

    low_text_pages = 0
    corrupt_glyph_pages = 0
    samples = []

    check_count = min(total, 15)
    for i in range(check_count):
        txt = doc[i].get_text("text")
        if len(txt.strip()) < 40:
            low_text_pages += 1
        if has_pua_or_corrupt_chars(txt):
            corrupt_glyph_pages += 1
        if len(samples) < sample_pages and len(txt.strip()) >= 40:
            lines = [ln.strip() for ln in txt.splitlines() if ln.strip()][:12]
            samples.append({"page": i + 1, "previewLines": lines})

    report = {
        "file": str(pdf_path),
        "totalPages": total,
        "likelyScanned": low_text_pages >= max(1, int(check_count * 0.6)),
        "hasSuspiciousPhoneticGlyphs": corrupt_glyph_pages > 0,
        "tocEntries": len(toc),
        "tocPreview": [{"level": item[0], "title": item[1], "page": item[2]} for item in toc[:40]],
        "samplePages": samples,
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    doc.close()


def extract_text(pdf_path: Path, page_spec: str | None, two_column: bool, out_path: Path | None) -> None:
    doc = fitz.open(pdf_path)
    total = len(doc)
    indices = parse_page_spec(page_spec, total) if page_spec else list(range(total))

    chunks = []
    for idx in indices:
        page_text = extract_page_text_column_aware(doc[idx], two_column=two_column)
        chunks.append(f"===== PAGE {idx + 1} =====\n{page_text}")
    doc.close()

    output = "\n\n".join(chunks) + "\n"
    if out_path:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(output, encoding="utf-8")
        print(f"Wrote {len(indices)} pages to {out_path}")
    else:
        sys.stdout.reconfigure(encoding="utf-8")
        print(output)


def render_pages(pdf_path: Path, page_spec: str, out_dir: Path, dpi: int) -> None:
    doc = fitz.open(pdf_path)
    indices = parse_page_spec(page_spec, len(doc))
    out_dir.mkdir(parents=True, exist_ok=True)
    zoom = dpi / 72.0
    mat = fitz.Matrix(zoom, zoom)

    for idx in indices:
        pix = doc[idx].get_pixmap(matrix=mat, alpha=False)
        dest = out_dir / f"page_{idx + 1:04d}.png"
        pix.save(str(dest))
    doc.close()
    print(f"Rendered {len(indices)} pages at {dpi} DPI to {out_dir}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Inspect and extract English vocabulary PDFs.")
    parser.add_argument("pdf", type=Path, help="Path to the input PDF file.")
    parser.add_argument("--inspect", action="store_true", help="Inspect TOC, page count, scan status, and sample lines.")
    parser.add_argument("--pages", type=str, default=None, help="1-based page specification, e.g. '1-10,15'.")
    parser.add_argument("--two-column", action="store_true", help="Use two-column reading order heuristic.")
    parser.add_argument("--out", type=Path, default=None, help="Write extracted text to file.")
    parser.add_argument("--render-dir", type=Path, default=None, help="Render specified pages as PNGs for visual OCR.")
    parser.add_argument("--dpi", type=int, default=180, help="DPI for --render-dir (default: 180).")
    args = parser.parse_args()

    if not args.pdf.exists():
        print(f"Error: PDF not found: {args.pdf}", file=sys.stderr)
        sys.exit(1)

    if args.inspect:
        inspect_pdf(args.pdf)
    elif args.render_dir:
        if not args.pages:
            print("Error: --render-dir requires --pages (e.g. --pages 1-5).", file=sys.stderr)
            sys.exit(1)
        render_pages(args.pdf, args.pages, args.render_dir, args.dpi)
    else:
        extract_text(args.pdf, args.pages, args.two_column, args.out)


if __name__ == "__main__":
    main()
