"use strict";

// End-to-end tests over real HTTP, using a throw-away data folder for each test.
// Run with: npm test

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const { loadConfig } = require("../src/config");
const { createServer } = require("../src/server");

const PNG = Buffer.alloc(512);
Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from([0, 0, 0, 0x0d]),
  Buffer.from("IHDR", "latin1"),
  Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
]).copy(PNG);
const VIDEO = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from("ftypmp42", "latin1"),
  Buffer.from(Array.from({ length: 4000 }, (_, i) => i % 200)),
]);
const ONE_TB = 1024 ** 4;

/** Starts a fresh server on a random port with its own data folder. Cleaned up after the test. */
async function startApp(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "photos-test-"));
  const env = {
    PHOTOS_DATA_DIR: dir,
    PHOTOS_SECRET_KEY: "test-secret-key-0123456789abcdef",
    PHOTOS_PORT: "0",
    ...overrides,
  };
  const cfg = loadConfig(env);
  const { server, service, db } = createServer(cfg);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const app = {
    base: `http://127.0.0.1:${server.address().port}`,
    service,
    db,
    uploadDir: cfg.uploadDir,
    cfg,
  };
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return app;
}

async function call(app, method, urlPath, { body, token, raw, headers } = {}) {
  const h = { ...(headers || {}) };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (raw !== undefined) {
    payload = raw;
  } else if (body !== undefined) {
    h["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(app.base + urlPath, { method, headers: h, body: payload });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString("utf8");
  let parsed = buf;
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = buf;
    }
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

async function getRaw(app, urlPath) {
  const res = await fetch(app.base + urlPath);
  return { status: res.status, body: Buffer.from(await res.arrayBuffer()), headers: res.headers };
}

async function signup(app, email = "ana@example.com", name = "Ana Rao", password = "correct-horse") {
  const send = await call(app, "POST", "/api/auth/signup/send-otp", { body: { full_name: name, email, password } });
  assert.equal(send.status, 200, JSON.stringify(send.body));
  assert.equal(send.body.demo_code, undefined);
  const code = codeFromOutbox(app, email, "verification code");
  const r = await call(app, "POST", "/api/auth/signup", { body: { full_name: name, email, password, code } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { token: r.body.token, user: r.body.user };
}

async function upload(app, token, name, data = PNG, takenAt = "2026-06-01T10:00:00Z", expect = 201) {
  const r = await call(app, "POST", "/api/media/upload", {
    token,
    raw: data,
    headers: {
      "X-File-Name": encodeURIComponent(name),
      "X-Taken-At": takenAt,
      "Content-Type": "application/octet-stream",
    },
  });
  assert.equal(r.status, expect, JSON.stringify(r.body));
  return r.body;
}

async function library(app, token, view = "photos", albumId = "") {
  const q = new URLSearchParams({ view, album_id: albumId, limit: "500" });
  const r = await call(app, "GET", `/api/media?${q}`, { token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.items;
}

function codeFromOutbox(app, email, subjectMatch = "reset code") {
  const mails = app.db.listEmails(email).filter((m) => m.subject.includes(subjectMatch));
  const last = mails[mails.length - 1];
  return /\n\s+(\d{6})\n/.exec(last.body)[1];
}

function tmpPartFiles(app) {
  const dir = path.join(app.uploadDir, "tmp");
  return fs.readdirSync(dir).filter((f) => f.endsWith(".part"));
}

describe("accounts", () => {
  it("any email domain can create an account and sign in", async (t) => {
    const app = await startApp(t);
    for (const email of ["someone@gmail.com", "work.name+tag@company.co.in", "x@localdomain.io"]) {
      const { user } = await signup(app, email);
      assert.equal(user.email, email);
      const r = await call(app, "POST", "/api/auth/login", { body: { email: email.toUpperCase(), password: "correct-horse" } });
      assert.equal(r.status, 200);
      assert.ok(r.body.token);
    }
  });

  it("invalid email and short password are refused", async (t) => {
    const app = await startApp(t);
    let r = await call(app, "POST", "/api/auth/signup/send-otp", { body: { full_name: "A B", email: "not-an-email", password: "correct-horse" } });
    assert.equal(r.status, 400);
    r = await call(app, "POST", "/api/auth/signup/send-otp", { body: { full_name: "A B", email: "a@b.com", password: "short" } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /at least 8/);
  });

  it("registration requires a valid OTP and rejects wrong OTP with WRONG OTP text", async (t) => {
    const smtp = await startMockSmtp(t);
    const app = await startApp(t, smtp.env);
    const noOtp = await call(app, "POST", "/api/auth/signup", {
      body: { full_name: "Ana Rao", email: "ana@example.com", password: "correct-horse" },
    });
    assert.equal(noOtp.status, 400);
    assert.match(noOtp.body.error, /^WRONG OTP/);

    const send = await call(app, "POST", "/api/auth/signup/send-otp", {
      body: { full_name: "Ana Rao", email: "ana@example.com", password: "correct-horse" },
    });
    assert.equal(send.status, 200);
    assert.equal(send.body.sent, true);
    assert.equal(send.body.delivery_mode, "smtp");
    assert.equal(send.body.demo_code, undefined);

    const real = codeFromOutbox(app, "ana@example.com", "verification code");
    const otpMail = smtp.received.find((m) => m.includes("Photos account verification code"));
    assert.ok(otpMail && otpMail.includes(real), "Registration OTP should be sent to the entered email");
    assert.match(otpMail, /to: ana@example\.com/i, "OTP recipient should match the requested email address");

    const wrong = real !== "000000" ? "000000" : "111111";
    const badAttempt = await call(app, "POST", "/api/auth/signup", {
      body: { full_name: "Ana Rao", email: "ana@example.com", password: "correct-horse", code: wrong },
    });
    assert.equal(badAttempt.status, 400);
    assert.match(badAttempt.body.error, /^WRONG OTP/);

    const okAttempt = await call(app, "POST", "/api/auth/signup", {
      body: { full_name: "Ana Rao", email: "ana@example.com", password: "correct-horse", code: real },
    });
    assert.equal(okAttempt.status, 201);
    assert.ok(okAttempt.body.token);
  });

  it("a duplicate email is refused, whatever its capitals", async (t) => {
    const app = await startApp(t);
    await signup(app);
    const r = await call(app, "POST", "/api/auth/signup/send-otp", { body: { full_name: "Other", email: "ANA@example.com", password: "another-pass" } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /already exists/);
  });

  it("a wrong password is refused without saying which part is wrong", async (t) => {
    const app = await startApp(t);
    await signup(app);
    let r = await call(app, "POST", "/api/auth/login", { body: { email: "ana@example.com", password: "wrong-pass" } });
    assert.equal(r.status, 401);
    assert.equal(r.body.error, "Wrong email or password.");
    r = await call(app, "POST", "/api/auth/login", { body: { email: "nobody@example.com", password: "wrong-pass" } });
    assert.equal(r.body.error, "Wrong email or password.");
  });

  it("logout ends the session", async (t) => {
    const app = await startApp(t);
    const { token } = await signup(app);
    await call(app, "POST", "/api/auth/logout", { body: {}, token });
    const me = await call(app, "GET", "/api/auth/me", { token });
    assert.equal(me.body.authenticated, false);
    const media = await call(app, "GET", "/api/media", { token });
    assert.equal(media.status, 401);
  });

  it("delete account removes user, albums, sessions, and media files", async (t) => {
    const app = await startApp(t);
    const anon = await call(app, "POST", "/api/auth/delete-account", { body: {} });
    assert.equal(anon.status, 401);

    const { token } = await signup(app, "ana@example.com");
    const media = (await upload(app, token, "photo.png", PNG)).media;
    const album = await call(app, "POST", "/api/albums", { body: { name: "Trip" }, token });
    await call(app, "POST", "/api/media/action", { body: { ids: [media.id], action: "album_add", album_id: album.body.album.id }, token });

    const del = await call(app, "POST", "/api/auth/delete-account", { body: {}, token });
    assert.equal(del.status, 200);
    assert.equal(del.body.deleted, true);

    assert.equal((await call(app, "GET", "/api/auth/me", { token })).body.authenticated, false);
    assert.equal((await call(app, "POST", "/api/auth/login", { body: { email: "ana@example.com", password: "correct-horse" } })).status, 401);
    assert.equal(app.db.getUserByEmail("ana@example.com"), null);
    const pngs = fs.readdirSync(app.uploadDir, { recursive: true }).filter((f) => String(f).endsWith(".png"));
    assert.deepEqual(pngs, []);
  });
});

describe("signed-out visitors", () => {
  it("every data route refuses anonymous requests and nothing changes", async (t) => {
    const app = await startApp(t);
    const { token } = await signup(app);
    await upload(app, token, "keep.jpg");
    const checks = [
      ["GET", "/api/media"],
      ["GET", "/api/storage"],
      ["GET", "/api/albums"],
      ["POST", "/api/media/action", { ids: ["x"], action: "trash" }],
      ["POST", "/api/media/empty-trash", {}],
      ["POST", "/api/albums", { name: "Hacked" }],
      ["POST", "/api/albums/rename", { album_id: "x", name: "y" }],
      ["POST", "/api/albums/delete", { album_id: "x" }],
    ];
    for (const [method, urlPath, body] of checks) {
      const r = await call(app, method, urlPath, { body: body ?? undefined });
      assert.equal(r.status, 401, `${method} ${urlPath} should need sign-in`);
    }
    const anonUpload = await call(app, "POST", "/api/media/upload", {
      raw: PNG,
      headers: { "X-File-Name": "a.jpg" },
    });
    assert.equal(anonUpload.status, 401);
    const items = await library(app, token);
    assert.equal(items.length, 1);
    const anonTrash = await call(app, "POST", "/api/media/action", { body: { ids: [items[0].id], action: "trash" } });
    assert.equal(anonTrash.status, 401);
    assert.equal((await library(app, token)).length, 1);
  });

  it("photo files need a fresh signed link", async (t) => {
    const app = await startApp(t);
    const { token } = await signup(app);
    const item = (await upload(app, token, "p.jpg")).media;
    assert.equal((await getRaw(app, item.url.split("?")[0])).status, 401);
    assert.equal((await getRaw(app, item.url.replace("sig=", "sig=00"))).status, 401);
    const ok = await getRaw(app, item.url);
    assert.equal(ok.status, 200);
    assert.ok(ok.body.equals(PNG));
  });
});

describe("public pages", () => {
  it("the sign-in page loads without an account but shows no data", async (t) => {
    const app = await startApp(t);
    const page = await getRaw(app, "/");
    assert.equal(page.status, 200);
    assert.ok(page.body.includes('id="authScreen"'));
    assert.ok(page.body.includes('data-pw-for="signupPassword"'));
    assert.ok(page.body.includes('data-pw-for="signupConfirm"'));
    assert.ok(page.body.includes('data-pw-for="loginPassword"'));
    assert.ok(page.body.includes('data-pw-for="resetPassword"'));
    assert.ok(page.body.includes('id="otpLoginView"'));
    assert.ok(page.body.includes('id="otpLoginSendForm"'));
    assert.ok(page.body.includes('id="otpLoginVerifyForm"'));
    assert.ok(page.body.includes('id="menuBtn"'));
    assert.ok(page.body.includes('id="accountMenu"'));
    assert.ok(page.body.includes('id="logoutBtn"'));
    assert.ok(page.body.includes('id="deleteAccountBtn"'));
    assert.match(page.headers.get("content-type"), /text\/html/);
    assert.equal((await getRaw(app, "/app.js?v=photos-1")).status, 200);
    assert.equal((await getRaw(app, "/no-such-file.txt")).status, 404);
    assert.notEqual((await getRaw(app, "/../server.js")).status, 200);
  });
});

describe("upload and library", () => {
  it("upload, list, storage and signed file", async (t) => {
    const app = await startApp(t);
    const { token } = await signup(app);
    const res = await upload(app, token, "beach.png", PNG, "2026-05-02T09:30:00+05:30");
    assert.equal(res.duplicate, false);
    const media = res.media;
    assert.equal(media.kind, "photo");
    assert.equal(media.taken_at, "2026-05-02T04:00:00.000Z");
    const items = await library(app, token);
    assert.deepEqual(items.map((i) => i.filename), ["beach.png"]);
    const file = await getRaw(app, media.url);
    assert.ok(file.body.equals(PNG));
    assert.equal(file.headers.get("content-type"), "image/png");
    const dl = await getRaw(app, media.download_url);
    assert.match(dl.headers.get("content-disposition"), /attachment/);
    const storage = await call(app, "GET", "/api/storage", { token });
    assert.equal(storage.body.used_bytes, PNG.length);
    assert.equal(storage.body.limit_bytes, ONE_TB);
    assert.equal(storage.body.photos, 1);
  });

  it("the storage limit is one terabyte", async (t) => {
    const app = await startApp(t);
    const { token } = await signup(app);
    const storage = await call(app, "GET", "/api/storage", { token });
    assert.equal(storage.body.limit_bytes, ONE_TB);
  });

  it("a duplicate upload is detected and not stored twice", async (t) => {
    const app = await startApp(t);
    const { token } = await signup(app);
    await upload(app, token, "one.jpg");
    const res = await upload(app, token, "copy.jpg");
    assert.equal(res.duplicate, true);
    assert.equal((await library(app, token)).length, 1);
    assert.equal(tmpPartFiles(app).length, 0);
  });

  it("unsupported types and empty files are refused", async (t) => {
    const app = await startApp(t);
    const { token } = await signup(app);
    let res = await upload(app, token, "script.html", Buffer.from("<script>alert(1)</script>"), undefined, 400);
    assert.match(res.error, /not supported/);
    res = await upload(app, token, "empty.jpg", Buffer.alloc(0), undefined, 400);
    assert.match(res.error, /empty/);
  });

  it("a full storage is refused before the file is stored", async (t) => {
    const app = await startApp(t, { PHOTOS_STORAGE_LIMIT_BYTES: String(PNG.length + 10) });
    const { token } = await signup(app);
    await upload(app, token, "first.jpg");
    const bigger = Buffer.concat([PNG.subarray(0, PNG.length - 1), Buffer.from("Z")]);
    const res = await upload(app, token, "second.jpg", bigger, undefined, 413);
    assert.match(res.error, /storage is full/);
    assert.equal((await library(app, token)).length, 1);
    assert.equal(tmpPartFiles(app).length, 0);
  });

  it("range requests work for video seeking", async (t) => {
    const app = await startApp(t);
    const { token } = await signup(app);
    const media = (await upload(app, token, "clip.mp4", VIDEO)).media;
    let r = await fetch(app.base + media.url, { headers: { Range: "bytes=10-19" } });
    assert.equal(r.status, 206);
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(VIDEO.subarray(10, 20)));
    assert.equal(r.headers.get("content-range"), `bytes 10-19/${VIDEO.length}`);
    r = await fetch(app.base + media.url, { headers: { Range: "bytes=-5" } });
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(VIDEO.subarray(VIDEO.length - 5)));
  });
});

describe("organising", () => {
  it("favourites, trash, restore and delete forever", async (t) => {
    const app = await startApp(t);
    const { token } = await signup(app);
    const a = (await upload(app, token, "a.jpg", PNG)).media;
    const b = (await upload(app, token, "b.jpg", Buffer.concat([PNG, Buffer.from("b")]))).media;
    await call(app, "POST", "/api/media/action", { body: { ids: [a.id], action: "favorite" }, token });
    assert.deepEqual((await library(app, token, "favorites")).map((i) => i.id), [a.id]);

    await call(app, "POST", "/api/media/action", { body: { ids: [b.id], action: "trash" }, token });
    assert.deepEqual((await library(app, token)).map((i) => i.id), [a.id]);
    assert.deepEqual((await library(app, token, "trash")).map((i) => i.id), [b.id]);

    // Trashed photos still count against storage until they are deleted forever.
    let storage = await call(app, "GET", "/api/storage", { token });
    assert.equal(storage.body.used_bytes, PNG.length * 2 + 1);

    await call(app, "POST", "/api/media/action", { body: { ids: [b.id], action: "restore" }, token });
    assert.equal((await library(app, token)).length, 2);

    await call(app, "POST", "/api/media/action", { body: { ids: [b.id], action: "trash" }, token });
    const del = await call(app, "POST", "/api/media/action", { body: { ids: [b.id], action: "delete" }, token });
    assert.equal(del.status, 200);
    assert.deepEqual(await library(app, token, "trash"), []);
    storage = await call(app, "GET", "/api/storage", { token });
    assert.equal(storage.body.used_bytes, PNG.length);
    assert.equal((await getRaw(app, b.url)).status, 404);
  });

  it("delete forever needs the item in the trash first", async (t) => {
    const app = await startApp(t);
    const { token } = await signup(app);
    const a = (await upload(app, token, "a.jpg")).media;
    const r = await call(app, "POST", "/api/media/action", { body: { ids: [a.id], action: "delete" }, token });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /trash/);
  });

  it("albums: add, remove, rename, and deleting an album keeps the photos", async (t) => {
    const app = await startApp(t);
    const { token } = await signup(app);
    const a = (await upload(app, token, "a.jpg")).media;
    const b = (await upload(app, token, "b.jpg", Buffer.concat([PNG, Buffer.from("b")]))).media;
    const created = await call(app, "POST", "/api/albums", { body: { name: "Goa trip" }, token });
    assert.equal(created.status, 201);
    const albumId = created.body.album.id;
    await call(app, "POST", "/api/media/action", { body: { ids: [a.id, b.id], action: "album_add", album_id: albumId }, token });
    assert.equal((await library(app, token, "album", albumId)).length, 2);
    let albums = await call(app, "GET", "/api/albums", { token });
    assert.equal(albums.body.albums[0].item_count, 2);
    assert.notEqual(albums.body.albums[0].cover, null);

    await call(app, "POST", "/api/media/action", { body: { ids: [b.id], action: "album_remove", album_id: albumId }, token });
    assert.equal((await library(app, token, "album", albumId)).length, 1);

    const renamed = await call(app, "POST", "/api/albums/rename", { body: { album_id: albumId, name: "Goa 2026" }, token });
    assert.equal(renamed.status, 200);
    albums = await call(app, "GET", "/api/albums", { token });
    assert.equal(albums.body.albums[0].name, "Goa 2026");

    const deleted = await call(app, "POST", "/api/albums/delete", { body: { album_id: albumId }, token });
    assert.equal(deleted.status, 200);
    assert.equal((await library(app, token)).length, 2); // photos are kept
  });

  it("unknown actions and an empty selection are refused", async (t) => {
    const app = await startApp(t);
    const { token } = await signup(app);
    let r = await call(app, "POST", "/api/media/action", { body: { ids: [], action: "trash" }, token });
    assert.equal(r.status, 400);
    r = await call(app, "POST", "/api/media/action", { body: { ids: ["x"], action: "explode" }, token });
    assert.equal(r.status, 400);
  });

  it("empty trash removes the files from disk", async (t) => {
    const app = await startApp(t);
    const { token } = await signup(app);
    const a = (await upload(app, token, "a.jpg")).media;
    await call(app, "POST", "/api/media/action", { body: { ids: [a.id], action: "trash" }, token });
    const r = await call(app, "POST", "/api/media/empty-trash", { body: {}, token });
    assert.equal(r.body.count, 1);
    const pngs = fs.readdirSync(app.uploadDir, { recursive: true }).filter((f) => String(f).endsWith(".png"));
    assert.deepEqual(pngs, []);
  });
});

describe("isolation between accounts", () => {
  it("one account cannot see or change another account's photos", async (t) => {
    const app = await startApp(t);
    const ana = (await signup(app, "ana@example.com")).token;
    const ben = (await signup(app, "ben@example.org")).token;
    const photo = (await upload(app, ana, "private.jpg")).media;
    assert.deepEqual(await library(app, ben), []);
    let r = await call(app, "POST", "/api/media/action", { body: { ids: [photo.id], action: "trash" }, token: ben });
    assert.equal(r.status, 404);
    const album = await call(app, "POST", "/api/albums", { body: { name: "Mine" }, token: ben });
    const albumId = album.body.album.id;
    r = await call(app, "POST", "/api/media/action", { body: { ids: [photo.id], action: "album_add", album_id: albumId }, token: ben });
    assert.equal(r.status, 404);
    r = await call(app, "GET", `/api/media?view=album&album_id=${albumId}`, { token: ana });
    assert.equal(r.status, 404);
    assert.equal((await library(app, ana)).length, 1);
  });
});

async function startMockSmtp(t) {
  const received = [];
  const smtpServer = net.createServer((sock) => {
    let buf = "";
    let readingData = false;
    let mailData = "";
    sock.write("220 mock-smtp ESMTP\r\n");
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (true) {
        if (readingData) {
          const endIdx = buf.indexOf("\r\n.\r\n");
          if (endIdx < 0) break;
          mailData += buf.slice(0, endIdx);
          buf = buf.slice(endIdx + 5);
          readingData = false;
          received.push(mailData);
          mailData = "";
          sock.write("250 OK\r\n");
          continue;
        }
        const nl = buf.indexOf("\r\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO") || upper.startsWith("HELO")) sock.write("250-mock-smtp\r\n250 AUTH PLAIN LOGIN\r\n");
        else if (upper.startsWith("AUTH PLAIN")) sock.write("235 Authentication successful\r\n");
        else if (upper.startsWith("MAIL FROM") || upper.startsWith("RCPT TO")) sock.write("250 OK\r\n");
        else if (upper === "DATA") { readingData = true; sock.write("354 End data with <CR><LF>.<CR><LF>\r\n"); }
        else if (upper === "QUIT") { sock.write("221 Bye\r\n"); sock.end(); }
        else sock.write("250 OK\r\n");
      }
    });
  });
  await new Promise((resolve) => smtpServer.listen(0, "127.0.0.1", resolve));
  t.after(() => smtpServer.close());
  return {
    received,
    env: {
      SMTP_HOST: "127.0.0.1",
      SMTP_PORT: String(smtpServer.address().port),
      SMTP_USER: "sender@example.com",
      SMTP_PASSWORD: "secret",
      SMTP_FROM: "sender@example.com",
      SMTP_USE_TLS: "0",
    },
  };
}

describe("password reset", () => {
  it("forgot password sends OTP to registered mail without showing demo OTP, then reset signs out old sessions", async (t) => {
    const smtp = await startMockSmtp(t);
    const app = await startApp(t, smtp.env);
    const { token } = await signup(app);
    const forgot = await call(app, "POST", "/api/auth/forgot", { body: { email: "ana@example.com" } });
    assert.equal(forgot.status, 200);
    assert.equal(forgot.body.sent, true);
    assert.equal(forgot.body.delivery_mode, "smtp");
    assert.equal(forgot.body.demo_code, undefined);

    const code = codeFromOutbox(app, "ana@example.com");
    assert.match(code, /^\d{6}$/);
    const otpMail = smtp.received.find((m) => m.includes("Photos password reset code"));
    assert.ok(otpMail && otpMail.includes(code), "OTP should be received in the registered email");

    const verifyWrong = await call(app, "POST", "/api/auth/verify-otp", {
      body: { email: "ana@example.com", code: code !== "000000" ? "000000" : "111111" },
    });
    assert.equal(verifyWrong.status, 400);
    assert.match(verifyWrong.body.error, /^WRONG OTP/);

    const verifyOk = await call(app, "POST", "/api/auth/verify-otp", { body: { email: "ana@example.com", code } });
    assert.equal(verifyOk.status, 200);
    assert.equal(verifyOk.body.valid, true);
    assert.equal(verifyOk.body.message, "SUCCESS OTP");

    const reset = await call(app, "POST", "/api/auth/reset", { body: { email: "ana@example.com", code, new_password: "brand-new-pass" } });
    assert.equal(reset.status, 200);
    let login = await call(app, "POST", "/api/auth/login", { body: { email: "ana@example.com", password: "correct-horse" } });
    assert.equal(login.status, 401);
    login = await call(app, "POST", "/api/auth/login", { body: { email: "ana@example.com", password: "brand-new-pass" } });
    assert.equal(login.status, 200);
    const old = await call(app, "GET", "/api/media", { token });
    assert.equal(old.status, 401); // the old session ended
  });

  it("wrong codes are counted, then blocked, with WRONG OTP error text", async (t) => {
    const smtp = await startMockSmtp(t);
    const app = await startApp(t, smtp.env);
    await signup(app);
    const forgot = await call(app, "POST", "/api/auth/forgot", { body: { email: "ana@example.com" } });
    assert.equal(forgot.status, 200);
    assert.equal(forgot.body.demo_code, undefined);
    const real = codeFromOutbox(app, "ana@example.com");
    const wrong = real !== "000000" ? "000000" : "111111";
    const attempt = (code) => call(app, "POST", "/api/auth/reset", { body: { email: "ana@example.com", code, new_password: "brand-new-pass" } });

    const badFormat = await attempt("123");
    assert.equal(badFormat.status, 400);
    assert.match(badFormat.body.error, /^WRONG OTP/);

    for (let i = 0; i < 4; i += 1) {
      const r = await attempt(wrong);
      assert.equal(r.status, 400);
      assert.match(r.body.error, /^WRONG OTP/);
    }
    const fifth = await attempt(wrong);
    assert.match(fifth.body.error, /^WRONG OTP/);
    assert.match(fifth.body.error, /Too many/);
    const real2 = await attempt(real);
    assert.equal(real2.status, 400); // the code was burned
    assert.match(real2.body.error, /^WRONG OTP/);
  });

  it("forgot password answers the same for unknown emails and sends nothing", async (t) => {
    const smtp = await startMockSmtp(t);
    const app = await startApp(t, smtp.env);
    await signup(app);
    const known = (await call(app, "POST", "/api/auth/forgot", { body: { email: "ana@example.com" } })).body;
    const countBefore = smtp.received.length;
    const unknownRes = await call(app, "POST", "/api/auth/forgot", { body: { email: "ghost@example.com" } });
    assert.equal(unknownRes.status, 200);
    assert.deepEqual(Object.keys(known).sort(), Object.keys(unknownRes.body).sort());
    assert.equal(known.message, unknownRes.body.message);
    assert.equal(unknownRes.body.sent, true);
    assert.equal(unknownRes.body.demo_code, undefined);
    assert.equal(smtp.received.length, countBefore);
    const reset = await call(app, "POST", "/api/auth/reset", {
      body: { email: "ghost@example.com", code: "123456", new_password: "brand-new-pass" },
    });
    assert.equal(reset.status, 400); // a made-up code never works
    assert.match(reset.body.error, /^WRONG OTP/);
    assert.deepEqual(app.db.listEmails("ghost@example.com"), []);
  });

  it("reports when SMTP is not set and reports SMTP delivery failures", async (t) => {
    const unconfigured = await startApp(t);
    const noSmtpSignup = await call(unconfigured, "POST", "/api/auth/signup/send-otp", {
      body: { full_name: "Ana Rao", email: "new@example.com", password: "correct-horse" },
    });
    assert.equal(noSmtpSignup.status, 200);
    assert.equal(noSmtpSignup.body.sent, false);
    assert.match(noSmtpSignup.body.message, /Email was not sent because no mail provider is configured/);

    await signup(unconfigured, "ana@example.com");
    const noSmtp = await call(unconfigured, "POST", "/api/auth/forgot", { body: { email: "ana@example.com" } });
    assert.equal(noSmtp.status, 200);
    assert.equal(noSmtp.body.sent, false);
    assert.equal(noSmtp.body.delivery_mode, "local_demo");
    assert.match(noSmtp.body.message, /Email was not sent because no mail provider is configured/);
    assert.equal(noSmtp.body.demo_code, undefined);
    const localCode = codeFromOutbox(unconfigured, "ana@example.com");
    assert.match(localCode, /^\d{6}$/);
    const verifyLocal = await call(unconfigured, "POST", "/api/auth/verify-otp", {
      body: { email: "ana@example.com", code: localCode },
    });
    assert.equal(verifyLocal.status, 200);
    assert.equal(verifyLocal.body.message, "SUCCESS OTP");

    const brokenApp = await startApp(t, {
      SMTP_HOST: "127.0.0.1",
      SMTP_PORT: "1",
      SMTP_USER: "sender@example.com",
      SMTP_PASSWORD: "secret",
      SMTP_USE_TLS: "0",
    });
    const failedSignup = await call(brokenApp, "POST", "/api/auth/signup/send-otp", {
      body: { full_name: "Ana Rao", email: "ana@example.com", password: "correct-horse" },
    });
    assert.equal(failedSignup.status, 502);
    assert.match(failedSignup.body.error, /Could not send OTP to mail/);
    assert.match(
      brokenApp.service.formatMailError("535-5.7.8 Username and Password not accepted"),
      /Google rejected SMTP authentication.*current 16-character Google App Password/s,
    );

    brokenApp.db.createUser("usr_broken_1", "ana@example.com", "Ana Rao", "hash", new Date().toISOString());
    const failedForgot = await call(brokenApp, "POST", "/api/auth/forgot", { body: { email: "ana@example.com" } });
    assert.equal(failedForgot.status, 502);
    assert.match(failedForgot.body.error, /Could not send OTP to mail/);
  });

  it("loadConfig infers Gmail SMTP host when SMTP_USER is @gmail.com", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "photos-cfg-"));
    try {
      const cfg = loadConfig({
        PHOTOS_DATA_DIR: dir,
        PHOTOS_SECRET_KEY: "test-secret",
        SMTP_USER: "user@gmail.com",
        SMTP_PASSWORD: "app-password",
      });
      assert.equal(cfg.smtp.host, "smtp.gmail.com");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("login with email OTP", () => {
  it("sends 6-digit OTP (5-minute expiration) via Nodemailer SMTP and signs in on valid code", async (t) => {
    const smtp = await startMockSmtp(t);
    const app = await startApp(t, smtp.env);
    await signup(app, "ana@example.com");

    const sendRes = await call(app, "POST", "/api/auth/login/send-otp", { body: { email: "ana@example.com" } });
    assert.equal(sendRes.status, 200);
    assert.equal(sendRes.body.sent, true);
    assert.equal(sendRes.body.delivery_mode, "smtp");
    assert.equal(sendRes.body.expires_in_seconds, 300);
    assert.equal(sendRes.body.demo_code, undefined);

    const code = codeFromOutbox(app, "ana@example.com", "sign-in OTP code");
    assert.match(code, /^\d{6}$/);
    const mail = smtp.received.find((m) => m.includes("Photos sign-in OTP code"));
    assert.ok(mail && mail.includes(code), "Login OTP should be sent via SMTP");

    // Wrong OTP shows WRONG OTP and counts attempts
    const wrong = code !== "000000" ? "000000" : "111111";
    const bad = await call(app, "POST", "/api/auth/login/verify-otp", { body: { email: "ana@example.com", code: wrong } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /^WRONG OTP/);

    // Unknown email answers the same and sends nothing
    const countBefore = smtp.received.length;
    const ghost = await call(app, "POST", "/api/auth/login/send-otp", { body: { email: "ghost@example.com" } });
    assert.equal(ghost.status, 200);
    assert.equal(ghost.body.expires_in_seconds, 300);
    assert.equal(smtp.received.length, countBefore);

    // Valid OTP signs the user in and burns the OTP
    const ok = await call(app, "POST", "/api/auth/login/verify-otp", { body: { email: "ana@example.com", code } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.message, "SUCCESS OTP");
    assert.ok(ok.body.token);
    const me = await call(app, "GET", "/api/auth/me", { token: ok.body.token });
    assert.equal(me.body.authenticated, true);
    assert.equal(me.body.user.email, "ana@example.com");

    // Reusing the same OTP fails
    const reuse = await call(app, "POST", "/api/auth/login/verify-otp", { body: { email: "ana@example.com", code } });
    assert.equal(reuse.status, 400);
    assert.match(reuse.body.error, /^WRONG OTP/);
  });

  it("rejects expired login OTPs after 5 minutes", async (t) => {
    const smtp = await startMockSmtp(t);
    const app = await startApp(t, smtp.env);
    await signup(app, "ana@example.com");
    await call(app, "POST", "/api/auth/login/send-otp", { body: { email: "ana@example.com" } });
    const code = codeFromOutbox(app, "ana@example.com", "sign-in OTP code");

    // Force expiration in DB to simulate >5 minutes elapsed
    app.db.run("UPDATE login_otps SET expires_at = ? WHERE email = ?", [new Date(Date.now() - 1000).toISOString(), "ana@example.com"]);
    const expired = await call(app, "POST", "/api/auth/login/verify-otp", { body: { email: "ana@example.com", code } });
    assert.equal(expired.status, 400);
    assert.match(expired.body.error, /expired/i);
  });

  it("delivers signup, reset, and login OTPs via Resend to the entered email", async (t) => {
    const payloads = [];
    const resendMock = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        payloads.push({ auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "re_test_123" }));
      });
    });
    await new Promise((resolve) => resendMock.listen(0, "127.0.0.1", resolve));
    t.after(() => resendMock.close());

    const app = await startApp(t, {
      RESEND_API_KEY: "re_test_key",
      RESEND_FROM: "Photos <noreply@example.com>",
      RESEND_API_URL: `http://127.0.0.1:${resendMock.address().port}/emails`,
    });
    await signup(app, "ana@example.com");

    const signupCode = codeFromOutbox(app, "ana@example.com", "verification code");
    const signupMail = payloads.find((p) => p.body.subject === "Photos account verification code");
    assert.ok(signupMail, "Resend API should receive the registration OTP email");
    assert.deepEqual(signupMail.body.to, ["ana@example.com"]);
    assert.ok(signupMail.body.text.includes(signupCode));

    const forgot = await call(app, "POST", "/api/auth/forgot", { body: { email: "ana@example.com" } });
    assert.equal(forgot.status, 200);
    assert.equal(forgot.body.sent, true);
    assert.equal(forgot.body.delivery_mode, "resend");
    const resetCode = codeFromOutbox(app, "ana@example.com");
    const resetMail = payloads.find((p) => p.body.subject === "Photos password reset code");
    assert.ok(resetMail, "Resend API should receive the password-reset OTP email");
    assert.deepEqual(resetMail.body.to, ["ana@example.com"]);
    assert.ok(resetMail.body.text.includes(resetCode));

    const sendRes = await call(app, "POST", "/api/auth/login/send-otp", { body: { email: "ana@example.com" } });
    assert.equal(sendRes.status, 200);
    assert.equal(sendRes.body.sent, true);
    assert.equal(sendRes.body.delivery_mode, "resend");

    const code = codeFromOutbox(app, "ana@example.com", "sign-in OTP code");
    const sent = payloads.find((p) => p.body.subject === "Photos sign-in OTP code");
    assert.ok(sent, "Resend API should receive the sign-in OTP email");
    assert.equal(sent.auth, "Bearer re_test_key");
    assert.deepEqual(sent.body.to, ["ana@example.com"]);
    assert.ok(sent.body.text.includes(code));

    const ok = await call(app, "POST", "/api/auth/login/verify-otp", { body: { email: "ana@example.com", code } });
    assert.equal(ok.status, 200);
    assert.ok(ok.body.token);
  });
});
