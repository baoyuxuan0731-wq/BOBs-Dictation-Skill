#!/usr/bin/env python3
"""Local preview server for BOBs-Dictation-Skill (maps / -> web/ and /data/ -> data/)."""

from __future__ import annotations

import argparse
import http.server
import posixpath
import socketserver
import urllib.parse
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT / "web"
DATA_DIR = ROOT / "data"


class DictationHandler(http.server.SimpleHTTPRequestHandler):
    def translate_path(self, path: str) -> str:
        parsed = urllib.parse.urlsplit(path).path
        clean = posixpath.normpath(urllib.parse.unquote(parsed))
        parts = [p for p in clean.split("/") if p]

        if parts and parts[0] == "data":
            target = DATA_DIR.joinpath(*parts[1:])
        else:
            target = WEB_DIR.joinpath(*parts) if parts else WEB_DIR / "index.html"
        return str(target)

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


def main() -> None:
    parser = argparse.ArgumentParser(description="Run local preview server for BOBs-Dictation-Skill.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()

    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer((args.host, args.port), DictationHandler) as httpd:
        print(f"BOBs-Dictation-Skill preview running at http://{args.host}:{args.port}/")
        print("Press Ctrl+C to stop.")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nStopped.")


if __name__ == "__main__":
    main()
