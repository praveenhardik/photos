"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const { STATIC_DIR, isMailConfigured, loadConfig } = require("./config");
const { Database } = require("./db");
const { HttpError } = require("./errors");
const { PhotosService } = require("./service");

const MAX_JSON_BYTES = 256 * 1024;

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function sendError(res, message, status) {
  if (status >= 400) res.setHeader("Connection", "close"); // the request body may not have been read
  sendJson(res, status, { error: message });
}

function fail(res, err) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (err instanceof HttpError) return sendError(res, err.message, err.status);
  if (err instanceof SyntaxError) return sendError(res, "Invalid JSON.", 400);
  console.error(err);
  return sendError(res, "Server error.", 500);
}

function bearerToken(req) {
  const header = req.headers.authorization || "";
  return /^bearer\s+/i.test(header) ? header.replace(/^bearer\s+/i, "").trim() : "";
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function intParam(value, fallback) {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isNaN(n) ? fallback : n;
}

async function readJson(req) {
  const declared = Number(req.headers["content-length"] || 0);
  if (declared > MAX_JSON_BYTES) throw new HttpError("Request is too large.", 400);
  const chunks = [];
  let total = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    total += chunk.length;
    if (total > MAX_JSON_BYTES) throw new HttpError("Request is too large.", 400);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  const data = text ? JSON.parse(text) : {};
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new HttpError("Send a JSON object.", 400);
  return data;
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function serveStatic(res, pathname, root) {
  let rel;
  try {
    rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1));
  } catch {
    return sendError(res, "Not found.", 404);
  }
  const file = path.resolve(root, rel);
  if (!(file === root || file.startsWith(root + path.sep)) || !isFile(file)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Not found");
  }
  const data = fs.readFileSync(file);
  res.writeHead(200, {
    "Content-Type": MIME_BY_EXT[path.extname(file).toLowerCase()] || "application/octet-stream",
    "Content-Length": data.length,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(data);
}

/** Sends a photo or video. Supports HTTP Range requests so videos can be played and seeked. */
function serveMediaFile(req, res, info, download) {
  const size = info.size;
  let start = 0;
  let end = size - 1;
  let status = 200;
  const range = req.headers.range || "";
  if (range.startsWith("bytes=")) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m && (m[1] || m[2])) {
      if (m[1]) {
        start = Number(m[1]);
        end = m[2] ? Number(m[2]) : size - 1;
      } else {
        start = Math.max(0, size - Number(m[2])); // last N bytes
      }
      end = Math.min(end, size - 1);
      if (start > end || start >= size) {
        res.writeHead(416, { "Content-Range": `bytes */${size}` });
        return res.end();
      }
      status = 206;
    }
  }

  const headers = {
    "Content-Type": info.mime,
    "Content-Length": end - start + 1,
    "Accept-Ranges": "bytes",
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(info.filename)}`,
    "Cache-Control": "private, max-age=600",
    "X-Content-Type-Options": "nosniff",
  };
  if (status === 206) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  res.writeHead(status, headers);

  const stream = fs.createReadStream(info.path, { start, end });
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

async function handleGet(req, res, url, service, staticRoot) {
  const p = url.pathname;
  const q = url.searchParams;
  const token = bearerToken(req);

  if (p === "/api/health") return sendJson(res, 200, { status: "ok", app: "photos" });
  if (p === "/api/auth/me") {
    const user = service.currentUser(token);
    return sendJson(res, 200, { authenticated: Boolean(user), user });
  }

  const fileMatch = /^\/api\/media\/([A-Za-z0-9_]+)\/file$/.exec(p);
  if (fileMatch) {
    // Photo files are served only through short-lived signed links.
    const info = service.fileForSignedRequest(fileMatch[1], q.get("exp") || "", q.get("sig") || "");
    return serveMediaFile(req, res, info, q.get("download") === "1");
  }

  if (!p.startsWith("/api/")) return serveStatic(res, p, staticRoot); // the page itself holds no data

  const user = service.requireUser(token);
  if (p === "/api/storage") return sendJson(res, 200, service.storageSummary(user));
  if (p === "/api/media") {
    return sendJson(res, 200, service.listMedia(
      user,
      q.get("view") || "photos",
      q.get("album_id") || "",
      intParam(q.get("offset"), 0),
      intParam(q.get("limit"), 200),
    ));
  }
  if (p === "/api/albums") return sendJson(res, 200, service.listAlbums(user));
  return sendError(res, "Not found.", 404);
}

async function handlePost(req, res, url, service) {
  const p = url.pathname;
  const token = bearerToken(req);

  if (p === "/api/media/upload") {
    const user = service.requireUser(token); // checked before the body is read
    const length = Number(req.headers["content-length"] || 0);
    const filename = safeDecode(req.headers["x-file-name"] || "");
    const takenAt = req.headers["x-taken-at"] || "";
    const result = await service.upload(user, filename, takenAt, req, length);
    return sendJson(res, 201, result);
  }

  const body = await readJson(req);
  if (p === "/api/auth/signup/send-otp") {
    return sendJson(res, 200, await service.sendSignupOtp(body.full_name, body.email, body.password));
  }
  if (p === "/api/auth/signup") {
    return sendJson(res, 201, await service.signup(body.full_name, body.email, body.password, body.code));
  }
  if (p === "/api/auth/login") return sendJson(res, 200, service.login(body.email, body.password));
  if (p === "/api/auth/login/send-otp") return sendJson(res, 200, await service.sendLoginOtp(body.email));
  if (p === "/api/auth/login/verify-otp") return sendJson(res, 200, service.verifyLoginOtp(body.email, body.code));
  if (p === "/api/auth/logout") {
    service.logout(token);
    return sendJson(res, 200, { ok: true });
  }
  if (p === "/api/auth/forgot") return sendJson(res, 200, await service.forgotPassword(body.email));
  if (p === "/api/auth/verify-otp") return sendJson(res, 200, service.verifyOtp(body.email, body.code));
  if (p === "/api/auth/reset") {
    return sendJson(res, 200, service.resetPassword(body.email, body.code, body.new_password));
  }

  const user = service.requireUser(token);
  if (p === "/api/auth/delete-account") return sendJson(res, 200, service.deleteAccount(user));
  if (p === "/api/media/action") {
    if (!Array.isArray(body.ids)) throw new HttpError("ids must be a list.", 400);
    return sendJson(res, 200, service.mediaAction(user, body.ids, String(body.action ?? ""), String(body.album_id ?? "")));
  }
  if (p === "/api/media/empty-trash") return sendJson(res, 200, service.emptyTrash(user));
  if (p === "/api/albums") return sendJson(res, 201, service.createAlbum(user, body.name));
  if (p === "/api/albums/rename") {
    return sendJson(res, 200, service.renameAlbum(user, String(body.album_id ?? ""), body.name));
  }
  if (p === "/api/albums/delete") return sendJson(res, 200, service.deleteAlbum(user, String(body.album_id ?? "")));
  return sendError(res, "Not found.", 404);
}

async function route(req, res, service, staticRoot) {
  const url = new URL(req.url || "/", "http://localhost");
  if (req.method === "GET") return handleGet(req, res, url, service, staticRoot);
  if (req.method === "POST") return handlePost(req, res, url, service);
  return sendError(res, "Method not allowed.", 405);
}

/**
 * Builds the server without starting it to listen, so tests can use a random port.
 * Returns { server, service, db }.
 */
function createServer(cfg = loadConfig()) {
  const db = new Database(cfg.dbPath);
  const service = new PhotosService(db, cfg);
  const staticRoot = path.resolve(STATIC_DIR);
  const server = http.createServer((req, res) => {
    route(req, res, service, staticRoot).catch((err) => fail(res, err));
  });
  server.requestTimeout = 0; // large uploads over slow connections can take a long time
  server.headersTimeout = 60_000;
  return { server, service, db };
}

function main() {
  const cfg = loadConfig();
  const { server, db } = createServer(cfg);
  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(`Port ${cfg.port} is already in use on ${cfg.host}. Stop the existing server or set PHOTOS_PORT to another port.`);
    } else {
      console.error("Server error:", err.message);
    }
    db.close();
    process.exit(1);
  });
  server.listen(cfg.port, cfg.host, () => {
    const { port } = server.address();
    console.log(`Photos running at http://${cfg.host}:${port}`);
    console.log("Sign in or create an account in the browser to start.");
    if (!isMailConfigured(cfg)) {
      console.log("OTP email is disabled: configure RESEND_API_KEY with a verified sender, or SMTP_HOST, SMTP_USER, and SMTP_PASSWORD in .env.");
    }
  });

  const shutdown = () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
    server.closeAllConnections();
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

module.exports = { createServer };

if (require.main === module) main();
