#!/usr/bin/env python3
"""Validate BOBs-Dictation-Skill wordbank JSON files and optional audio assets."""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import List, Tuple

from lexicon import DATA_DIR, make_lex_id, resolve_audio_file

ROOT = Path(__file__).resolve().parent.parent
BOOKS_DIR = ROOT / "data" / "books"
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]*$")


def has_corrupt_chars(value: str) -> bool:
    for ch in value:
        code = ord(ch)
        if 0xE000 <= code <= 0xF8FF or code == 0xFFFD:
            return True
    return False


def validate_book(book_dir: Path, require_audio: bool = False) -> Tuple[List[str], List[str], dict]:
    errors: List[str] = []
    warnings: List[str] = []
    book_file = book_dir / "book.json"

    if not book_file.exists():
        return [f"{book_dir.name}: missing book.json"], warnings, {}

    try:
        data = json.loads(book_file.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        return [f"{book_file}: invalid JSON ({exc})"], warnings, {}

    book_id = data.get("id", "")
    if not book_id or not SLUG_RE.match(book_id):
        errors.append(f"{book_dir.name}: invalid or missing book id '{book_id}'")
    elif book_id != book_dir.name:
        errors.append(f"{book_dir.name}: book.id '{book_id}' must match folder name '{book_dir.name}'")

    if not str(data.get("title", "")).strip():
        errors.append(f"{book_dir.name}: missing title")

    sections = data.get("sections")
    if not isinstance(sections, list) or not sections:
        errors.append(f"{book_dir.name}: 'sections' must be a non-empty list")
        return errors, warnings, {}

    seen_section_ids = set()
    seen_word_ids = set()
    total_words = 0
    audio_counts = {"us": 0, "uk": 0}

    for s_idx, sec in enumerate(sections):
        sec_id = str(sec.get("id", "")).strip()
        sec_title = str(sec.get("title", "")).strip()
        if not sec_id or not SLUG_RE.match(sec_id):
            errors.append(f"{book_id}: section[{s_idx}] invalid id '{sec_id}'")
        elif sec_id in seen_section_ids:
            errors.append(f"{book_id}: duplicate section id '{sec_id}'")
        seen_section_ids.add(sec_id)

        if not sec_title:
            errors.append(f"{book_id}/{sec_id}: missing section title")

        words = sec.get("words")
        if not isinstance(words, list) or not words:
            errors.append(f"{book_id}/{sec_id}: 'words' must be a non-empty list")
            continue

        seen_norm_words_in_section = set()
        for w_idx, item in enumerate(words):
            total_words += 1
            wid = str(item.get("id", "")).strip()
            word_text = str(item.get("word", "")).strip()
            meaning = str(item.get("meaning", "")).strip()

            if not wid or not SLUG_RE.match(wid):
                errors.append(f"{book_id}/{sec_id}[{w_idx}]: invalid word id '{wid}'")
            elif wid in seen_word_ids:
                errors.append(f"{book_id}: duplicate word id '{wid}'")
            seen_word_ids.add(wid)

            lex_id = str(item.get("lexId", "")).strip()
            if lex_id and not SLUG_RE.match(lex_id):
                errors.append(f"{book_id}/{sec_id}/{wid}: invalid lexId '{lex_id}'")
            elif not lex_id and word_text:
                warnings.append(f"{book_id}/{sec_id}/{wid}: missing lexId (suggested '{make_lex_id(word_text, item.get('tts_text', ''))}')")

            if not word_text:
                errors.append(f"{book_id}/{sec_id}/{wid}: empty word")
            else:
                norm = re.sub(r"\s+", " ", word_text.lower())
                if norm in seen_norm_words_in_section:
                    warnings.append(f"{book_id}/{sec_id}: duplicate word '{word_text}'")
                seen_norm_words_in_section.add(norm)

            if not meaning:
                warnings.append(f"{book_id}/{sec_id}/{wid} ({word_text}): missing Chinese meaning")

            for field in ("word", "tts_text", "phonetic_us", "phonetic_uk", "meaning", "note"):
                val = item.get(field)
                if isinstance(val, str) and has_corrupt_chars(val):
                    errors.append(f"{book_id}/{sec_id}/{wid}: corrupted font/PUA glyph in '{field}': {val!r}")

            audio = item.get("audio") or {}
            if not isinstance(audio, dict):
                errors.append(f"{book_id}/{sec_id}/{wid}: 'audio' must be an object")
                audio = {}

            for accent in ("us", "uk"):
                rel = audio.get(accent)
                if rel:
                    audio_path = resolve_audio_file(book_dir, rel)
                    if audio_path.exists() and audio_path.stat().st_size > 200:
                        audio_counts[accent] += 1
                    else:
                        msg = f"{book_id}/{sec_id}/{wid}: missing or empty audio file '{rel}'"
                        if require_audio:
                            errors.append(msg)
                        else:
                            warnings.append(msg)
                elif require_audio and accent == data.get("defaultAccent", "us"):
                    errors.append(f"{book_id}/{sec_id}/{wid}: missing default accent '{accent}' audio entry")

    stats = {
        "book": book_id,
        "sections": len(sections),
        "words": total_words,
        "audio_us": audio_counts["us"],
        "audio_uk": audio_counts["uk"],
    }
    return errors, warnings, stats


def main() -> None:
    parser = argparse.ArgumentParser(description="Validate dictation wordbank JSON files.")
    parser.add_argument("--book", type=str, default=None, help="Validate only a specific book id.")
    parser.add_argument("--require-audio", action="store_true", help="Fail if declared or default audio files are missing.")
    args = parser.parse_args()

    if not BOOKS_DIR.exists():
        print(f"Error: books directory not found: {BOOKS_DIR}", file=sys.stderr)
        sys.exit(1)

    if args.book:
        targets = [BOOKS_DIR / args.book]
        if not targets[0].exists():
            print(f"Error: book directory not found: {targets[0]}", file=sys.stderr)
            sys.exit(1)
    else:
        targets = sorted(p for p in BOOKS_DIR.iterdir() if p.is_dir())

    if not targets:
        print("Error: no book directories found under data/books/", file=sys.stderr)
        sys.exit(1)

    all_errors: List[str] = []
    all_warnings: List[str] = []

    for book_dir in targets:
        errs, warns, stats = validate_book(book_dir, require_audio=args.require_audio)
        all_errors.extend(errs)
        all_warnings.extend(warns)
        if stats:
            print(
                f"[OK] {stats['book']}: {stats['sections']} sections, {stats['words']} words "
                f"(audio us={stats['audio_us']}, uk={stats['audio_uk']})"
            )

    for w in all_warnings:
        print(f"[WARN] {w}")
    for e in all_errors:
        print(f"[ERR] {e}", file=sys.stderr)

    if all_errors:
        print(f"\nValidation FAILED with {len(all_errors)} error(s).", file=sys.stderr)
        sys.exit(1)

    print(f"\nValidation PASSED ({len(targets)} book(s), {len(all_warnings)} warning(s)).")


if __name__ == "__main__":
    main()
