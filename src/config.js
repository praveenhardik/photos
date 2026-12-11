"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const BASE_DIR = path.resolve(__dirname, "..");
const STATIC_DIR = path.join(BASE_DIR, "static");

const ONE_TB = 1024 ** 4;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const OTP_TTL_MS = 10 * 60 * 1000;
const LOGIN_OTP_TTL_MS = 5 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const SIGNED_URL_TTL_SECONDS = 15 * 60;
const MIN_PASSWORD_LENGTH = 8;

// Extension -> kind and MIME type. Only these file types are accepted.
const ALLOWED_TYPES = new Map([
  [".jpg", { kind: "photo", mime: "image/jpeg" }],
  [".jpeg", { kind: "photo", mime: "image/jpeg" }],
  [".png", { kind: "photo", mime: "image/png" }],
  [".gif", { kind: "photo", mime: "image/gif" }],
  [".webp", { kind: "photo", mime: "image/webp" }],
  [".heic", { kind: "photo", mime: "image/heic" }],
  [".bmp", { kind: "photo", mime: "image/bmp" }],
  [".mp4", { kind: "video", mime: "video/mp4" }],
  [".m4v", { kind: "video", mime: "video/mp4" }],
  [".mov", { kind: "video", mime: "video/quicktime" }],
  [".webm", { kind: "video", mime: "video/webm" }],
]);

function intFromEnv(env, name, fallback, min = 1) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be a whole number of at least ${min}.`);
  }
  return value;
}

function parseDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const out = {};
  const lines = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    if (key) out[key] = val;
  }
  return out;
}

function inferSmtpHost(user) {
  const idx = String(user || "").lastIndexOf("@");
  if (idx < 0) return "";
  const domain = user.slice(idx + 1).trim().toLowerCase();
  if (domain === "gmail.com" || domain === "googlemail.com") return "smtp.gmail.com";
  if (domain === "outlook.com" || domain === "hotmail.com" || domain === "live.com") return "smtp-mail.outlook.com";
  if (domain === "yahoo.com") return "smtp.mail.yahoo.com";
  return "";
}

function readMailSettings(sourceEnv) {
  const smtpUser = sourceEnv.SMTP_USER || "";
  const smtpHost = sourceEnv.SMTP_HOST || inferSmtpHost(smtpUser);
  return {
    smtp: {
      host: smtpHost,
      port: intFromEnv(sourceEnv, "SMTP_PORT", 587),
      user: smtpUser,
      password: sourceEnv.SMTP_PASSWORD || "",
      from: sourceEnv.SMTP_FROM || "",
      useTls: ["1", "true", "yes"].includes(String(sourceEnv.SMTP_USE_TLS || "1").toLowerCase()),
    },
    resend: {
      apiKey: sourceEnv.RESEND_API_KEY || "",
      from: sourceEnv.RESEND_FROM || "",
      apiUrl: sourceEnv.RESEND_API_URL || "https://api.resend.com/emails",
    },
  };
}

/**
 * Reads settings from environment variables (or the given object, used by the tests).
 * When using process.env, also loads variables from .env in the project root if present.
 * Creates the data folder and the secret key the first time.
 */
function loadConfig(env = process.env) {
  const fromProcessEnv = env === process.env;
  const sourceEnv = fromProcessEnv ? { ...parseDotEnv(path.join(BASE_DIR, ".env")), ...env } : env;
  const dataDir = path.resolve(sourceEnv.PHOTOS_DATA_DIR || path.join(BASE_DIR, "data"));
  fs.mkdirSync(dataDir, { recursive: true });

  const keyFile = path.join(dataDir, "secret.key");
  let secretKey;
  if (sourceEnv.PHOTOS_SECRET_KEY) {
    secretKey = Buffer.from(sourceEnv.PHOTOS_SECRET_KEY, "utf8");
  } else if (fs.existsSync(keyFile)) {
    secretKey = fs.readFileSync(keyFile);
  } else {
    secretKey = crypto.randomBytes(32);
    fs.writeFileSync(keyFile, secretKey, { mode: 0o600 });
  }

  return {
    fromProcessEnv,
    dataDir,
    dbPath: path.resolve(sourceEnv.PHOTOS_DB || path.join(dataDir, "photos.db")),
    uploadDir: path.join(dataDir, "uploads"),
    secretKey,
    host: sourceEnv.PHOTOS_HOST || "127.0.0.1",
    port: intFromEnv(sourceEnv, "PHOTOS_PORT", 8000, 0),
    storageLimitBytes: intFromEnv(sourceEnv, "PHOTOS_STORAGE_LIMIT_BYTES", ONE_TB),
    maxUploadBytes: intFromEnv(sourceEnv, "PHOTOS_MAX_UPLOAD_BYTES", 8 * 1024 ** 3),
    ...readMailSettings(sourceEnv),
  };
}

function refreshMailConfig(cfg) {
  if (!cfg || !cfg.fromProcessEnv) return cfg;
  const sourceEnv = { ...parseDotEnv(path.join(BASE_DIR, ".env")), ...process.env };
  const mail = readMailSettings(sourceEnv);
  cfg.smtp = mail.smtp;
  cfg.resend = mail.resend;
  return cfg;
}

function isSmtpConfigured(cfg) {
  return Boolean(cfg.smtp.host && cfg.smtp.user && cfg.smtp.password);
}

function isResendConfigured(cfg) {
  return Boolean(cfg.resend && cfg.resend.apiKey);
}

function isMailConfigured(cfg) {
  return isResendConfigured(cfg) || isSmtpConfigured(cfg);
}

module.exports = {
  BASE_DIR,
  STATIC_DIR,
  ALLOWED_TYPES,
  MIN_PASSWORD_LENGTH,
  LOGIN_OTP_TTL_MS,
  OTP_MAX_ATTEMPTS,
  OTP_TTL_MS,
  SESSION_TTL_MS,
  SIGNED_URL_TTL_SECONDS,
  loadConfig,
  refreshMailConfig,
  isSmtpConfigured,
  isResendConfigured,
  isMailConfigured,
};
