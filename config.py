"""Settings for the Photos app. Everything can be overridden with environment variables."""

from __future__ import annotations

import os
import secrets
from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"

# 1 TB per account (1 TB = 1024^4 bytes).
STORAGE_LIMIT_BYTES = int(os.environ.get("PHOTOS_STORAGE_LIMIT_BYTES", 1024 ** 4))
# Largest single file that may be uploaded.
MAX_UPLOAD_BYTES = int(os.environ.get("PHOTOS_MAX_UPLOAD_BYTES", 8 * 1024 ** 3))

SESSION_TTL = timedelta(days=30)
OTP_TTL = timedelta(minutes=10)
OTP_MAX_ATTEMPTS = 5
SIGNED_URL_TTL_SECONDS = 15 * 60
MIN_PASSWORD_LENGTH = 8

# Extension -> (kind, MIME type). Only these file types are accepted.
ALLOWED_TYPES: dict[str, tuple[str, str]] = {
    ".jpg": ("photo", "image/jpeg"),
    ".jpeg": ("photo", "image/jpeg"),
    ".png": ("photo", "image/png"),
    ".gif": ("photo", "image/gif"),
    ".webp": ("photo", "image/webp"),
    ".heic": ("photo", "image/heic"),
    ".bmp": ("photo", "image/bmp"),
    ".mp4": ("video", "video/mp4"),
    ".m4v": ("video", "video/mp4"),
    ".mov": ("video", "video/quicktime"),
    ".webm": ("video", "video/webm"),
}


@dataclass(frozen=True)
class Config:
    data_dir: Path
    db_path: Path
    upload_dir: Path
    secret_key: bytes
    host: str
    port: int
    smtp_host: str
    smtp_port: int
    smtp_user: str
    smtp_password: str
    smtp_from: str
    smtp_use_tls: bool

    @property
    def smtp_configured(self) -> bool:
        return bool(self.smtp_host and self.smtp_user and self.smtp_password)


def load_config() -> Config:
    data_dir = Path(os.environ.get("PHOTOS_DATA_DIR", BASE_DIR / "data"))
    data_dir.mkdir(parents=True, exist_ok=True)
    key_file = data_dir / "secret.key"
    if os.environ.get("PHOTOS_SECRET_KEY"):
        secret = os.environ["PHOTOS_SECRET_KEY"].encode("utf-8")
    elif key_file.exists():
        secret = key_file.read_bytes()
    else:
        secret = secrets.token_bytes(32)
        key_file.write_bytes(secret)
    return Config(
        data_dir=data_dir,
        db_path=Path(os.environ.get("PHOTOS_DB", data_dir / "photos.db")),
        upload_dir=data_dir / "uploads",
        secret_key=secret,
        host=os.environ.get("PHOTOS_HOST", "127.0.0.1"),
        port=int(os.environ.get("PHOTOS_PORT", "8000")),
        smtp_host=os.environ.get("SMTP_HOST", ""),
        smtp_port=int(os.environ.get("SMTP_PORT", "587")),
        smtp_user=os.environ.get("SMTP_USER", ""),
        smtp_password=os.environ.get("SMTP_PASSWORD", ""),
        smtp_from=os.environ.get("SMTP_FROM", ""),
        smtp_use_tls=os.environ.get("SMTP_USE_TLS", "1").lower() in {"1", "true", "yes"},
    )
