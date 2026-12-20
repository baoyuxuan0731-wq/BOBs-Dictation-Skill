#!/usr/bin/env python3
"""Canonical lexicon ID (lexId) and shared global audio pool path helpers."""

from __future__ import annotations

import hashlib
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
AUDIO_POOL_DIR = DATA_DIR / "audio_pool"


def normalize_headword_for_lex(word: str, tts_text: str = "") -> str:
    """Return a clean canonical English string used to derive lexId."""
    raw = (tts_text or "").strip() or (word or "").strip()
    # If slash variants remain (e.g. 'cosy/cozy', 'normalise/-ize'), take primary form
    if "/" in raw:
        parts = [p.strip() for p in raw.split("/") if p.strip()]
        if parts:
            raw = parts[0]
    # Remove optional parenthetical suffixes like (s), (es), (ed), (sth.), (sb.)
    raw = re.sub(r"\([^)]*\)", " ", raw)
    raw = raw.replace("’", "'").replace("‘", "'").replace("‐", "-").replace("–", "-").replace("—", "-")
    raw = re.sub(r"\s+", " ", raw).strip()
    return raw


def make_lex_id(word: str, tts_text: str = "") -> str:
    """Generate a deterministic, cross-book, OS-safe canonical word ID (e.g. 'lex-ambition')."""
    base = normalize_headword_for_lex(word, tts_text).lower()
    # Strip possessive/contraction apostrophes cleanly so e.g. "o'clock" -> "o-clock"
    slug = re.sub(r"[^a-z0-9]+", "-", base).strip("-")
    if not slug:
        digest = hashlib.sha256((word or tts_text).encode("utf-8")).hexdigest()[:10]
        slug = f"w{digest}"
    # Keep filename length bounded safely for Windows paths
    if len(slug) > 64:
        digest = hashlib.sha256(slug.encode("utf-8")).hexdigest()[:8]
        slug = f"{slug[:55].rstrip('-')}-{digest}"
    return f"lex-{slug}"


def audio_pool_bucket(lex_id: str) -> str:
    """First-letter shard folder under data/audio_pool/{accent}/{bucket}/."""
    body = lex_id[4:] if lex_id.startswith("lex-") else lex_id
    first = body[0] if body else "_"
    return first if "a" <= first <= "z" else "_"


def audio_pool_rel_path(accent: str, lex_id: str) -> str:
    """Relative path from data/ root stored in book.json (e.g. 'audio_pool/us/a/lex-ambition.mp3')."""
    bucket = audio_pool_bucket(lex_id)
    return f"audio_pool/{accent}/{bucket}/{lex_id}.mp3"


def resolve_audio_file(book_dir: Path, rel_path: str) -> Path:
    """Resolve either shared 'audio_pool/...' or legacy book-local 'audio/...' path to disk Path."""
    if rel_path.startswith("audio_pool/"):
        return DATA_DIR / rel_path
    return book_dir / rel_path
