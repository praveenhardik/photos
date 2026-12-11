"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { HttpError } = require("./errors");

const SCHEMA = `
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
CREATE TABLE IF NOT EXISTS signup_otps (
    email TEXT PRIMARY KEY,
    otp_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS login_otps (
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
`;

const VIEWS = ["photos", "favorites", "trash", "album"];
const MEDIA_FIELDS = new Set(["favorite", "trashed_at"]);

// "?,?,?" for a list of n values.
const marks = (n) => Array.from({ length: n }, () => "?").join(",");

/** SQLite storage (uses Node's built-in node:sqlite, so there is nothing to compile). */
class Database {
  constructor(file) {
    this.path = path.resolve(file);
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    this.conn = new DatabaseSync(this.path);
    this.conn.exec("PRAGMA journal_mode = WAL");
    this.conn.exec("PRAGMA foreign_keys = ON");
    this.conn.exec("PRAGMA busy_timeout = 10000");
    this.conn.exec(SCHEMA);
  }

  close() {
    this.conn.close();
  }

  one(sql, args = []) {
    return this.conn.prepare(sql).get(...args) ?? null;
  }

  all(sql, args = []) {
    return this.conn.prepare(sql).all(...args);
  }

  run(sql, args = []) {
    return this.conn.prepare(sql).run(...args).changes;
  }

