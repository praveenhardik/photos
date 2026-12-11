"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { once } = require("node:events");
const { Transform } = require("node:stream");
const nodemailer = require("nodemailer");

const {
  ALLOWED_TYPES,
  LOGIN_OTP_TTL_MS,
  MIN_PASSWORD_LENGTH,
  OTP_MAX_ATTEMPTS,
  OTP_TTL_MS,
  SESSION_TTL_MS,
  SIGNED_URL_TTL_SECONDS,
  isMailConfigured,
  isResendConfigured,
  isSmtpConfigured,
  refreshMailConfig,
} = require("./config");
const { AuthError, HttpError, NotFoundError, QuotaError } = require("./errors");
const { VIEWS } = require("./db");

const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const PBKDF2_ROUNDS = 200000;
const MAX_BULK_ITEMS = 1000;
const MEDIA_ACTIONS = ["favorite", "unfavorite", "trash", "restore", "delete", "album_add", "album_remove"];
const MAIL_NOT_CONFIGURED_MESSAGE =
  "Email was not sent because no mail provider is configured. Set RESEND_API_KEY and a verified RESEND_FROM sender, or SMTP_HOST, SMTP_USER, and SMTP_PASSWORD, in the project .env file, then restart the app.";

const nowIso = () => new Date().toISOString();

/** Constant-time comparison of two strings. */
function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const digest = crypto.pbkdf2Sync(password, salt, PBKDF2_ROUNDS, 32, "sha256").toString("hex");
  return `${salt}$${digest}`;
}

function verifyPassword(password, stored) {
  const idx = String(stored).indexOf("$");
  if (idx < 0) return false;
  const salt = stored.slice(0, idx);
  const expected = stored.slice(idx + 1);
  const actual = crypto.pbkdf2Sync(password, salt, PBKDF2_ROUNDS, 32, "sha256").toString("hex");
  return safeEqual(actual, expected);
}

function otpHash(email, otp, kind = "reset") {
  return crypto.createHash("sha256").update(`${kind}:${email}:${otp}`).digest("hex");
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

function publicUser(row) {
  return { user_id: row.user_id, email: row.email, full_name: row.full_name };
}

function cleanFilename(raw) {
  const name = path.posix.basename(String(raw || "").replace(/\\/g, "/")).trim();
  return name.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200);
}

/** Turns the browser's X-Taken-At value into a UTC ISO time. Times without a zone are read as UTC. */
function parseTakenAt(raw) {
  if (raw) {
    let text = String(raw).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) text += "T00:00:00Z";
    else if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(text)) text += "Z";
    const ms = Date.parse(text);
    if (!Number.isNaN(ms)) return new Date(ms).toISOString();
  }
  return nowIso();
}

class PhotosService {
  constructor(db, config) {
    this.db = db;
    this.cfg = config;
    this.uploadDir = config.uploadDir;
    this.tmpDir = path.join(this.uploadDir, "tmp");
    fs.mkdirSync(this.tmpDir, { recursive: true });
  }

  // ================= sessions =================

  issueSession(userId) {
    const token = crypto.randomBytes(40).toString("base64url");
    this.db.createSession(token, userId, new Date(Date.now() + SESSION_TTL_MS).toISOString());
    return token;
  }

  currentUser(token) {
    if (!token) return null;
    const session = this.db.getSession(token);
    if (!session) return null;
    if (Date.now() > Date.parse(session.expires_at)) {
      this.db.deleteSession(token);
      return null;
    }
    const user = this.db.getUserById(session.user_id);
    return user ? publicUser(user) : null;
  }

  requireUser(token) {
    const user = this.currentUser(token);
    if (!user) throw new AuthError("Please sign in to use Photos.");
    return user;
  }

  // ================= accounts =================

  normalizeEmail(email) {
    const cleaned = String(email ?? "").trim().toLowerCase();
    if (cleaned.length > 254 || !EMAIL_RE.test(cleaned)) {
      throw new HttpError("Enter a valid email address, for example name@example.com.", 400);
    }
    return cleaned;
  }

