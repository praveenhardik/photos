"use strict";

/** An error that is shown to the person, with the HTTP status to send back. */
class HttpError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

class AuthError extends HttpError {
  constructor(message) {
    super(message, 401);
    this.name = "AuthError";
  }
}

class NotFoundError extends HttpError {
  constructor(message) {
    super(message, 404);
    this.name = "NotFoundError";
  }
}

class QuotaError extends HttpError {
  constructor(message) {
    super(message, 413);
    this.name = "QuotaError";
  }
}

module.exports = { HttpError, AuthError, NotFoundError, QuotaError };