  tx(fn) {
    this.conn.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.conn.exec("COMMIT");
      return result;
    } catch (err) {
      this.conn.exec("ROLLBACK");
      throw err;
    }
  }

  // ---------- users & sessions ----------

  createUser(userId, email, fullName, passwordHash, createdAt) {
    if (this.getUserByEmail(email)) {
      throw new HttpError("An account with this email already exists. Sign in instead.", 400);
    }
    this.run(
      "INSERT INTO users (user_id, email, full_name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)",
      [userId, email, fullName, passwordHash, createdAt],
    );
  }

  getUserByEmail(email) {
    return this.one("SELECT * FROM users WHERE email = ? COLLATE NOCASE", [email]);
  }

  getUserById(userId) {
    return this.one("SELECT * FROM users WHERE user_id = ?", [userId]);
  }

  updatePassword(userId, passwordHash) {
    this.run("UPDATE users SET password_hash = ? WHERE user_id = ?", [passwordHash, userId]);
  }

  createSession(token, userId, expiresAt) {
    this.run("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)", [token, userId, expiresAt]);
  }

  getSession(token) {
    return this.one("SELECT * FROM sessions WHERE token = ?", [token]);
  }

  deleteSession(token) {
    this.run("DELETE FROM sessions WHERE token = ?", [token]);
  }

  deleteSessionsForUser(userId) {
    this.run("DELETE FROM sessions WHERE user_id = ?", [userId]);
  }

  allUserMedia(userId) {
    return this.all("SELECT * FROM media WHERE user_id = ?", [userId]);
  }

  deleteUserAccount(userId, email) {
    const normEmail = String(email ?? "").trim().toLowerCase();
    this.tx(() => {
      this.run("DELETE FROM album_items WHERE album_id IN (SELECT album_id FROM albums WHERE user_id = ?)", [userId]);
      this.run("DELETE FROM albums WHERE user_id = ?", [userId]);
      this.run("DELETE FROM media WHERE user_id = ?", [userId]);
      this.run("DELETE FROM sessions WHERE user_id = ?", [userId]);
      if (normEmail) {
        this.run("DELETE FROM reset_otps WHERE email = ?", [normEmail]);
        this.run("DELETE FROM signup_otps WHERE email = ?", [normEmail]);
        this.run("DELETE FROM login_otps WHERE email = ?", [normEmail]);
      }
      this.run("DELETE FROM users WHERE user_id = ?", [userId]);
    });
  }

  // ---------- OTP codes (reset & signup) ----------

  otpTable(kind = "reset") {
    if (kind === "signup") return "signup_otps";
    if (kind === "login") return "login_otps";
    if (kind === "reset") return "reset_otps";
    throw new Error(`Unknown OTP kind: ${kind}`);
  }

  saveOtp(email, otpHash, expiresAt, kind = "reset") {
    const table = this.otpTable(kind);
    this.run(
      `INSERT INTO ${table} (email, otp_hash, expires_at, attempts) VALUES (?, ?, ?, 0)
       ON CONFLICT(email) DO UPDATE SET otp_hash = excluded.otp_hash,
       expires_at = excluded.expires_at, attempts = 0`,
      [email, otpHash, expiresAt],
    );
  }

  getOtp(email, kind = "reset") {
    const table = this.otpTable(kind);
    return this.one(`SELECT * FROM ${table} WHERE email = ?`, [email]);
  }

  bumpOtpAttempts(email, kind = "reset") {
    const table = this.otpTable(kind);
    this.run(`UPDATE ${table} SET attempts = attempts + 1 WHERE email = ?`, [email]);
    const row = this.one(`SELECT attempts FROM ${table} WHERE email = ?`, [email]);
    return row ? Number(row.attempts) : 0;
  }

  deleteOtp(email, kind = "reset") {
    const table = this.otpTable(kind);
    this.run(`DELETE FROM ${table} WHERE email = ?`, [email]);
  }

  // ---------- media ----------

  insertMedia(row) {
    const cols = Object.keys(row);
    this.run(
      `INSERT INTO media (${cols.join(", ")}) VALUES (${marks(cols.length)})`,
      cols.map((c) => row[c]),
    );
  }

  storageUsed(userId) {
    const row = this.one("SELECT COALESCE(SUM(size), 0) AS used FROM media WHERE user_id = ?", [userId]);
    return row ? Number(row.used) : 0;
  }

  mediaCounts(userId) {
    const row = this.one(
      `SELECT
         SUM(CASE WHEN trashed_at IS NULL AND kind = 'photo' THEN 1 ELSE 0 END) AS photos,
         SUM(CASE WHEN trashed_at IS NULL AND kind = 'video' THEN 1 ELSE 0 END) AS videos,
         SUM(CASE WHEN trashed_at IS NOT NULL THEN 1 ELSE 0 END) AS trashed
       FROM media WHERE user_id = ?`,
      [userId],
    ) || {};
    return {
      photos: Number(row.photos || 0),
      videos: Number(row.videos || 0),
      trashed: Number(row.trashed || 0),
    };
  }

  findMediaByHash(userId, sha256) {
    return this.one("SELECT * FROM media WHERE user_id = ? AND sha256 = ?", [userId, sha256]);
  }

  getMedia(mediaId) {
    return this.one("SELECT * FROM media WHERE media_id = ?", [mediaId]);
  }

  ownedMedia(userId, mediaIds) {
    return this.all(
      `SELECT * FROM media WHERE user_id = ? AND media_id IN (${marks(mediaIds.length)})`,
      [userId, ...mediaIds],
    );
  }

  mediaWhere(userId, view, albumId) {
    if (view === "trash") {
      return { sql: "m.user_id = ? AND m.trashed_at IS NOT NULL", args: [userId] };
    }
    if (view === "favorites") {
      return { sql: "m.user_id = ? AND m.trashed_at IS NULL AND m.favorite = 1", args: [userId] };
    }
    if (view === "album") {
      return {
        sql: "m.user_id = ? AND m.trashed_at IS NULL AND m.media_id IN (SELECT media_id FROM album_items WHERE album_id = ?)",
        args: [userId, albumId],
      };
    }
    return { sql: "m.user_id = ? AND m.trashed_at IS NULL", args: [userId] };
  }

  listMedia(userId, view, albumId, offset, limit) {
    const where = this.mediaWhere(userId, view, albumId);
    return this.all(
      `SELECT m.* FROM media m WHERE ${where.sql} ORDER BY m.taken_at DESC, m.media_id LIMIT ? OFFSET ?`,
      [...where.args, limit, offset],
    );
  }

  countMedia(userId, view, albumId) {
    const where = this.mediaWhere(userId, view, albumId);
    const row = this.one(`SELECT COUNT(*) AS n FROM media m WHERE ${where.sql}`, where.args);
    return row ? Number(row.n) : 0;
  }

  setMediaFields(mediaIds, fields) {
    const keys = Object.keys(fields);
    for (const key of keys) {
      if (!MEDIA_FIELDS.has(key)) throw new Error(`Field ${key} cannot be changed this way.`);
    }
    this.run(
      `UPDATE media SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE media_id IN (${marks(mediaIds.length)})`,
      [...keys.map((k) => fields[k]), ...mediaIds],
    );
  }

  deleteMediaRows(mediaIds) {
    this.tx(() => {
      this.run(`DELETE FROM album_items WHERE media_id IN (${marks(mediaIds.length)})`, mediaIds);
      this.run(`DELETE FROM media WHERE media_id IN (${marks(mediaIds.length)})`, mediaIds);
    });
  }

  otherMediaWithPath(storagePath) {
    const row = this.one("SELECT COUNT(*) AS n FROM media WHERE storage_path = ?", [storagePath]);
    return row ? Number(row.n) : 0;
  }

  // ---------- albums ----------

  createAlbum(albumId, userId, name, createdAt) {
    this.run("INSERT INTO albums (album_id, user_id, name, created_at) VALUES (?, ?, ?, ?)", [albumId, userId, name, createdAt]);
  }

  getAlbum(userId, albumId) {
    return this.one("SELECT * FROM albums WHERE album_id = ? AND user_id = ?", [albumId, userId]);
  }

  listAlbums(userId) {
    return this.all(
      `SELECT a.album_id, a.name, a.created_at,
              (SELECT COUNT(*) FROM album_items ai JOIN media m ON m.media_id = ai.media_id
                WHERE ai.album_id = a.album_id AND m.trashed_at IS NULL) AS item_count,
              (SELECT ai.media_id FROM album_items ai JOIN media m ON m.media_id = ai.media_id
                WHERE ai.album_id = a.album_id AND m.trashed_at IS NULL
                ORDER BY m.taken_at DESC LIMIT 1) AS cover_media_id
       FROM albums a WHERE a.user_id = ? ORDER BY a.created_at DESC`,
      [userId],
    );
  }

  renameAlbum(albumId, name) {
    this.run("UPDATE albums SET name = ? WHERE album_id = ?", [name, albumId]);
  }

  deleteAlbum(albumId) {
    this.tx(() => {
      this.run("DELETE FROM album_items WHERE album_id = ?", [albumId]);
      this.run("DELETE FROM albums WHERE album_id = ?", [albumId]);
    });
  }

  addAlbumItems(albumId, mediaIds, addedAt) {
    this.tx(() => {
      for (const mediaId of mediaIds) {
        this.run("INSERT OR IGNORE INTO album_items (album_id, media_id, added_at) VALUES (?, ?, ?)", [albumId, mediaId, addedAt]);
      }
    });
  }

  removeAlbumItems(albumId, mediaIds) {
    this.run(`DELETE FROM album_items WHERE album_id = ? AND media_id IN (${marks(mediaIds.length)})`, [albumId, ...mediaIds]);
  }

  // ---------- outgoing mail ----------

  recordEmail(toEmail, subject, body, deliveryMode, createdAt) {
    this.run(
      "INSERT INTO email_outbox (to_email, subject, body, delivery_mode, created_at) VALUES (?, ?, ?, ?, ?)",
      [toEmail, subject, body, deliveryMode, createdAt],
    );
  }

  listEmails(toEmail) {
    return this.all("SELECT * FROM email_outbox WHERE to_email = ? COLLATE NOCASE ORDER BY email_id", [toEmail]);
  }
}

module.exports = { Database, VIEWS };
