#!/usr/bin/env python3
"""Incrementally generate natural US/UK English dictation MP3s via edge-tts."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Dict, List, Tuple

from lexicon import AUDIO_POOL_DIR, DATA_DIR, audio_pool_rel_path, make_lex_id

try:
    import edge_tts
except ImportError:
    print("Error: edge-tts is required. Install via: pip install edge-tts", file=sys.stderr)
    sys.exit(1)

ROOT = Path(__file__).resolve().parent.parent
BOOKS_DIR = ROOT / "data" / "books"

DEFAULT_VOICES = {
    "us": "en-US-AndrewNeural",
    "uk": "en-GB-SoniaNeural",
}


def clean_tts_text(raw: str) -> str:
    """Turn dictionary shorthand like 'take (sth.) into account' into speakable English."""
    text = raw.strip()
    text = re.sub(r"\(\s*sth\.?\s*\)", "something", text, flags=re.IGNORECASE)
    text = re.sub(r"\(\s*sb\.?\s*\)", "somebody", text, flags=re.IGNORECASE)
    text = re.sub(r"\bsth\.?\b", "something", text, flags=re.IGNORECASE)
    text = re.sub(r"\bsb\.?\b", "somebody", text, flags=re.IGNORECASE)
    text = re.sub(r"\s*/\s*", " or ", text)
    text = re.sub(r"\([^)]*\)", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text or raw.strip()


def make_hash(voice: str, rate: str, text: str) -> str:
    payload = f"{voice}|{rate}|{text}".encode("utf-8")
    return hashlib.sha256(payload).hexdigest()[:16]


async def synth_one(
    sem: asyncio.Semaphore,
    text: str,
    voice: str,
    rate: str,
    dest: Path,
    retries: int = 3,
) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(".mp3.tmp")
    async with sem:
        for attempt in range(1, retries + 1):
            try:
                communicate = edge_tts.Communicate(text=text, voice=voice, rate=rate)
                await communicate.save(str(tmp))
                if tmp.exists() and tmp.stat().st_size > 200:
                    tmp.replace(dest)
                    return
                raise RuntimeError("Generated audio file is empty")
            except Exception as exc:
                if tmp.exists():
                    tmp.unlink(missing_ok=True)
                if attempt == retries:
                    raise RuntimeError(f"Failed to synthesize '{text}' ({voice}): {exc}") from exc
                await asyncio.sleep(1.0 * attempt)


async def process_book(
    book_dir: Path,
    accents: List[str],
    voices: Dict[str, str],
    rate: str,
    concurrency: int,
    force: bool,
    dry_run: bool,
) -> Tuple[int, int]:
    book_file = book_dir / "book.json"
    data = json.loads(book_file.read_text(encoding="utf-8"))
    cache_file = AUDIO_POOL_DIR / ".cache.json"
    cache: Dict[str, str] = {}
    if cache_file.exists():
        try:
            cache = json.loads(cache_file.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            cache = {}

    tasks = []
    queued_keys = set()
    skipped = 0
    book_modified = False

    for sec in data.get("sections", []):
        for item in sec.get("words", []):
            speak_text = (item.get("tts_text") or "").strip() or clean_tts_text(item["word"])
            lex_id = (item.get("lexId") or "").strip() or make_lex_id(item["word"], speak_text)
            if item.get("lexId") != lex_id:
                item["lexId"] = lex_id
                book_modified = True
            if "audio" not in item or not isinstance(item["audio"], dict):
                item["audio"] = {}
                book_modified = True

            for accent in accents:
                voice = voices[accent]
                rel_path = audio_pool_rel_path(accent, lex_id)
                dest = DATA_DIR / rel_path
                cache_key = f"{accent}:{lex_id}"
                digest = make_hash(voice, rate, speak_text)

                if item["audio"].get(accent) != rel_path:
                    item["audio"][accent] = rel_path
                    book_modified = True

                if cache_key in queued_keys:
                    skipped += 1
                    continue

                if not force and dest.exists() and dest.stat().st_size > 200 and cache.get(cache_key) == digest:
                    skipped += 1
                    continue

                queued_keys.add(cache_key)
                tasks.append((cache_key, digest, speak_text, voice, dest))

    if dry_run:
        print(f"[DRY-RUN] {book_dir.name}: would generate {len(tasks)} file(s), skip {skipped} up-to-date (shared audio_pool).")
        return len(tasks), skipped

    sem = asyncio.Semaphore(max(1, concurrency))
    if tasks:
        print(f"[TTS] {book_dir.name}: generating {len(tasks)} audio file(s) into data/audio_pool (reusing/skipping {skipped})...")
        coros = [synth_one(sem, text, voice, rate, dest) for (_k, _d, text, voice, dest) in tasks]
        await asyncio.gather(*coros)
        for cache_key, digest, _text, _voice, _dest in tasks:
            cache[cache_key] = digest

        cache_file.parent.mkdir(parents=True, exist_ok=True)
        cache_file.write_text(json.dumps(cache, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    else:
        print(f"[TTS] {book_dir.name}: all {skipped} audio file(s) already up-to-date in data/audio_pool.")

    if book_modified:
        book_file.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    return len(tasks), skipped


async def async_main() -> None:
    parser = argparse.ArgumentParser(description="Generate natural US/UK dictation MP3s via edge-tts.")
    parser.add_argument("--book", type=str, default=None, help="Target book id under data/books/.")
    parser.add_argument("--all", action="store_true", help="Generate audio for all books.")
    parser.add_argument("--accents", nargs="+", choices=["us", "uk"], default=["us", "uk"], help="Accents to synthesize.")
    parser.add_argument("--us-voice", type=str, default=DEFAULT_VOICES["us"])
    parser.add_argument("--uk-voice", type=str, default=DEFAULT_VOICES["uk"])
    parser.add_argument("--rate", type=str, default="-5%", help="edge-tts rate offset, e.g. '-5%' for crisp dictation clarity.")
    parser.add_argument("--concurrency", type=int, default=4, help="Max concurrent TTS requests.")
    parser.add_argument("--force", action="store_true", help="Regenerate even if cached audio exists.")
    parser.add_argument("--dry-run", action="store_true", help="Report planned files without calling edge-tts.")
    args = parser.parse_args()

    if not args.book and not args.all:
        print("Error: pass --book <book-id> or --all.", file=sys.stderr)
        sys.exit(1)

    targets = sorted(p for p in BOOKS_DIR.iterdir() if p.is_dir()) if args.all else [BOOKS_DIR / args.book]
    voices = {"us": args.us_voice, "uk": args.uk_voice}

    total_gen = 0
    total_skip = 0
    for book_dir in targets:
        if not (book_dir / "book.json").exists():
            print(f"Error: book.json not found in {book_dir}", file=sys.stderr)
            sys.exit(1)
        g, s = await process_book(
            book_dir,
            accents=args.accents,
            voices=voices,
            rate=args.rate,
            concurrency=args.concurrency,
            force=args.force,
            dry_run=args.dry_run,
        )
        total_gen += g
        total_skip += s

    print(f"Done: generated={total_gen}, skipped={total_skip}.")


if __name__ == "__main__":
    asyncio.run(async_main())
