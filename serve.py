#!/usr/bin/env python3
"""Serve this folder for local development: python3 serve.py [port]

Same as `python3 -m http.server`, except that every response tells the
browser not to keep a copy. Without that, a browser decides for itself how
long a file stays fresh from how long ago it last changed, so after an
update it can go on using older copies of the modules that had been stable
for days next to the new main.js. The app then half works: buttons appear
and do nothing, menu entries go missing.

Only this computer can reach the server (it listens on 127.0.0.1).
"""

import http.server
import sys


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    with http.server.ThreadingHTTPServer(("127.0.0.1", port), NoCacheHandler) as server:
        print(f"Serving this folder at http://localhost:{port} (Ctrl+C to stop)")
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print()
