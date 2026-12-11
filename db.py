"""SQLite storage: accounts, sessions, reset codes, media, albums and the email outbox."""

from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    user_id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    full_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reset_otps (
    email TEXT PRIMARY KEY,
    otp_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS media (
    media_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    storage_path TEXT NOT NULL,
    taken_at TEXT NOT NULL,
    uploaded_at TEXT NOT NULL,
    favorite INTEGER NOT NULL DEFAULT 0,
    trashed_at TEXT,
    UNIQUE (user_id, sha256)
);
CREATE INDEX IF NOT EXISTS idx_media_user_taken ON media (user_id, taken_at);
CREATE TABLE IF NOT EXISTS albums (
    album_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS album_items (
    album_id TEXT NOT NULL,
    media_id TEXT NOT NULL,
    added_at TEXT NOT NULL,
    PRIMARY KEY (album_id, media_id)
);
CREATE TABLE IF NOT EXISTS email_outbox (
    email_id INTEGER PRIMARY KEY AUTOINCREMENT,
    to_email TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    delivery_mode TEXT NOT NULL,
    created_at TEXT NOT NULL
);
"""

VIEWS = ("photos", "favorites", "trash", "album")


class Database:
    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as conn:
            conn.executescript(SCHEMA)

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.path, timeout=10)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        try:
            yield conn
            conn.commit()
        finally:
            conn.close()

    def _one(self, sql: str, args: tuple = ()) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute(sql, args).fetchone()
        return dict(row) if row else None

    def _all(self, sql: str, args: tuple = ()) -> list[dict[str, Any]]:
        with self._connect() as conn:
            return [dict(r) for r in conn.execute(sql, args).fetchall()]

    def _run(self, sql: str, args: tuple = ()) -> int:
        with self._connect() as conn:
            return conn.execute(sql, args).rowcount

    # ---------- users & sessions ----------

    def create_user(self, user_id: str, email: str, full_name: str, password_hash: str, created_at: str) -> None:
        with self._connect() as conn:
            if conn.execute("SELECT 1 FROM users WHERE email = ?", (email,)).fetchone():
                raise ValueError("An account with this email already exists. Sign in instead.")
            conn.execute(
                "INSERT INTO users (user_id, email, full_name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)",
                (user_id, email, full_name, password_hash, created_at),
            )

    def get_user_by_email(self, email: str) -> dict[str, Any] | None:
        return self._one("SELECT * FROM users WHERE email = ? COLLATE NOCASE", (email,))

    def get_user_by_id(self, user_id: str) -> dict[str, Any] | None:
        return self._one("SELECT * FROM users WHERE user_id = ?", (user_id,))

    def update_password(self, user_id: str, password_hash: str) -> None:
        self._run("UPDATE users SET password_hash = ? WHERE user_id = ?", (password_hash, user_id))

    def create_session(self, token: str, user_id: str, expires_at: str) -> None:
        self._run("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)", (token, user_id, expires_at))

    def get_session(self, token: str) -> dict[str, Any] | None:
        return self._one("SELECT * FROM sessions WHERE token = ?", (token,))

    def delete_session(self, token: str) -> None:
        self._run("DELETE FROM sessions WHERE token = ?", (token,))

    def delete_sessions_for_user(self, user_id: str) -> None:
        self._run("DELETE FROM sessions WHERE user_id = ?", (user_id,))

    # ---------- reset codes ----------

    def save_otp(self, email: str, otp_hash: str, expires_at: str) -> None:
        self._run(
            """INSERT INTO reset_otps (email, otp_hash, expires_at, attempts) VALUES (?, ?, ?, 0)
               ON CONFLICT(email) DO UPDATE SET otp_hash = excluded.otp_hash,
               expires_at = excluded.expires_at, attempts = 0""",
            (email, otp_hash, expires_at),
        )

    def get_otp(self, email: str) -> dict[str, Any] | None:
        return self._one("SELECT * FROM reset_otps WHERE email = ?", (email,))

    def bump_otp_attempts(self, email: str) -> int:
        with self._connect() as conn:
            conn.execute("UPDATE reset_otps SET attempts = attempts + 1 WHERE email = ?", (email,))
            row = conn.execute("SELECT attempts FROM reset_otps WHERE email = ?", (email,)).fetchone()
        return int(row["attempts"]) if row else 0

    def delete_otp(self, email: str) -> None:
        self._run("DELETE FROM reset_otps WHERE email = ?", (email,))

    # ---------- media ----------

    def insert_media(self, row: dict[str, Any]) -> None:
        cols = ", ".join(row)
        marks = ", ".join("?" for _ in row)
        self._run(f"INSERT INTO media ({cols}) VALUES ({marks})", tuple(row.values()))

    def storage_used(self, user_id: str) -> int:
        row = self._one("SELECT COALESCE(SUM(size), 0) AS used FROM media WHERE user_id = ?", (user_id,))
        return int(row["used"]) if row else 0

    def media_counts(self, user_id: str) -> dict[str, int]:
        row = self._one(
            """SELECT
                 SUM(CASE WHEN trashed_at IS NULL AND kind = 'photo' THEN 1 ELSE 0 END) AS photos,
                 SUM(CASE WHEN trashed_at IS NULL AND kind = 'video' THEN 1 ELSE 0 END) AS videos,
                 SUM(CASE WHEN trashed_at IS NOT NULL THEN 1 ELSE 0 END) AS trashed
               FROM media WHERE user_id = ?""",
            (user_id,),
        ) or {}
        return {k: int(row.get(k) or 0) for k in ("photos", "videos", "trashed")}

    def find_media_by_hash(self, user_id: str, sha256: str) -> dict[str, Any] | None:
        return self._one("SELECT * FROM media WHERE user_id = ? AND sha256 = ?", (user_id, sha256))

    def get_media(self, media_id: str) -> dict[str, Any] | None:
        return self._one("SELECT * FROM media WHERE media_id = ?", (media_id,))

    def owned_media(self, user_id: str, media_ids: list[str]) -> list[dict[str, Any]]:
        marks = ",".join("?" for _ in media_ids)
        return self._all(
            f"SELECT * FROM media WHERE user_id = ? AND media_id IN ({marks})", (user_id, *media_ids)
        )

    def _media_where(self, user_id: str, view: str, album_id: str) -> tuple[str, tuple]:
        if view == "trash":
            return "m.user_id = ? AND m.trashed_at IS NOT NULL", (user_id,)
        if view == "favorites":
            return "m.user_id = ? AND m.trashed_at IS NULL AND m.favorite = 1", (user_id,)
        if view == "album":
            return ("m.user_id = ? AND m.trashed_at IS NULL AND m.media_id IN "
                    "(SELECT media_id FROM album_items WHERE album_id = ?)"), (user_id, album_id)
        return "m.user_id = ? AND m.trashed_at IS NULL", (user_id,)

    def list_media(self, user_id: str, view: str, album_id: str, offset: int, limit: int) -> list[dict[str, Any]]:
        where, args = self._media_where(user_id, view, album_id)
        return self._all(
            f"SELECT m.* FROM media m WHERE {where} ORDER BY m.taken_at DESC, m.media_id LIMIT ? OFFSET ?",
            (*args, limit, offset),
        )

    def count_media(self, user_id: str, view: str, album_id: str) -> int:
        where, args = self._media_where(user_id, view, album_id)
        row = self._one(f"SELECT COUNT(*) AS n FROM media m WHERE {where}", args)
        return int(row["n"]) if row else 0

    def set_media_fields(self, media_ids: list[str], **fields: Any) -> None:
        assignments = ", ".join(f"{k} = ?" for k in fields)
        marks = ",".join("?" for _ in media_ids)
        with self._connect() as conn:
            conn.execute(
                f"UPDATE media SET {assignments} WHERE media_id IN ({marks})",
                (*fields.values(), *media_ids),
            )

    def delete_media_rows(self, media_ids: list[str]) -> None:
        marks = ",".join("?" for _ in media_ids)
        with self._connect() as conn:
            conn.execute(f"DELETE FROM album_items WHERE media_id IN ({marks})", media_ids)
            conn.execute(f"DELETE FROM media WHERE media_id IN ({marks})", media_ids)

    def other_media_with_path(self, storage_path: str) -> int:
        row = self._one("SELECT COUNT(*) AS n FROM media WHERE storage_path = ?", (storage_path,))
        return int(row["n"]) if row else 0

    # ---------- albums ----------

    def create_album(self, album_id: str, user_id: str, name: str, created_at: str) -> None:
        self._run(
            "INSERT INTO albums (album_id, user_id, name, created_at) VALUES (?, ?, ?, ?)",
            (album_id, user_id, name, created_at),
        )

    def get_album(self, user_id: str, album_id: str) -> dict[str, Any] | None:
        return self._one("SELECT * FROM albums WHERE album_id = ? AND user_id = ?", (album_id, user_id))

    def list_albums(self, user_id: str) -> list[dict[str, Any]]:
        return self._all(
            """SELECT a.album_id, a.name, a.created_at,
                      (SELECT COUNT(*) FROM album_items ai JOIN media m ON m.media_id = ai.media_id
                        WHERE ai.album_id = a.album_id AND m.trashed_at IS NULL) AS item_count,
                      (SELECT ai.media_id FROM album_items ai JOIN media m ON m.media_id = ai.media_id
                        WHERE ai.album_id = a.album_id AND m.trashed_at IS NULL
                        ORDER BY m.taken_at DESC LIMIT 1) AS cover_media_id
               FROM albums a WHERE a.user_id = ? ORDER BY a.created_at DESC""",
            (user_id,),
        )

    def rename_album(self, album_id: str, name: str) -> None:
        self._run("UPDATE albums SET name = ? WHERE album_id = ?", (name, album_id))

    def delete_album(self, album_id: str) -> None:
        with self._connect() as conn:
            conn.execute("DELETE FROM album_items WHERE album_id = ?", (album_id,))
            conn.execute("DELETE FROM albums WHERE album_id = ?", (album_id,))

    def add_album_items(self, album_id: str, media_ids: list[str], added_at: str) -> None:
        with self._connect() as conn:
            conn.executemany(
                "INSERT OR IGNORE INTO album_items (album_id, media_id, added_at) VALUES (?, ?, ?)",
                [(album_id, m, added_at) for m in media_ids],
            )

    def remove_album_items(self, album_id: str, media_ids: list[str]) -> None:
        marks = ",".join("?" for _ in media_ids)
        self._run(f"DELETE FROM album_items WHERE album_id = ? AND media_id IN ({marks})", (album_id, *media_ids))

    def album_contains(self, album_id: str, media_id: str) -> bool:
        return self._one("SELECT 1 AS x FROM album_items WHERE album_id = ? AND media_id = ?", (album_id, media_id)) is not None

    # ---------- outgoing mail ----------

    def record_email(self, to_email: str, subject: str, body: str, delivery_mode: str, created_at: str) -> None:
        self._run(
            "INSERT INTO email_outbox (to_email, subject, body, delivery_mode, created_at) VALUES (?, ?, ?, ?, ?)",
            (to_email, subject, body, delivery_mode, created_at),
        )

    def list_emails(self, to_email: str) -> list[dict[str, Any]]:
        return self._all("SELECT * FROM email_outbox WHERE to_email = ? COLLATE NOCASE ORDER BY email_id", (to_email,))
