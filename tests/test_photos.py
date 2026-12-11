"""End-to-end tests for Photos over real HTTP, using a throw-away data folder."""

from __future__ import annotations

import json
import re
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import service as service_module  # noqa: E402
from config import STORAGE_LIMIT_BYTES, Config  # noqa: E402
from server import create_server  # noqa: E402

PNG = (b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + bytes(range(256))).ljust(512, b"\x00")
VIDEO = b"\x00\x00\x00\x18ftypmp42" + bytes(range(200)) * 20


class PhotosHTTPTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        cfg = Config(
            data_dir=root, db_path=root / "photos.db", upload_dir=root / "uploads",
            secret_key=b"test-secret-key-0123456789abcdef", host="127.0.0.1", port=0,
            smtp_host="", smtp_port=587, smtp_user="", smtp_password="", smtp_from="", smtp_use_tls=True,
        )
        self.httpd, self.service = create_server(cfg, host="127.0.0.1", port=0)
        self.base = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.upload_dir = cfg.upload_dir

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=3)
        self.tmp.cleanup()

    # ----- HTTP helpers -----
    def call(self, method, path, payload=None, token="", raw=None, headers=None):
        hdrs = {"Content-Type": "application/json"}
        if token:
            hdrs["Authorization"] = f"Bearer {token}"
        data = None
        if raw is not None:
            data = raw
            hdrs = {"Authorization": f"Bearer {token}"} if token else {}
        elif payload is not None:
            data = json.dumps(payload).encode("utf-8")
        hdrs.update(headers or {})
        req = urllib.request.Request(f"{self.base}{path}", data=data, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                body = resp.read()
                return resp.status, (json.loads(body) if body[:1] in (b"{", b"[") else body), resp.headers
        except urllib.error.HTTPError as exc:
            body = exc.read()
            try:
                parsed = json.loads(body)
            except ValueError:
                parsed = body
            return exc.code, parsed, exc.headers

    def signup(self, email="ana@example.com", name="Ana Rao", password="correct-horse"):
        status, res, _ = self.call("POST", "/api/auth/signup", {"full_name": name, "email": email, "password": password})
        self.assertEqual(status, 201, res)
        return res["token"], res["user"]

    def upload(self, token, name, data=PNG, taken_at="2026-06-01T10:00:00Z", expect=201):
        headers = {
            "X-File-Name": urllib.parse.quote(name),
            "X-Taken-At": taken_at,
            "Content-Type": "application/octet-stream",
            "Content-Length": str(len(data)),
        }
        status, res, _ = self.call("POST", "/api/media/upload", token=token, raw=data, headers=headers)
        self.assertEqual(status, expect, res)
        return res

    def library(self, token, view="photos", album_id=""):
        q = urllib.parse.urlencode({"view": view, "album_id": album_id, "limit": 500})
        status, res, _ = self.call("GET", f"/api/media?{q}", token=token)
        self.assertEqual(status, 200, res)
        return res["items"]

    def fetch_file(self, url_path):
        req = urllib.request.Request(f"{self.base}{url_path}")
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, resp.read(), resp.headers
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read(), exc.headers


class AccountTests(PhotosHTTPTestCase):
    def test_any_email_domain_can_create_an_account_and_sign_in(self) -> None:
        for email in ("someone@gmail.com", "work.name+tag@company.co.in", "x@localdomain.io"):
            token, user = self.signup(email=email)
            self.assertEqual(user["email"], email)
            status, res, _ = self.call("POST", "/api/auth/login", {"email": email.upper(), "password": "correct-horse"})
            self.assertEqual(status, 200)
            self.assertTrue(res["token"])

    def test_invalid_email_and_short_password_are_refused(self) -> None:
        status, res, _ = self.call("POST", "/api/auth/signup", {"full_name": "A B", "email": "not-an-email", "password": "correct-horse"})
        self.assertEqual(status, 400)
        status, res, _ = self.call("POST", "/api/auth/signup", {"full_name": "A B", "email": "a@b.com", "password": "short"})
        self.assertEqual(status, 400)
        self.assertIn("at least 8", res["error"])

    def test_duplicate_email_is_refused(self) -> None:
        self.signup()
        status, res, _ = self.call("POST", "/api/auth/signup", {"full_name": "Other", "email": "ANA@example.com", "password": "another-pass"})
        self.assertEqual(status, 400)
        self.assertIn("already exists", res["error"])

    def test_wrong_password_is_refused_without_saying_which_part_is_wrong(self) -> None:
        self.signup()
        status, res, _ = self.call("POST", "/api/auth/login", {"email": "ana@example.com", "password": "wrong-pass"})
        self.assertEqual(status, 401)
        self.assertEqual(res["error"], "Wrong email or password.")
        status, res, _ = self.call("POST", "/api/auth/login", {"email": "nobody@example.com", "password": "wrong-pass"})
        self.assertEqual(res["error"], "Wrong email or password.")

    def test_logout_ends_the_session(self) -> None:
        token, _ = self.signup()
        self.call("POST", "/api/auth/logout", {}, token=token)
        status, res, _ = self.call("GET", "/api/auth/me", token=token)
        self.assertFalse(res["authenticated"])
        status, _, _ = self.call("GET", "/api/media", token=token)
        self.assertEqual(status, 401)


class SignedOutTests(PhotosHTTPTestCase):
    """Without signing in nothing can be read, uploaded or changed."""

    def test_every_data_route_refuses_anonymous_requests(self) -> None:
        token, _ = self.signup()
        self.upload(token, "keep.jpg")
        checks = [
            ("GET", "/api/media", None), ("GET", "/api/storage", None), ("GET", "/api/albums", None),
            ("POST", "/api/media/action", {"ids": ["x"], "action": "trash"}),
            ("POST", "/api/media/empty-trash", {}),
            ("POST", "/api/albums", {"name": "Hacked"}),
            ("POST", "/api/albums/rename", {"album_id": "x", "name": "y"}),
            ("POST", "/api/albums/delete", {"album_id": "x"}),
        ]
        for method, path, payload in checks:
            status, _, _ = self.call(method, path, payload)
            self.assertEqual(status, 401, f"{method} {path} should need sign-in")
        status, _, _ = self.call("POST", "/api/media/upload", raw=PNG, headers={"X-File-Name": "a.jpg", "Content-Length": str(len(PNG))})
        self.assertEqual(status, 401)
        # Nothing was changed by the anonymous calls.
        self.assertEqual(len(self.library(token)), 1)
        status, _, _ = self.call("POST", "/api/media/action", {"ids": [self.library(token)[0]["id"]], "action": "trash"})
        self.assertEqual(status, 401)
        self.assertEqual(len(self.library(token)), 1)

    def test_photo_files_need_a_fresh_signed_link(self) -> None:
        token, _ = self.signup()
        item = self.upload(token, "p.jpg")["media"]
        status, body, _ = self.fetch_file(item["url"].split("?")[0])
        self.assertEqual(status, 401)
        status, body, _ = self.fetch_file(item["url"].replace("sig=", "sig=00"))
        self.assertEqual(status, 401)
        status, body, _ = self.fetch_file(item["url"])
        self.assertEqual(status, 200)
        self.assertEqual(body, PNG)


class PublicPageTests(PhotosHTTPTestCase):
    def test_the_sign_in_page_loads_without_an_account_but_shows_no_data(self) -> None:
        status, body, headers = self.fetch_file("/")
        self.assertEqual(status, 200)
        self.assertIn(b'id="authScreen"', body)
        self.assertIn("text/html", headers["Content-Type"])
        status, body, headers = self.fetch_file("/app.js?v=photos-1")
        self.assertEqual(status, 200)
        status, body, headers = self.fetch_file("/no-such-file.txt")
        self.assertEqual(status, 404)
        status, body, headers = self.fetch_file("/../server.py")
        self.assertNotEqual(status, 200)


class UploadAndLibraryTests(PhotosHTTPTestCase):
    def test_upload_list_storage_and_signed_file(self) -> None:
        token, _ = self.signup()
        res = self.upload(token, "beach.png", taken_at="2026-05-02T09:30:00+05:30")
        self.assertFalse(res["duplicate"])
        media = res["media"]
        self.assertEqual(media["kind"], "photo")
        self.assertEqual(media["taken_at"], "2026-05-02T04:00:00+00:00")
        items = self.library(token)
        self.assertEqual([i["filename"] for i in items], ["beach.png"])
        status, body, headers = self.fetch_file(media["url"])
        self.assertEqual(body, PNG)
        self.assertEqual(headers["Content-Type"], "image/png")
        status, _, headers = self.fetch_file(media["download_url"])
        self.assertIn("attachment", headers["Content-Disposition"])
        status, res, _ = self.call("GET", "/api/storage", token=token)
        self.assertEqual(res["used_bytes"], len(PNG))
        self.assertEqual(res["limit_bytes"], 1024 ** 4)
        self.assertEqual(res["photos"], 1)

    def test_storage_limit_is_one_terabyte(self) -> None:
        self.assertEqual(STORAGE_LIMIT_BYTES, 1024 ** 4)
        token, _ = self.signup()
        status, res, _ = self.call("GET", "/api/storage", token=token)
        self.assertEqual(res["limit_bytes"], 1024 ** 4)

    def test_duplicate_upload_is_detected_and_not_stored_twice(self) -> None:
        token, _ = self.signup()
        self.upload(token, "one.jpg")
        res = self.upload(token, "copy.jpg")
        self.assertTrue(res["duplicate"])
        self.assertEqual(len(self.library(token)), 1)
        self.assertEqual(len(list((self.upload_dir / "tmp").glob("*.part"))), 0)

    def test_unsupported_types_are_refused(self) -> None:
        token, _ = self.signup()
        res = self.upload(token, "script.html", data=b"<script>alert(1)</script>", expect=400)
        self.assertIn("not supported", res["error"])
        res = self.upload(token, "empty.jpg", data=b"", expect=400)
        self.assertIn("empty", res["error"])

    def test_storage_full_is_refused_before_the_file_is_stored(self) -> None:
        token, _ = self.signup()
        with patch.object(service_module, "STORAGE_LIMIT_BYTES", len(PNG) + 10):
            self.upload(token, "first.jpg")
            res = self.upload(token, "second.jpg", data=PNG[:-1] + b"Z", expect=413)
            self.assertIn("storage is full", res["error"])
        self.assertEqual(len(self.library(token)), 1)
        self.assertEqual(len(list((self.upload_dir / "tmp").glob("*.part"))), 0)

    def test_range_requests_work_for_video_seeking(self) -> None:
        token, _ = self.signup()
        media = self.upload(token, "clip.mp4", data=VIDEO)["media"]
        req = urllib.request.Request(f"{self.base}{media['url']}", headers={"Range": "bytes=10-19"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            self.assertEqual(resp.status, 206)
            self.assertEqual(resp.read(), VIDEO[10:20])
            self.assertEqual(resp.headers["Content-Range"], f"bytes 10-19/{len(VIDEO)}")
        req = urllib.request.Request(f"{self.base}{media['url']}", headers={"Range": "bytes=-5"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            self.assertEqual(resp.read(), VIDEO[-5:])


class OrganiseTests(PhotosHTTPTestCase):
    def test_favorites_trash_restore_and_delete_forever(self) -> None:
        token, _ = self.signup()
        a = self.upload(token, "a.jpg", data=PNG)["media"]
        b = self.upload(token, "b.jpg", data=PNG + b"b")["media"]
        self.call("POST", "/api/media/action", {"ids": [a["id"]], "action": "favorite"}, token=token)
        self.assertEqual([i["id"] for i in self.library(token, "favorites")], [a["id"]])

        self.call("POST", "/api/media/action", {"ids": [b["id"]], "action": "trash"}, token=token)
        self.assertEqual([i["id"] for i in self.library(token)], [a["id"]])
        self.assertEqual([i["id"] for i in self.library(token, "trash")], [b["id"]])

        # Trashed photos still count against storage until they are deleted forever.
        status, res, _ = self.call("GET", "/api/storage", token=token)
        self.assertEqual(res["used_bytes"], len(PNG) * 2 + 1)

        # Restoring brings it back to the library.
        self.call("POST", "/api/media/action", {"ids": [b["id"]], "action": "restore"}, token=token)
        self.assertEqual(len(self.library(token)), 2)

        # Delete forever: removed from the list, the storage total and the disk.
        self.call("POST", "/api/media/action", {"ids": [b["id"]], "action": "trash"}, token=token)
        status, res, _ = self.call("POST", "/api/media/action", {"ids": [b["id"]], "action": "delete"}, token=token)
        self.assertEqual(status, 200)
        self.assertEqual(self.library(token, "trash"), [])
        status, res, _ = self.call("GET", "/api/storage", token=token)
        self.assertEqual(res["used_bytes"], len(PNG))
        status, _, _ = self.fetch_file(b["url"])
        self.assertEqual(status, 404)

    def test_delete_forever_needs_the_item_in_trash_first(self) -> None:
        token, _ = self.signup()
        a = self.upload(token, "a.jpg")["media"]
        status, res, _ = self.call("POST", "/api/media/action", {"ids": [a["id"]], "action": "delete"}, token=token)
        self.assertEqual(status, 400)
        self.assertIn("trash", res["error"])

    def test_albums_add_remove_rename_and_delete_keeps_photos(self) -> None:
        token, _ = self.signup()
        a = self.upload(token, "a.jpg")["media"]
        b = self.upload(token, "b.jpg", data=PNG + b"b")["media"]
        status, res, _ = self.call("POST", "/api/albums", {"name": "Goa trip"}, token=token)
        self.assertEqual(status, 201)
        album_id = res["album"]["id"]
        self.call("POST", "/api/media/action", {"ids": [a["id"], b["id"]], "action": "album_add", "album_id": album_id}, token=token)
        self.assertEqual(len(self.library(token, "album", album_id)), 2)
        status, res, _ = self.call("GET", "/api/albums", token=token)
        self.assertEqual(res["albums"][0]["item_count"], 2)
        self.assertIsNotNone(res["albums"][0]["cover"])

        self.call("POST", "/api/media/action", {"ids": [b["id"]], "action": "album_remove", "album_id": album_id}, token=token)
        self.assertEqual(len(self.library(token, "album", album_id)), 1)

        status, _, _ = self.call("POST", "/api/albums/rename", {"album_id": album_id, "name": "Goa 2026"}, token=token)
        self.assertEqual(status, 200)
        status, res, _ = self.call("GET", "/api/albums", token=token)
        self.assertEqual(res["albums"][0]["name"], "Goa 2026")

        status, _, _ = self.call("POST", "/api/albums/delete", {"album_id": album_id}, token=token)
        self.assertEqual(status, 200)
        self.assertEqual(len(self.library(token)), 2)  # photos are kept

    def test_media_action_rejects_unknown_actions_and_empty_selection(self) -> None:
        token, _ = self.signup()
        status, _, _ = self.call("POST", "/api/media/action", {"ids": [], "action": "trash"}, token=token)
        self.assertEqual(status, 400)
        status, _, _ = self.call("POST", "/api/media/action", {"ids": ["x"], "action": "explode"}, token=token)
        self.assertEqual(status, 400)

    def test_empty_trash_removes_files_from_disk(self) -> None:
        token, _ = self.signup()
        a = self.upload(token, "a.jpg")["media"]
        self.call("POST", "/api/media/action", {"ids": [a["id"]], "action": "trash"}, token=token)
        status, res, _ = self.call("POST", "/api/media/empty-trash", {}, token=token)
        self.assertEqual(res["count"], 1)
        self.assertEqual(list(self.upload_dir.rglob("*.png")), [])


class IsolationTests(PhotosHTTPTestCase):
    def test_one_account_cannot_see_or_change_another_accounts_photos(self) -> None:
        ana, _ = self.signup("ana@example.com")
        ben, _ = self.signup("ben@example.org")
        photo = self.upload(ana, "private.jpg")["media"]
        self.assertEqual(self.library(ben), [])
        status, _, _ = self.call("POST", "/api/media/action", {"ids": [photo["id"]], "action": "trash"}, token=ben)
        self.assertEqual(status, 404)
        status, res, _ = self.call("POST", "/api/albums", {"name": "Mine"}, token=ben)
        album_id = res["album"]["id"]
        status, _, _ = self.call("POST", "/api/media/action", {"ids": [photo["id"]], "action": "album_add", "album_id": album_id}, token=ben)
        self.assertEqual(status, 404)
        status, _, _ = self.call("GET", f"/api/media?view=album&album_id={album_id}", token=ana)
        self.assertEqual(status, 404)
        self.assertEqual(len(self.library(ana)), 1)


class PasswordResetTests(PhotosHTTPTestCase):
    def _code_from_outbox(self, email):
        mails = self.service.db.list_emails(email)
        last = [m for m in mails if "reset code" in m["subject"]][-1]
        return re.search(r"\n\s+(\d{6})\n", last["body"]).group(1)

    def test_forgot_password_then_reset_signs_out_old_sessions(self) -> None:
        token, _ = self.signup()
        status, res, _ = self.call("POST", "/api/auth/forgot", {"email": "ana@example.com"})
        self.assertEqual(status, 200)
        self.assertTrue(res["sent"])
        self.assertEqual(res["delivery_mode"], "local_demo")
        code = res["demo_code"]
        self.assertRegex(code, r"^\d{6}$")
        self.assertEqual(self._code_from_outbox("ana@example.com"), code)

        status, res, _ = self.call("POST", "/api/auth/reset", {"email": "ana@example.com", "code": code, "new_password": "brand-new-pass"})
        self.assertEqual(status, 200)
        status, res, _ = self.call("POST", "/api/auth/login", {"email": "ana@example.com", "password": "correct-horse"})
        self.assertEqual(status, 401)
        status, res, _ = self.call("POST", "/api/auth/login", {"email": "ana@example.com", "password": "brand-new-pass"})
        self.assertEqual(status, 200)
        status, _, _ = self.call("GET", "/api/media", token=token)
        self.assertEqual(status, 401)  # old session ended

    def test_wrong_codes_are_counted_and_then_blocked(self) -> None:
        self.signup()
        _, res, _ = self.call("POST", "/api/auth/forgot", {"email": "ana@example.com"})
        real = res["demo_code"]
        wrong = "000000" if real != "000000" else "111111"
        for _ in range(4):
            status, res, _ = self.call("POST", "/api/auth/reset", {"email": "ana@example.com", "code": wrong, "new_password": "brand-new-pass"})
            self.assertEqual(status, 400)
        status, res, _ = self.call("POST", "/api/auth/reset", {"email": "ana@example.com", "code": wrong, "new_password": "brand-new-pass"})
        self.assertIn("Too many", res["error"])
        status, res, _ = self.call("POST", "/api/auth/reset", {"email": "ana@example.com", "code": real, "new_password": "brand-new-pass"})
        self.assertEqual(status, 400)  # code was burned

    def test_forgot_password_answers_the_same_for_unknown_emails(self) -> None:
        self.signup()
        _, known, _ = self.call("POST", "/api/auth/forgot", {"email": "ana@example.com"})
        status, unknown, _ = self.call("POST", "/api/auth/forgot", {"email": "ghost@example.com"})
        self.assertEqual(status, 200)
        self.assertEqual(set(known), set(unknown))
        self.assertEqual(known["message"], unknown["message"])
        self.assertEqual(unknown["sent"], True)
        status, res, _ = self.call("POST", "/api/auth/reset", {"email": "ghost@example.com", "code": unknown["demo_code"], "new_password": "brand-new-pass"})
        self.assertEqual(status, 400)  # a made-up code never works
        self.assertEqual(self.service.db.list_emails("ghost@example.com"), [])


if __name__ == "__main__":
    unittest.main()
