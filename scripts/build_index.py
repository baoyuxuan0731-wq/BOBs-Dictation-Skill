#!/usr/bin/env python3
"""Scan data/books/*/book.json and generate data/index.json for the web app."""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path

from lexicon import make_lex_id, resolve_audio_file

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
BOOKS_DIR = DATA_DIR / "books"
INDEX_FILE = DATA_DIR / "index.json"


def build_index() -> None:
    if not BOOKS_DIR.exists():
        print(f"Error: {BOOKS_DIR} does not exist.", file=sys.stderr)
        sys.exit(1)

    books = []
    global_lex_ids = set()
    for book_dir in sorted(p for p in BOOKS_DIR.iterdir() if p.is_dir()):
        book_file = book_dir / "book.json"
        if not book_file.exists():
            continue
        data = json.loads(book_file.read_text(encoding="utf-8"))
        sections = data.get("sections", [])
        word_count = sum(len(sec.get("words", [])) for sec in sections)

        units_seen = []
        lessons_seen = []
        book_lex_ids = set()
        accents_found = {"us": False, "uk": False}

        for sec in sections:
            u = (sec.get("unit") or "").strip()
            l = (sec.get("lesson") or "").strip()
            if u and u not in units_seen:
                units_seen.append(u)
            if l:
                key = f"{u}::{l}"
                if key not in lessons_seen:
                    lessons_seen.append(key)
            for item in sec.get("words", []):
                lid = (item.get("lexId") or "").strip() or make_lex_id(item.get("word", ""), item.get("tts_text", ""))
                book_lex_ids.add(lid)
                global_lex_ids.add(lid)
                audio = item.get("audio") or {}
                for accent in ("us", "uk"):
                    if not accents_found[accent] and audio.get(accent):
                        if resolve_audio_file(book_dir, audio[accent]).exists():
                            accents_found[accent] = True

        accents_available = [a for a in ("us", "uk") if accents_found[a]]

        books.append(
            {
                "id": data["id"],
                "title": data["title"],
                "subtitle": data.get("subtitle", ""),
                "sourceNote": data.get("sourceNote", ""),
                "defaultAccent": data.get("defaultAccent", "us"),
                "accentsAvailable": accents_available,
                "sectionCount": len(sections),
                "unitCount": len(units_seen),
                "lessonCount": len(lessons_seen),
                "wordCount": word_count,
                "uniqueLexCount": len(book_lex_ids),
                "updatedAt": data.get("updatedAt", ""),
                "path": f"books/{data['id']}/book.json",
                "sectionTitles": [sec.get("title", sec.get("id", "")) for sec in sections],
                "unitTitles": units_seen,
            }
        )

    payload = {
        "schemaVersion": 2,
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "bookCount": len(books),
        "totalUniqueLexCount": len(global_lex_ids),
        "books": books,
    }
    INDEX_FILE.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Built {INDEX_FILE} with {len(books)} book(s).")


if __name__ == "__main__":
    build_index()