  checkPassword(password) {
    const pw = String(password ?? "");
    if (pw.length < MIN_PASSWORD_LENGTH) {
      throw new HttpError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`, 400);
    }
    return pw;
  }

  async sendSignupOtp(fullName, email, password) {
    const name = String(fullName ?? "").replace(/\s+/g, " ").trim();
    if (name.length < 2) throw new HttpError("Enter your name (at least 2 characters).", 400);
    const normEmail = this.normalizeEmail(email);
    this.checkPassword(password);
    if (this.db.getUserByEmail(normEmail)) {
      throw new HttpError("An account with this email already exists. Sign in instead.", 400);
    }
    refreshMailConfig(this.cfg);
    const mailReady = isMailConfigured(this.cfg);
    const mailMode = isResendConfigured(this.cfg) ? "resend" : isSmtpConfigured(this.cfg) ? "smtp" : "local_demo";
    const otp = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    this.db.saveOtp(normEmail, otpHash(normEmail, otp, "signup"), new Date(Date.now() + OTP_TTL_MS).toISOString(), "signup");
    const html =
      `<p>Hi ${escapeHtml(name)},</p>` +
      `<p>Your OTP to verify your Photos account is:</p>` +
      `<p style="font-size:24px;font-weight:700;letter-spacing:4px;">${otp}</p>` +
      `<p>It is valid for 10 minutes. If you did not ask for this, ignore this email.</p>`;
    const delivery = await this.sendMailDetailed(
      normEmail,
      "Photos account verification code",
      `Hi ${name},\n\nYour OTP to verify your Photos account is:\n\n    ${otp}\n\n` +
        "It is valid for 10 minutes. If you did not ask for this, ignore this email.\n",
      html,
    );
    if (delivery.mode === "failed") {
      this.db.deleteOtp(normEmail, "signup");
      throw new HttpError(this.formatMailError(delivery.error), 502);
    }
    return {
      sent: delivery.mode === "smtp" || delivery.mode === "resend",
      message: delivery.mode === "smtp" || delivery.mode === "resend"
        ? "A 6-digit OTP has been sent to your mail. Enter it below to complete registration."
        : MAIL_NOT_CONFIGURED_MESSAGE,
      delivery_mode: mailMode,
      expires_in_seconds: Math.round(OTP_TTL_MS / 1000),
    };
  }

  async signup(fullName, email, password, code) {
    const name = String(fullName ?? "").replace(/\s+/g, " ").trim();
    if (name.length < 2) throw new HttpError("Enter your name (at least 2 characters).", 400);
    const normEmail = this.normalizeEmail(email);
    const pw = this.checkPassword(password);
    if (this.db.getUserByEmail(normEmail)) {
      throw new HttpError("An account with this email already exists. Sign in instead.", 400);
    }
    this.checkOtp(normEmail, code, "signup");
    const userId = `usr_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    this.db.createUser(userId, normEmail, name, hashPassword(pw), nowIso());
    this.db.deleteOtp(normEmail, "signup");
    await this.sendMail(
      normEmail,
      "Welcome to Photos",
      `Hi ${name},\n\nYour Photos account is ready. You have 1 TB of storage.\n\n` +
        `Sign in with ${normEmail}. Your password is not included in this email.\n`,
    );
    const token = this.issueSession(userId);
    return { token, user: publicUser(this.db.getUserById(userId)) };
  }

  login(email, password) {
    const normEmail = String(email ?? "").trim().toLowerCase();
    const row = normEmail ? this.db.getUserByEmail(normEmail) : null;
    if (!row || !verifyPassword(String(password ?? ""), row.password_hash)) {
      throw new AuthError("Wrong email or password.");
    }
    return { token: this.issueSession(row.user_id), user: publicUser(row) };
  }

  /** Sends a 6-digit login OTP (valid 5 minutes) if the entered email has an account. */
  async sendLoginOtp(email) {
    const normEmail = this.normalizeEmail(email);
    refreshMailConfig(this.cfg);
    const mailReady = isMailConfigured(this.cfg);
    const mailMode = isResendConfigured(this.cfg) ? "resend" : isSmtpConfigured(this.cfg) ? "smtp" : "local_demo";
    const otp = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    const user = this.db.getUserByEmail(normEmail);
    if (user) {
      this.db.saveOtp(normEmail, otpHash(normEmail, otp, "login"), new Date(Date.now() + LOGIN_OTP_TTL_MS).toISOString(), "login");
      const html =
        `<p>Hi ${escapeHtml(user.full_name)},</p>` +
        `<p>Your one-time password to sign in to Photos is:</p>` +
        `<p style="font-size:24px;font-weight:700;letter-spacing:4px;">${otp}</p>` +
        `<p>It expires in 5 minutes. If you did not request this, ignore this email.</p>`;
      const delivery = await this.sendMailDetailed(
        normEmail,
        "Photos sign-in OTP code",
        `Hi ${user.full_name},\n\nYour one-time password to sign in to Photos is:\n\n    ${otp}\n\n` +
          "It expires in 5 minutes. If you did not request this, ignore this email.\n",
        html,
      );
      if (delivery.mode === "failed") {
        this.db.deleteOtp(normEmail, "login");
        throw new HttpError(this.formatMailError(delivery.error), 502);
      }
    }
    return {
      sent: mailReady,
      message: mailReady
        ? "If an account exists for this email, a 6-digit sign-in OTP (valid 5 minutes) has been sent to your mail."
        : MAIL_NOT_CONFIGURED_MESSAGE,
      delivery_mode: mailMode,
      expires_in_seconds: Math.round(LOGIN_OTP_TTL_MS / 1000),
    };
  }

  verifyLoginOtp(email, code) {
    const normEmail = this.checkOtp(email, code, "login");
    const user = this.db.getUserByEmail(normEmail);
    if (!user) throw new HttpError("WRONG OTP. No active OTP for this email. Ask for a new code.", 400);
    this.db.deleteOtp(normEmail, "login");
    return { token: this.issueSession(user.user_id), user: publicUser(user), message: "SUCCESS OTP" };
  }

  logout(token) {
    if (token) this.db.deleteSession(token);
  }

  deleteAccount(user) {
    const rows = this.db.allUserMedia(user.user_id);
    this.deleteRows(rows);
    try {
      fs.rmSync(path.join(this.uploadDir, user.user_id), { recursive: true, force: true });
    } catch { /* ignore cleanup error */ }
    this.db.deleteUserAccount(user.user_id, user.email);
    return { deleted: true };
  }

  /** Always answers the same way, so it cannot be used to find out which emails have accounts. */
  async forgotPassword(email) {
    const normEmail = String(email ?? "").trim().toLowerCase();
    if (!EMAIL_RE.test(normEmail)) throw new HttpError("Enter a valid email address.", 400);
    refreshMailConfig(this.cfg);
    const mailReady = isMailConfigured(this.cfg);
    const mailMode = isResendConfigured(this.cfg) ? "resend" : isSmtpConfigured(this.cfg) ? "smtp" : "local_demo";
    const otp = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    const user = this.db.getUserByEmail(normEmail);
    if (user) {
      this.db.saveOtp(normEmail, otpHash(normEmail, otp), new Date(Date.now() + OTP_TTL_MS).toISOString());
      const html =
        `<p>Your OTP to reset your Photos password is:</p>` +
        `<p style="font-size:24px;font-weight:700;letter-spacing:4px;">${otp}</p>` +
        `<p>It is valid for 10 minutes. If you did not ask for this, ignore this email.</p>`;
      const delivery = await this.sendMailDetailed(
        normEmail,
        "Photos password reset code",
        `Your code to reset your Photos password is:\n\n    ${otp}\n\n` +
          "It is valid for 10 minutes. If you did not ask for this, ignore this email.\n",
        html,
      );
      if (delivery.mode === "failed") {
        this.db.deleteOtp(normEmail);
        throw new HttpError(this.formatMailError(delivery.error), 502);
      }
    }
    return {
      sent: mailReady,
      message: mailReady
        ? "If an account exists for this email, a 6-digit OTP has been sent to your mail."
        : MAIL_NOT_CONFIGURED_MESSAGE,
      delivery_mode: mailMode,
      expires_in_seconds: Math.round(OTP_TTL_MS / 1000),
    };
  }

  checkOtp(email, code, kind = "reset") {
    const normEmail = String(email ?? "").trim().toLowerCase();
    const clean = String(code ?? "").replace(/\s+/g, "");
    if (!/^\d{6}$/.test(clean)) throw new HttpError("WRONG OTP. Enter the 6-digit code from the email.", 400);
    const rec = this.db.getOtp(normEmail, kind);
    if (!rec) throw new HttpError("WRONG OTP. No active OTP for this email. Ask for a new code.", 400);
    if (Date.now() > Date.parse(rec.expires_at)) {
      this.db.deleteOtp(normEmail, kind);
      throw new HttpError("This code has expired. Ask for a new code.", 400);
    }
    if (!safeEqual(rec.otp_hash, otpHash(normEmail, clean, kind))) {
      const attempts = this.db.bumpOtpAttempts(normEmail, kind);
      if (attempts >= OTP_MAX_ATTEMPTS) {
        this.db.deleteOtp(normEmail, kind);
        throw new HttpError("WRONG OTP. Too many wrong codes. Ask for a new code.", 400);
      }
      const left = OTP_MAX_ATTEMPTS - attempts;
      throw new HttpError(`WRONG OTP. ${left} attempt${left === 1 ? "" : "s"} left.`, 400);
    }
    return normEmail;
  }

  verifyOtp(email, code) {
    this.checkOtp(email, code);
    return { valid: true, message: "SUCCESS OTP" };
  }

  resetPassword(email, code, newPassword) {
    const normEmail = this.checkOtp(email, code);
    const pw = this.checkPassword(newPassword);
    const user = this.db.getUserByEmail(normEmail);
    if (!user) throw new HttpError("WRONG OTP. No active reset code for this email. Ask for a new code.", 400);
    this.db.updatePassword(user.user_id, hashPassword(pw));
    this.db.deleteOtp(normEmail);
    this.db.deleteSessionsForUser(user.user_id); // sign out everywhere after a reset
    return { reset: true };
  }

  // ================= mail =================

  formatMailError(errMessage = "") {
    if (/535|534|BadCredentials|Invalid login|Application-specific password/i.test(errMessage)) {
      return "Could not send OTP to mail: Google rejected SMTP authentication. Check that SMTP_USER is the full Gmail address for the account and SMTP_PASSWORD is a current 16-character Google App Password generated for that same account. App Passwords require 2-Step Verification and may be blocked by Google Workspace or Advanced Protection. Do not use your regular Google password.";
    }
    return "Could not send OTP to mail. Check your SMTP mail settings and try again.";
  }

  async sendMailDetailed(to, subject, body, html = "") {
    refreshMailConfig(this.cfg);
    let mode = "local_demo";
    let error = "";
    try {
      if (isResendConfigured(this.cfg)) {
        const resend = this.cfg.resend;
        const from = resend.from || this.cfg.smtp.from || this.cfg.smtp.user || "Photos <onboarding@resend.dev>";
        const payload = { from, to: [to], subject, text: body };
        if (html) payload.html = html;
        const res = await fetch(resend.apiUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${resend.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          throw new Error(`Resend HTTP ${res.status}${errText ? `: ${errText}` : ""}`);
        }
        mode = "resend";
      } else if (isSmtpConfigured(this.cfg)) {
        const smtp = this.cfg.smtp;
        const pass = smtp.host.toLowerCase() === "smtp.gmail.com"
          ? smtp.password.replace(/\s+/g, "")
          : smtp.password;
        const transporter = nodemailer.createTransport({
          host: smtp.host,
          port: smtp.port,
          secure: smtp.port === 465,
          ignoreTLS: !smtp.useTls,
          requireTLS: smtp.useTls && smtp.port !== 465,
          auth: { user: smtp.user, pass },
          connectionTimeout: 10000,
          greetingTimeout: 10000,
          socketTimeout: 15000,
        });
        const mailOptions = { from: smtp.from || smtp.user, to, subject, text: body };
        if (html) mailOptions.html = html;
        const info = await transporter.sendMail(mailOptions);
        const accepted = (info.accepted || []).some((address) => address.toLowerCase() === to.toLowerCase());
        if (!accepted) throw new Error(`SMTP server did not accept recipient ${to}`);
        mode = "smtp";
      }
    } catch (err) {
      // Never fail sign-up because mail failed; OTP senders check the returned mode.
      console.log(`[PHOTOS MAIL] Could not send '${subject}' to ${to}: ${err.message}`);
      mode = "failed";
      error = err.message || "";
    }
    this.db.recordEmail(to, subject, body, mode, nowIso());
    return { mode, error };
  }

  async sendMail(to, subject, body, html = "") {
    const { mode } = await this.sendMailDetailed(to, subject, body, html);
    return mode;
  }

  // ================= storage & upload =================

  storageSummary(user) {
    const used = this.db.storageUsed(user.user_id);
    const limit = this.cfg.storageLimitBytes;
    const counts = this.db.mediaCounts(user.user_id);
    return {
      used_bytes: used,
      limit_bytes: limit,
      free_bytes: Math.max(0, limit - used),
      percent: Math.round(Math.min(100, (used * 100) / limit) * 10000) / 10000,
      max_upload_bytes: this.cfg.maxUploadBytes,
      ...counts,
    };
  }

  /**
   * Stores one photo or video. The body is streamed to a temporary file, hashed, and then moved
   * into place. The quota is checked before any of the body is read.
   */
  async upload(user, filename, takenAt, body, length) {
    const name = cleanFilename(filename);
    const ext = path.extname(name).toLowerCase();
    const type = ALLOWED_TYPES.get(ext);
    if (!type) {
      throw new HttpError("This file type is not supported. Upload JPG, PNG, GIF, WEBP, HEIC, BMP, MP4, MOV, M4V or WEBM.", 400);
    }
    if (!(length > 0)) throw new HttpError("The file is empty.", 400);
    if (length > this.cfg.maxUploadBytes) throw new QuotaError("This file is larger than the per-file upload limit.");
    const used = this.db.storageUsed(user.user_id);
    if (used + length > this.cfg.storageLimitBytes) {
      throw new QuotaError("Your 1 TB storage is full. Delete or move photos out of the trash to free space.");
    }

    const tmp = path.join(this.tmpDir, `${crypto.randomUUID()}.part`);
    const hash = crypto.createHash("sha256");
    const out = fs.createWriteStream(tmp);
    let received = 0;
    try {
      // destroyOnReturn:false keeps the socket open so the error reply can still be sent.
      for await (const chunk of body.iterator({ destroyOnReturn: false })) {
        received += chunk.length;
        if (received > length) throw new HttpError("The upload is larger than it said it would be.", 400);
        hash.update(chunk);
        if (!out.write(chunk)) await once(out, "drain");
      }
      if (received !== length) throw new HttpError("The upload was interrupted. Please try again.", 400);
      const closed = once(out, "close");
      out.end();
      await closed;

      const sha = hash.digest("hex");
      const existing = this.db.findMediaByHash(user.user_id, sha);
      if (existing) return { duplicate: true, media: this.publicMedia(existing) };

      const relPath = `${user.user_id}/${sha}${ext}`;
      const dest = path.join(this.uploadDir, relPath);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (!fs.existsSync(dest)) fs.renameSync(tmp, dest);

      const row = {
        media_id: `med_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`,
        user_id: user.user_id,
        kind: type.kind,
        filename: name,
        mime: type.mime,
        size: length,
        sha256: sha,
        storage_path: relPath,
        taken_at: parseTakenAt(takenAt),
        uploaded_at: nowIso(),
        favorite: 0,
        trashed_at: null,
      };
      this.db.insertMedia(row);
      return { duplicate: false, media: this.publicMedia(row) };
    } catch (err) {
      out.destroy();
      throw err;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  // ================= reading media & signed links =================

  sign(mediaId, exp) {
    return crypto.createHmac("sha256", this.cfg.secretKey).update(`${mediaId}|${exp}`).digest("hex");
  }

  publicMedia(row) {
    const exp = Math.floor(Date.now() / 1000) + SIGNED_URL_TTL_SECONDS;
    const sig = this.sign(row.media_id, exp);
    const base = `/api/media/${row.media_id}/file?exp=${exp}&sig=${sig}`;
    return {
      id: row.media_id,
      filename: row.filename,
      kind: row.kind,
      mime: row.mime,
      size: Number(row.size),
      taken_at: row.taken_at,
      uploaded_at: row.uploaded_at,
      favorite: Boolean(row.favorite),
      trashed: row.trashed_at !== null && row.trashed_at !== undefined,
      trashed_at: row.trashed_at ?? null,
      url: base,
      download_url: `${base}&download=1`,
    };
  }

  listMedia(user, view, albumId, offset, limit) {
    if (!VIEWS.includes(view)) throw new HttpError("Unknown view.", 400);
    if (view === "album" && !this.db.getAlbum(user.user_id, albumId)) {
      throw new NotFoundError("Album not found.");
    }
    const safeOffset = Math.max(0, Math.trunc(offset));
    const safeLimit = Math.min(500, Math.max(1, Math.trunc(limit)));
    const rows = this.db.listMedia(user.user_id, view, albumId, safeOffset, safeLimit);
    return {
      items: rows.map((r) => this.publicMedia(r)),
      total: this.db.countMedia(user.user_id, view, albumId),
      offset: safeOffset,
      limit: safeLimit,
    };
  }

  fileForSignedRequest(mediaId, expRaw, sig) {
    if (!/^\d+$/.test(String(expRaw))) throw new AuthError("This link is not valid.");
    const exp = Number(expRaw);
    if (Date.now() / 1000 > exp || !safeEqual(this.sign(mediaId, exp), sig)) {
      throw new AuthError("This link has expired. Reload the page to get a new one.");
    }
    const row = this.db.getMedia(mediaId);
    if (!row) throw new NotFoundError("Photo not found.");
    const filePath = path.join(this.uploadDir, row.storage_path);
    let isFile = false;
    try {
      isFile = fs.statSync(filePath).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) throw new NotFoundError("The file is missing from storage.");
    return { path: filePath, mime: row.mime, size: Number(row.size), filename: row.filename };
  }

  // ================= changing media =================

  mediaAction(user, rawIds, action, albumId = "") {
    const uid = user.user_id;
    if (!MEDIA_ACTIONS.includes(action)) throw new HttpError("Unknown action.", 400);
    const ids = [...new Set(rawIds.map((i) => String(i)).filter((i) => i.trim()))];
    if (ids.length === 0) throw new HttpError("Select at least one photo or video.", 400);
    if (ids.length > MAX_BULK_ITEMS) throw new HttpError(`Change at most ${MAX_BULK_ITEMS} items at a time.`, 400);
    const rows = this.db.ownedMedia(uid, ids);
    if (rows.length !== ids.length) throw new NotFoundError("Some photos could not be found.");
    const now = nowIso();

    switch (action) {
      case "favorite":
        this.db.setMediaFields(ids, { favorite: 1 });
        break;
      case "unfavorite":
        this.db.setMediaFields(ids, { favorite: 0 });
        break;
      case "trash":
        this.db.setMediaFields(ids, { trashed_at: now });
        break;
      case "restore":
        this.db.setMediaFields(ids, { trashed_at: null });
        break;
      case "delete":
        if (!rows.every((r) => r.trashed_at)) {
          throw new HttpError("Move photos to the trash before deleting them forever.", 400);
        }
        this.deleteRows(rows);
        break;
      case "album_add":
      case "album_remove": {
        if (!this.db.getAlbum(uid, albumId)) throw new NotFoundError("Album not found.");
        if (action === "album_add") {
          if (rows.some((r) => r.trashed_at)) {
            throw new HttpError("Restore items from the trash before adding them to an album.", 400);
          }
          this.db.addAlbumItems(albumId, ids, now);
        } else {
          this.db.removeAlbumItems(albumId, ids);
        }
        break;
      }
      default:
        break;
    }
    return { ok: true, count: ids.length, action };
  }

  deleteRows(rows) {
    if (rows.length === 0) return;
    this.db.deleteMediaRows(rows.map((r) => r.media_id));
    for (const r of rows) {
      if (this.db.otherMediaWithPath(r.storage_path) === 0) {
        try {
          fs.unlinkSync(path.join(this.uploadDir, r.storage_path));
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
      }
    }
  }

  emptyTrash(user) {
    const rows = this.db.listMedia(user.user_id, "trash", "", 0, 1_000_000_000);
    this.deleteRows(rows);
    return { ok: true, count: rows.length };
  }

  // ================= albums =================

  listAlbums(user) {
    const albums = this.db.listAlbums(user.user_id).map((r) => {
      const coverRow = r.cover_media_id ? this.db.getMedia(r.cover_media_id) : null;
      return {
        id: r.album_id,
        name: r.name,
        item_count: Number(r.item_count),
        created_at: r.created_at,
        cover: coverRow ? this.publicMedia(coverRow) : null,
      };
    });
    return { albums };
  }

  albumName(name) {
    const cleaned = String(name ?? "").replace(/\s+/g, " ").trim();
    if (!cleaned) throw new HttpError("Enter an album name.", 400);
    if (cleaned.length > 80) throw new HttpError("Album names can be at most 80 characters.", 400);
    return cleaned;
  }

  createAlbum(user, name) {
    const albumId = `alb_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const clean = this.albumName(name);
    this.db.createAlbum(albumId, user.user_id, clean, nowIso());
    return { album: { id: albumId, name: clean, item_count: 0, cover: null } };
  }

  renameAlbum(user, albumId, name) {
    if (!this.db.getAlbum(user.user_id, albumId)) throw new NotFoundError("Album not found.");
    const clean = this.albumName(name);
    this.db.renameAlbum(albumId, clean);
    return { ok: true, name: clean };
  }

  deleteAlbum(user, albumId) {
    if (!this.db.getAlbum(user.user_id, albumId)) throw new NotFoundError("Album not found.");
    this.db.deleteAlbum(albumId); // the photos themselves are kept
    return { ok: true };
  }
}

module.exports = { PhotosService, parseTakenAt, cleanFilename, safeEqual };
