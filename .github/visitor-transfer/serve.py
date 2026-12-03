"""Serve the release header policy and gzip text on CI loopback."""

from functools import lru_cache
import gzip
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys
from urllib.parse import unquote, urlsplit


ROOT = Path(sys.argv[1]).resolve(strict=True)
headers = (ROOT / "_headers").read_text().splitlines()
assert headers[0] == "/*"
RELEASE_HEADERS = [line.strip().split(": ", 1) for line in headers[1:]]
assert dict(RELEASE_HEADERS)["Cache-Control"] == "no-store, max-age=0"
MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".part": "application/octet-stream",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
}
PROBES = {
    "/__measure/timing-small": b"x",
    "/__measure/timing-large": b"x" * 262144,
    "/__measure/cache": b"cache validation",
    "/__measure/revalidate": b"validator check",
}


@lru_cache(maxsize=64)
def read_asset(path, compress):
    body = path.read_bytes()
    return gzip.compress(body, compresslevel=6, mtime=0) if compress else body


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def do_GET(self):
        route = unquote(urlsplit(self.path).path)
        if route in PROBES:
            cacheable = route == "/__measure/cache"
            revalidate = route == "/__measure/revalidate"
            status = 304 if revalidate and self.headers.get("If-None-Match") == '"probe"' else 200
            body = PROBES[route] if status == 200 else b""
            self.send_response(status)
            self.send_header("Content-Type", "text/plain")
            cache = "public, max-age=3600" if cacheable else "no-cache" if revalidate else "no-store"
            self.send_header("Cache-Control", cache)
            if revalidate:
                self.send_header("ETag", '"probe"')
            if status == 200:
                self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        path = (ROOT / route.lstrip("/")).resolve()
        if route.endswith("/"):
            path /= "index.html"
        if not path.is_relative_to(ROOT) or not path.is_file() or path.suffix not in MIME:
            self.send_error(404)
            return
        compressible = path.suffix != ".woff2"
        compress = compressible and "gzip" in self.headers.get("Accept-Encoding", "").split(", ")
        body = read_asset(path, compress)
        self.send_response(200)
        for key, value in RELEASE_HEADERS:
            self.send_header(key, value)
        self.send_header("Content-Type", MIME[path.suffix])
        if compressible:
            self.send_header("Vary", "Accept-Encoding")
        if compress:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


with ThreadingHTTPServer(("127.0.0.1", 8878), Handler) as server:
    server.serve_forever()
