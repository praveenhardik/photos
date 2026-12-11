"""Business rules: accounts and sign-in, reset codes, 1 TB storage quota, uploads, albums and signed photo links."""

from __future__ import annotations

import hashlib
import hmac
import os
import re
import secrets
import smtplib
import time
import uuid
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage
from pathlib import Path
from typing import Any, BinaryIO

from config import (
    ALLOWED_TYPES,
    MAX_UPLOAD_BYTES,
    MIN_PASSWORD_LENGTH,
    OTP_MAX_ATTEMPTS,
    OTP_TTL,
    SESSION_TTL,
    SIGNED_URL_TTL_SECONDS,
    STORAGE_LIMIT_BYTES,
    Config,
)
from db import VIEWS, Database

EMAIL_RE = re.compile(r"^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$")


class AuthError(ValueError):
    status = 401


class NotFoundError(ValueError):
    status = 404


class QuotaError(ValueError):
    status = 413


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.isoformat()


class PhotosService:
    def __init__(self, db: Database, config: Config) -> None:
        self.db = db
        self.cfg = config
        self.upload_dir = config.upload_dir
        self.upload_dir.mkdir(parents=True, exist_ok=True)
        (self.upload_dir / "tmp").mkdir(exist_ok=True)

    # ================= helpers =================

    @staticmethod
    def _normalize_email(email: str) -> str:
        cleaned = str(email or "").strip().lower()
        if len(cleaned) > 254 or not EMAIL_RE.match(cleaned):
            raise ValueError("Enter a valid email address, for example name@example.com.")
        return cleaned

    @staticmethod
    def _hash_password(password: str) -> str:
        salt = secrets.token_hex(16)
        digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 200_000).hex()
        return f"{salt}${digest}"

    @staticmethod
    def _verify_password(password: str, stored: str) -> bool:
        if "$" not in stored:
            return False
        salt, expected = stored.split("$", 1)
        actual = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 200_000).hex()
        return hmac.compare_digest(actual, expected)

    @staticmethod
    def _check_password(password: str) -> str:
        pw = str(password or "")
        if len(pw) < MIN_PASSWORD_LENGTH:
            raise ValueError(f"Password must be at least {MIN_PASSWORD_LENGTH} characters long.")
        return pw

    @staticmethod
    def _public_user(row: dict[str, Any]) -> dict[str, Any]:
        return {"user_id": row["user_id"], "email": row["email"], "full_name": row["full_name"]}

    def _issue_session(self, user_id: str) -> str:
        token = secrets.token_urlsafe(40)
        self.db.create_session(token, user_id, _iso(_now() + SESSION_TTL))
        return token

    def current_user(self, token: str) -> dict[str, Any] | None:
        if not token:
            return None
        session = self.db.get_session(token)
        if not session:
            return None
        if _now() > datetime.fromisoformat(session["expires_at"]):
            self.db.delete_session(token)
            return None
        user = self.db.get_user_by_id(session["user_id"])
        return self._public_user(user) if user else None

    def require_user(self, token: str) -> dict[str, Any]:
        user = self.current_user(token)
        if not user:
            raise AuthError("Please sign in to use Photos.")
        return user

    # ================= accounts =================

    def signup(self, full_name: str, email: str, password: str) -> dict[str, Any]:
        name = re.sub(r"\s+", " ", str(full_name or "")).strip()
        if len(name) < 2:
            raise ValueError("Enter your name (at least 2 characters).")
        norm_email = self._normalize_email(email)
        pw = self._check_password(password)
        user_id = f"usr_{uuid.uuid4().hex[:12]}"
        self.db.create_user(user_id, norm_email, name, self._hash_password(pw), _iso(_now()))
        self._send_mail(norm_email, "Welcome to Photos",
                        f"Hi {name},\n\nYour Photos account is ready. You have 1 TB of storage.\n\n"
                        f"Sign in with {norm_email}. Your password is not included in this email.\n")
        token = self._issue_session(user_id)
        return {"token": token, "user": self._public_user(self.db.get_user_by_id(user_id))}

    def login(self, email: str, password: str) -> dict[str, Any]:
        norm_email = str(email or "").strip().lower()
        row = self.db.get_user_by_email(norm_email) if norm_email else None
        if not row or not self._verify_password(str(password or ""), row["password_hash"]):
            raise AuthError("Wrong email or password.")
        return {"token": self._issue_session(row["user_id"]), "user": self._public_user(row)}

    def logout(self, token: str) -> None:
        if token:
            self.db.delete_session(token)

    def forgot_password(self, email: str) -> dict[str, Any]:
        """Always answers the same way, so it cannot be used to find out which emails have accounts."""
        norm_email = str(email or "").strip().lower()
        if not EMAIL_RE.match(norm_email):
            raise ValueError("Enter a valid email address.")
        otp = f"{secrets.randbelow(1_000_000):06d}"
        user = self.db.get_user_by_email(norm_email)
        if user:
            self.db.save_otp(norm_email, self._otp_hash(norm_email, otp), _iso(_now() + OTP_TTL))
            self._send_mail(norm_email, "Photos password reset code",
                            f"Your code to reset your Photos password is:\n\n    {otp}\n\n"
                            "It is valid for 10 minutes. If you did not ask for this, ignore this email.\n")
        mode = "smtp" if self.cfg.smtp_configured else "local_demo"
        resp: dict[str, Any] = {
            "sent": True,
            "message": "If an account exists for this email, a 6-digit reset code has been sent.",
            "delivery_mode": mode,
            "expires_in_seconds": int(OTP_TTL.total_seconds()),
        }
        if mode == "local_demo":
            # Demo only: without SMTP the code is shown here. Set SMTP_* to stop this.
            resp["demo_code"] = otp
        return resp

    @staticmethod
    def _otp_hash(email: str, otp: str) -> str:
        return hashlib.sha256(f"reset:{email}:{otp}".encode("utf-8")).hexdigest()

    def reset_password(self, email: str, code: str, new_password: str) -> dict[str, Any]:
        norm_email = str(email or "").strip().lower()
        clean = re.sub(r"\s+", "", str(code or ""))
        if not re.match(r"^\d{6}$", clean):
            raise ValueError("Enter the 6-digit code from the email.")
        pw = self._check_password(new_password)
        rec = self.db.get_otp(norm_email)
        if not rec:
            raise ValueError("No active reset code for this email. Ask for a new code.")
        if _now() > datetime.fromisoformat(rec["expires_at"]):
            self.db.delete_otp(norm_email)
            raise ValueError("This code has expired. Ask for a new code.")
        if not hmac.compare_digest(rec["otp_hash"], self._otp_hash(norm_email, clean)):
            attempts = self.db.bump_otp_attempts(norm_email)
            if attempts >= OTP_MAX_ATTEMPTS:
                self.db.delete_otp(norm_email)
                raise ValueError("Too many wrong codes. Ask for a new code.")
            left = OTP_MAX_ATTEMPTS - attempts
            raise ValueError(f"Wrong code. {left} attempt{'s' if left != 1 else ''} left.")
        user = self.db.get_user_by_email(norm_email)
        if not user:
            raise ValueError("No active reset code for this email. Ask for a new code.")
        self.db.update_password(user["user_id"], self._hash_password(pw))
        self.db.delete_otp(norm_email)
        self.db.delete_sessions_for_user(user["user_id"])  # sign out everywhere after a reset
        return {"reset": True}

    # ================= mail =================

    def _send_mail(self, to_email: str, subject: str, body: str) -> str:
        mode = "local_demo"
        try:
            if self.cfg.smtp_configured:
                msg = EmailMessage()
                msg["Subject"] = subject
                msg["From"] = self.cfg.smtp_from or self.cfg.smtp_user
                msg["To"] = to_email
                msg.set_content(body)
                with smtplib.SMTP(self.cfg.smtp_host, self.cfg.smtp_port, timeout=10) as server:
                    if self.cfg.smtp_use_tls:
                        server.starttls()
                    server.login(self.cfg.smtp_user, self.cfg.smtp_password)
                    server.send_message(msg)
                mode = "smtp"
            else:
                print(f"[PHOTOS MAIL] To: {to_email}\nSubject: {subject}\n{body}", flush=True)
        except Exception as exc:  # never fail sign-up because mail failed
            print(f"[PHOTOS MAIL] Could not send '{subject}' to {to_email}: {exc}", flush=True)
            mode = "failed"
        self.db.record_email(to_email, subject, body, mode, _iso(_now()))
        return mode

    # ================= media: upload & storage =================

    def storage_summary(self, user: dict[str, Any]) -> dict[str, Any]:
        used = self.db.storage_used(user["user_id"])
        counts = self.db.media_counts(user["user_id"])
        return {
            "used_bytes": used,
            "limit_bytes": STORAGE_LIMIT_BYTES,
            "free_bytes": max(0, STORAGE_LIMIT_BYTES - used),
            "percent": round(min(100.0, used * 100.0 / STORAGE_LIMIT_BYTES), 4),
            "max_upload_bytes": MAX_UPLOAD_BYTES,
            **counts,
        }

    @staticmethod
    def _clean_filename(raw: str) -> str:
        name = os.path.basename(str(raw or "").replace("\\", "/")).strip()
        name = re.sub(r"[\x00-\x1f\x7f]", "", name)[:200]
        return name

    @staticmethod
    def _parse_taken_at(raw: str) -> str:
        if raw:
            try:
                dt = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                return _iso(dt.astimezone(timezone.utc))
            except ValueError:
                pass
        return _iso(_now())

    def upload(self, user: dict[str, Any], filename: str, taken_at: str, stream: BinaryIO, length: int) -> dict[str, Any]:
        """Store one photo or video. The body is streamed to disk and checked against the quota first."""
        name = self._clean_filename(filename)
        ext = Path(name).suffix.lower()
        if ext not in ALLOWED_TYPES:
            raise ValueError("This file type is not supported. Upload JPG, PNG, GIF, WEBP, HEIC, BMP, MP4, MOV, M4V or WEBM.")
        if length <= 0:
            raise ValueError("The file is empty.")
        if length > MAX_UPLOAD_BYTES:
            raise QuotaError("This file is larger than the per-file upload limit.")
        used = self.db.storage_used(user["user_id"])
        if used + length > STORAGE_LIMIT_BYTES:
            raise QuotaError("Your 1 TB storage is full. Delete or move photos out of the trash to free space.")

        kind, mime = ALLOWED_TYPES[ext]
        tmp = self.upload_dir / "tmp" / f"{uuid.uuid4().hex}.part"
        digest = hashlib.sha256()
        received = 0
        try:
            with open(tmp, "wb") as out:
                while received < length:
                    chunk = stream.read(min(1 << 20, length - received))
                    if not chunk:
                        break
                    out.write(chunk)
                    digest.update(chunk)
                    received += len(chunk)
            if received != length:
                raise ValueError("The upload was interrupted. Please try again.")
            sha = digest.hexdigest()
            existing = self.db.find_media_by_hash(user["user_id"], sha)
            if existing:
                return {"duplicate": True, "media": self.public_media(existing, user["user_id"])}
            dest_dir = self.upload_dir / user["user_id"]
            dest_dir.mkdir(parents=True, exist_ok=True)
            dest = dest_dir / f"{sha}{ext}"
            os.replace(tmp, dest)
        finally:
            if tmp.exists():
                tmp.unlink()

        media_id = f"med_{uuid.uuid4().hex[:14]}"
        row = {
            "media_id": media_id, "user_id": user["user_id"], "kind": kind, "filename": name,
            "mime": mime, "size": length, "sha256": sha, "storage_path": str(dest.relative_to(self.upload_dir)),
            "taken_at": self._parse_taken_at(taken_at), "uploaded_at": _iso(_now()),
            "favorite": 0, "trashed_at": None,
        }
        self.db.insert_media(row)
        return {"duplicate": False, "media": self.public_media(row, user["user_id"])}

    # ================= media: reading & signed links =================

    def _sign(self, media_id: str, exp: int) -> str:
        return hmac.new(self.cfg.secret_key, f"{media_id}|{exp}".encode("utf-8"), hashlib.sha256).hexdigest()

    def public_media(self, row: dict[str, Any], user_id: str) -> dict[str, Any]:
        exp = int(time.time()) + SIGNED_URL_TTL_SECONDS
        sig = self._sign(row["media_id"], exp)
        base = f"/api/media/{row['media_id']}/file?exp={exp}&sig={sig}"
        return {
            "id": row["media_id"],
            "filename": row["filename"],
            "kind": row["kind"],
            "mime": row["mime"],
            "size": row["size"],
            "taken_at": row["taken_at"],
            "uploaded_at": row["uploaded_at"],
            "favorite": bool(row["favorite"]),
            "trashed": row["trashed_at"] is not None,
            "trashed_at": row["trashed_at"],
            "url": base,
            "download_url": base + "&download=1",
        }

    def list_media(self, user: dict[str, Any], view: str, album_id: str, offset: int, limit: int) -> dict[str, Any]:
        if view not in VIEWS:
            raise ValueError("Unknown view.")
        if view == "album" and not self.db.get_album(user["user_id"], album_id):
            raise NotFoundError("Album not found.")
        offset = max(0, int(offset))
        limit = min(500, max(1, int(limit)))
        rows = self.db.list_media(user["user_id"], view, album_id, offset, limit)
        total = self.db.count_media(user["user_id"], view, album_id)
        return {
            "items": [self.public_media(r, user["user_id"]) for r in rows],
            "total": total, "offset": offset, "limit": limit,
        }

    def file_for_signed_request(self, media_id: str, exp: str, sig: str) -> dict[str, Any]:
        try:
            exp_i = int(exp)
        except (TypeError, ValueError):
            raise AuthError("This link is not valid.")
        if time.time() > exp_i or not hmac.compare_digest(self._sign(media_id, exp_i), str(sig or "")):
            raise AuthError("This link has expired. Reload the page to get a new one.")
        row = self.db.get_media(media_id)
        if not row:
            raise NotFoundError("Photo not found.")
        path = self.upload_dir / row["storage_path"]
        if not path.is_file():
            raise NotFoundError("The file is missing from storage.")
        return {"path": path, "mime": row["mime"], "size": row["size"], "filename": row["filename"]}

    # ================= media: changes =================

    MEDIA_ACTIONS = ("favorite", "unfavorite", "trash", "restore", "delete", "album_add", "album_remove")

    def media_action(self, user: dict[str, Any], ids: list[str], action: str, album_id: str = "") -> dict[str, Any]:
        uid = user["user_id"]
        if action not in self.MEDIA_ACTIONS:
            raise ValueError("Unknown action.")
        ids = list(dict.fromkeys(str(i) for i in ids if str(i).strip()))
        if not ids:
            raise ValueError("Select at least one photo or video.")
        if len(ids) > 1000:
            raise ValueError("Change at most 1000 items at a time.")
        rows = self.db.owned_media(uid, ids)
        if len(rows) != len(ids):
            raise NotFoundError("Some photos could not be found.")
        now = _iso(_now())
        if action == "favorite":
            self.db.set_media_fields(ids, favorite=1)
        elif action == "unfavorite":
            self.db.set_media_fields(ids, favorite=0)
        elif action == "trash":
            self.db.set_media_fields(ids, trashed_at=now)
        elif action == "restore":
            self.db.set_media_fields(ids, trashed_at=None)
        elif action == "delete":
            if not all(r["trashed_at"] for r in rows):
                raise ValueError("Move photos to the trash before deleting them forever.")
            self._delete_rows(rows)
        elif action in ("album_add", "album_remove"):
            album = self.db.get_album(uid, album_id)
            if not album:
                raise NotFoundError("Album not found.")
            if action == "album_add":
                if any(r["trashed_at"] for r in rows):
                    raise ValueError("Restore items from the trash before adding them to an album.")
                self.db.add_album_items(album_id, ids, now)
            else:
                self.db.remove_album_items(album_id, ids)
        return {"ok": True, "count": len(ids), "action": action}

    def _delete_rows(self, rows: list[dict[str, Any]]) -> None:
        ids = [r["media_id"] for r in rows]
        self.db.delete_media_rows(ids)
        for r in rows:
            if self.db.other_media_with_path(r["storage_path"]) == 0:
                try:
                    (self.upload_dir / r["storage_path"]).unlink()
                except FileNotFoundError:
                    pass

    def empty_trash(self, user: dict[str, Any]) -> dict[str, Any]:
        rows = self.db.list_media(user["user_id"], "trash", "", 0, 100000)
        if rows:
            self._delete_rows(rows)
        return {"ok": True, "count": len(rows)}

    # ================= albums =================

    def list_albums(self, user: dict[str, Any]) -> dict[str, Any]:
        rows = self.db.list_albums(user["user_id"])
        albums = []
        for r in rows:
            cover = None
            if r["cover_media_id"]:
                cover_row = self.db.get_media(r["cover_media_id"])
                cover = self.public_media(cover_row, user["user_id"]) if cover_row else None
            albums.append({"id": r["album_id"], "name": r["name"], "item_count": r["item_count"],
                           "created_at": r["created_at"], "cover": cover})
        return {"albums": albums}

    @staticmethod
    def _album_name(name: str) -> str:
        cleaned = re.sub(r"\s+", " ", str(name or "")).strip()
        if not cleaned:
            raise ValueError("Enter an album name.")
        if len(cleaned) > 80:
            raise ValueError("Album names can be at most 80 characters.")
        return cleaned

    def create_album(self, user: dict[str, Any], name: str) -> dict[str, Any]:
        album_id = f"alb_{uuid.uuid4().hex[:12]}"
        clean = self._album_name(name)
        self.db.create_album(album_id, user["user_id"], clean, _iso(_now()))
        return {"album": {"id": album_id, "name": clean, "item_count": 0, "cover": None}}

    def rename_album(self, user: dict[str, Any], album_id: str, name: str) -> dict[str, Any]:
        if not self.db.get_album(user["user_id"], album_id):
            raise NotFoundError("Album not found.")
        clean = self._album_name(name)
        self.db.rename_album(album_id, clean)
        return {"ok": True, "name": clean}

    def delete_album(self, user: dict[str, Any], album_id: str) -> dict[str, Any]:
        if not self.db.get_album(user["user_id"], album_id):
            raise NotFoundError("Album not found.")
        self.db.delete_album(album_id)  # the photos themselves are kept
        return {"ok": True}
