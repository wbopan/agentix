// Domain error types mapped to HTTP status codes in api/routes.ts.

export class ReadOnlyError extends Error {
  constructor(msg = "This conversation is read-only") { super(msg); }
}

export class BusyError extends Error {
  constructor(msg = "Conversation is busy") { super(msg); }
}

export class ForbiddenError extends Error {
  constructor(msg = "Forbidden") { super(msg); }
}

export class ConflictError extends Error {
  constructor(msg = "Conflict") { super(msg); }
}

export class NotFoundError extends Error {
  constructor(msg = "not found") { super(msg); }
}

export class BodyTooLargeError extends Error {
  constructor(msg = "request body too large") { super(msg); }
}

export class ValidationError extends Error {
  constructor(msg = "invalid request") { super(msg); }
}
