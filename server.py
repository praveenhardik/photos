"""HTTP server for Photos. Standard library only.

Every data route needs a signed-in user (Bearer token). Photo files are served only with a
short-lived signed link that the server gives to signed-in users.
"""

from __future__ import annotations

import json
import mimetypes
import re
import sys
import urllib.parse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from config import STATIC_DIR, Config, load_config
from db import Database
from service import AuthError, NotFoundError, PhotosService, QuotaError

MAX_JSON_BYTES = 256 * 1024


def make_handler(service: PhotosService, static_dir: Path = STATIC_DIR) -> type[BaseHTTPRequestHandler]:
    static_root = static_dir.resolve()

    class Handler(BaseHTTPRequestHandler):
        server_version = "INPANDPhotos/1.0"

        def log_message(self, format: str, *args: Any) -> None:  # keep the terminal quiet
            if "/api/media/" in self.path and " 200 " not in format:
                return
            sys.stderr.write("[photos] " + (format % args) + "\n")

        # ---------- helpers ----------

        def _token(self) -> str:
            auth = self.headers.get("Authorization", "")
            return auth[7:].strip() if auth.lower().startswith("bearer ") else ""

        def _json(self, payload: Any, status: int = HTTPStatus.OK) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(body)

        def _error(self, message: str, status: int) -> None:
            if status >= 400:
                self.close_connection = True  # request body may not have been read
            self._json({"error": message}, status)

        def _read_json(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_JSON_BYTES:
                raise ValueError("Request is too large.")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            data = json.loads(raw.decode("utf-8") or "{}")
            if not isinstance(data, dict):
                raise ValueError("Send a JSON object.")
            return data

        def _handle_error(self, exc: Exception) -> None:
            if isinstance(exc, AuthError | NotFoundError | QuotaError):
                self._error(str(exc), exc.status)
            elif isinstance(exc, json.JSONDecodeError):
                self._error("Invalid JSON.", 400)
            elif isinstance(exc, ValueError):
                self._error(str(exc), 400)
            else:  # pragma: no cover - defensive
                self._error(f"Server error: {exc}", 500)

        # ---------- GET ----------

        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            q = {k: v[0] for k, v in urllib.parse.parse_qs(parsed.query).items()}
            try:
                if path == "/api/health":
                    return self._json({"status": "ok", "app": "photos"})
                if path == "/api/auth/me":
                    user = service.current_user(self._token())
                    return self._json({"authenticated": user is not None, "user": user})
                m = re.match(r"^/api/media/([A-Za-z0-9_]+)/file$", path)
                if m:
                    return self._serve_file(m.group(1), q)

                if not path.startswith("/api/"):
                    return self._serve_static(path)  # the page itself is public; it holds no data

                user = service.require_user(self._token())
                if path == "/api/storage":
                    return self._json(service.storage_summary(user))
                if path == "/api/media":
                    return self._json(service.list_media(
                        user, q.get("view", "photos"), q.get("album_id", ""),
                        int(q.get("offset", 0) or 0), int(q.get("limit", 200) or 200)))
                if path == "/api/albums":
                    return self._json(service.list_albums(user))
                return self._error("Not found.", 404)
            except Exception as exc:
                self._handle_error(exc)

        def _serve_file(self, media_id: str, q: dict[str, str]) -> None:
            info = service.file_for_signed_request(media_id, q.get("exp", ""), q.get("sig", ""))
            self._send_file(info["path"], info["mime"], info["size"], info["filename"], q.get("download") == "1")

        def _send_file(self, path: Path, mime: str, size: int, filename: str, download: bool) -> None:
            start, end, status = 0, size - 1, HTTPStatus.OK
            rng = self.headers.get("Range", "")
            if rng.startswith("bytes="):
                m = re.match(r"^bytes=(\d*)-(\d*)$", rng.strip())
                if m and (m.group(1) or m.group(2)):
                    if m.group(1):
                        start = int(m.group(1))
                        end = int(m.group(2)) if m.group(2) else size - 1
                    else:  # suffix range: last N bytes
                        start = max(0, size - int(m.group(2)))
                    end = min(end, size - 1)
                    if start > end or start >= size:
                        self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                        self.send_header("Content-Range", f"bytes */{size}")
                        self.end_headers()
                        return
                    status = HTTPStatus.PARTIAL_CONTENT
            length = end - start + 1
            disposition = "attachment" if download else "inline"
            self.send_response(status)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(length))
            self.send_header("Accept-Ranges", "bytes")
            if status == HTTPStatus.PARTIAL_CONTENT:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.send_header("Content-Disposition", f"{disposition}; filename*=UTF-8''{urllib.parse.quote(filename)}")
            self.send_header("Cache-Control", "private, max-age=600")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            with open(path, "rb") as f:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = f.read(min(1 << 20, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)

        def _serve_static(self, url_path: str) -> None:
            rel = "index.html" if url_path in ("/", "") else url_path.lstrip("/")
            candidate = (static_root / rel).resolve()
            if not str(candidate).startswith(str(static_root)) or not candidate.is_file():
                self.send_error(HTTPStatus.NOT_FOUND, "Not found")
                return
            ctype = mimetypes.guess_type(str(candidate))[0] or "application/octet-stream"
            data = candidate.read_bytes()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", f"{ctype}; charset=utf-8" if ctype.startswith("text/") or ctype.endswith("javascript") else ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-cache")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(data)

        # ---------- POST ----------

        def do_POST(self) -> None:
            path = urllib.parse.urlparse(self.path).path
            try:
                if path == "/api/media/upload":
                    return self._upload()
                body = self._read_json()
                if path == "/api/auth/signup":
                    return self._json(service.signup(body.get("full_name", ""), body.get("email", ""), body.get("password", "")), HTTPStatus.CREATED)
                if path == "/api/auth/login":
                    return self._json(service.login(body.get("email", ""), body.get("password", "")))
                if path == "/api/auth/logout":
                    service.logout(self._token())
                    return self._json({"ok": True})
                if path == "/api/auth/forgot":
                    return self._json(service.forgot_password(body.get("email", "")))
                if path == "/api/auth/reset":
                    return self._json(service.reset_password(body.get("email", ""), body.get("code", ""), body.get("new_password", "")))

                user = service.require_user(self._token())
                if path == "/api/media/action":
                    ids = body.get("ids") or []
                    if not isinstance(ids, list):
                        raise ValueError("ids must be a list.")
                    return self._json(service.media_action(user, ids, str(body.get("action", "")), str(body.get("album_id", ""))))
                if path == "/api/media/empty-trash":
                    return self._json(service.empty_trash(user))
                if path == "/api/albums":
                    return self._json(service.create_album(user, body.get("name", "")), HTTPStatus.CREATED)
                if path == "/api/albums/rename":
                    return self._json(service.rename_album(user, str(body.get("album_id", "")), body.get("name", "")))
                if path == "/api/albums/delete":
                    return self._json(service.delete_album(user, str(body.get("album_id", ""))))
                self._error("Not found.", 404)
            except Exception as exc:
                self._handle_error(exc)

        def _upload(self) -> None:
            user = service.require_user(self._token())  # checked before the body is read
            length = int(self.headers.get("Content-Length") or 0)
            filename = urllib.parse.unquote(self.headers.get("X-File-Name", ""))
            taken_at = self.headers.get("X-Taken-At", "")
            result = service.upload(user, filename, taken_at, self.rfile, length)
            self._json(result, HTTPStatus.CREATED)

    return Handler


def create_server(cfg: Config | None = None, host: str | None = None, port: int | None = None):
    cfg = cfg or load_config()
    db = Database(cfg.db_path)
    service = PhotosService(db, cfg)
    httpd = ThreadingHTTPServer((host or cfg.host, cfg.port if port is None else port), make_handler(service))
    httpd.daemon_threads = True
    return httpd, service


def main() -> None:
    cfg = load_config()
    httpd, _ = create_server(cfg)
    url = f"http://{cfg.host}:{httpd.server_address[1]}"
    print(f"Photos running at {url}")
    if not cfg.smtp_configured:
        print("SMTP is not set: reset codes are shown on this terminal and in the page (demo mode).")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
