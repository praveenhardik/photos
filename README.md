# Photos

A Google Photos style photo and video library. Anyone can create an account with any email address.
Every account gets 1 TB of storage. Nothing can be seen, uploaded or changed without signing in.

Built with Node.js only. The database uses Node's built-in SQLite, so there is nothing to compile.
The one extra package is `nodemailer`, used to send real emails.

## Requirements

- **Node.js 22.13 or newer** (Node 22 LTS or Node 24). Check with `node -v`.
  Download from https://nodejs.org if you need it.

## Setup and run

```
npm install
npm run dev
```

Then open **http://127.0.0.1:8000** in your browser.

- `npm run dev` restarts the server automatically when you change a file in `src/`.
- `npm start` runs the server without auto-restart, for normal use.
- `npm test` runs the test suite (23 tests, uses a temporary data folder).

To use another port on Windows PowerShell:

```
$env:PHOTOS_PORT=8080; npm run dev
```

On macOS or Linux:

```
PHOTOS_PORT=8080 npm run dev
```

## Settings (optional environment variables)

| Variable | Default | Purpose |
| --- | --- | --- |
| `PHOTOS_PORT` | `8000` | Port to listen on. |
| `PHOTOS_HOST` | `127.0.0.1` | Address to listen on. Use `0.0.0.0` to allow other computers on your network. |
| `PHOTOS_DATA_DIR` | `./data` | Folder for the database, uploaded files and the secret key. |
| `PHOTOS_STORAGE_LIMIT_BYTES` | 1 TB | Storage per account, in bytes. |
| `PHOTOS_MAX_UPLOAD_BYTES` | 8 GB | Largest single file. |
| `PHOTOS_SECRET_KEY` | created once, saved in `data/secret.key` | Signs photo links. |
| `RESEND_API_KEY`, `RESEND_FROM` | empty | Send email through Resend; `RESEND_FROM` must be a verified sender for delivery to arbitrary recipients. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`, `SMTP_USE_TLS` | empty | Send email through an SMTP provider. |

### Real emails

To send real OTP emails, copy `.env.example` to `.env`, then configure **one** provider:

- **Resend:** set `RESEND_API_KEY` and `RESEND_FROM`. The sender address/domain must be verified
  with Resend to deliver to arbitrary recipient addresses. Resend's `onboarding@resend.dev` sender
  is only suitable for testing with the account's own verified email.
- **SMTP:** set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, and optionally `SMTP_FROM`.
  For Gmail, use `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=587`, your Gmail address as `SMTP_USER`,
  and a 16-character Google App Password as `SMTP_PASSWORD` (not your normal Google password).
  `SMTP_FROM` defaults to `SMTP_USER`.

For a **Microsoft 365 work mailbox**, use `SMTP_HOST=smtp.office365.com`, `SMTP_PORT=587`,
`SMTP_USER` set to the full mailbox address, `SMTP_FROM` set to that same address, and
`SMTP_USE_TLS=1`. The mailbox and tenant must allow Authenticated SMTP and password-based SMTP
authentication. This app's Nodemailer configuration currently uses username/password authentication;
it does not implement Microsoft OAuth. Microsoft may block password authentication based on tenant
policy, in which case use Resend or add an OAuth-based mail transport. See Microsoft's
[SMTP AUTH guidance](https://learn.microsoft.com/en-us/exchange/clients-and-mobile-in-exchange-online/authenticated-client-smtp-submission)
and [Microsoft 365 application setup guide](https://learn.microsoft.com/en-us/exchange/mail-flow-best-practices/how-to-set-up-a-multifunction-device-or-application-to-send-email-using-microsoft-365-or-office-365).

Restart the app after editing `.env`. If neither provider is configured, OTPs are not emailed; the
app reports this in the browser and the server prints a startup warning. Never share provider API
keys or passwords in chat.

Alternatively, set SMTP variables in PowerShell:

```
$env:SMTP_HOST="smtp.gmail.com"; $env:SMTP_PORT="587"; $env:SMTP_USER="you@gmail.com"; $env:SMTP_PASSWORD="your-app-password"; $env:SMTP_FROM="you@gmail.com"; npm start
```

## What it does

- **Accounts:** create an account or sign in with any valid email address. Passwords are hashed with
  PBKDF2 (200,000 rounds). Sessions last 30 days and end on sign-out or after a password reset.
- **Forgot password:** on the sign-in page, enter your email to receive a 6-digit code (valid 10 minutes,
  5 tries). The answer is the same whether or not an account exists.
- **Storage:** 1 TB per account. An upload that would go over the limit is refused before the file is
  stored. Trashed items count until they are deleted forever.
- **Library:** photos and videos grouped by day, newest first. Open an item to view it, move between
  items with the arrow keys, play and seek videos, download, or move to trash.
- **Upload:** use the Upload button or drag and drop files onto the page. Progress is shown for each file.
  An identical file already in your library is recognised and not stored twice.
- **Select:** tick several items to favourite them, add them to an album, remove them from an album,
  move them to trash, restore them, or delete them forever.
- **Favourites, Albums, Trash:** create, rename and delete albums (deleting an album keeps its photos).
  Restore items from the trash or empty it.
- **Security:** every data route needs a signed-in session. Photo files are served only through links
  that expire after 15 minutes. Each account sees only its own photos and albums.

## Project layout

```
package.json        scripts (start, dev, test) and dependencies
src/config.js       settings, accepted file types, data folder and secret key
src/db.js           SQLite schema and queries
src/service.js      sign-in, reset codes, storage quota, uploads, albums, signed links, email
src/server.js       HTTP routes, file streaming with Range support, serves the page
src/errors.js       error types with HTTP status codes
static/             the web page (index.html, app.js, styles.css) - plain JavaScript, no framework
tests/photos.test.js  end-to-end tests over real HTTP
```

## Limits to know about

- Uploads are checked by file extension only, not by reading the file contents.
- There are no generated thumbnails, so the grid loads full-size files. Large libraries load slowly
  on slow connections.
- "Taken" time comes from the file's date sent by the browser. Photo metadata (EXIF) is not read.
- No sharing with other people, no face or place search, and no automatic video conversion.
- Designed to run on one machine or a private network. Put it behind HTTPS before exposing it to the
  internet.
