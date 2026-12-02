"""Serve web/ locally for testing, telling the browser never to cache, so every
reload runs the current files.  python scripts/dev_server.py [port] [folder]
(folder defaults to web/; pass another one to try, say, a build stamped as the
publishing workflow stamps it)."""

import functools
import http.server
import sys
from pathlib import Path

WEB = Path(__file__).resolve().parents[1] / 'web'


class NoCache(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8766
    folder = sys.argv[2] if len(sys.argv) > 2 else str(WEB)
    handler = functools.partial(NoCache, directory=folder)
    http.server.ThreadingHTTPServer(('127.0.0.1', port), handler).serve_forever()
