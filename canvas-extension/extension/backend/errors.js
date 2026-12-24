// The app's own errors. Their messages are shown to the user, so they're in plain words and never contain a key.

class AppError extends Error {
  constructor(message = "") {
    super(message);
    this.name = new.target.name;
  }
}

/** Canvas answered with an error status (a text such as "network error" when there was no answer). `url` must already be free of keys. */
export class CanvasError extends AppError {
  constructor(status, url, detail = "") {
    super(`HTTP ${status} for ${url}` + (detail ? `: ${detail}` : ""));
    this.status = status;
    this.url = url;
  }
}

/** Canvas no longer accepts the browser's login (logged out, expired). Stops the whole sync. */
export class SignInError extends AppError {}

/** Something the user has to fix (no Canvas address, wrong setting). The message says what to do. */
export class SetupError extends AppError {}

/** The browser couldn't keep or read the app's data (no room left, say). The message is for the user as it is. */
export class StoreError extends AppError {}

export class FileError extends AppError {}
export class GroupError extends AppError {}
export class QuizError extends AppError {}
export class HandInError extends AppError {}

/** The AI couldn't be used. */
export class AIError extends AppError {
  constructor(message, status = null) {
    super(message);
    this.status = status; // the HTTP status, when there was one
  }
}

export class OfficeError extends AppError {}
export class ImportError extends AppError {}
export class PDFError extends AppError {}
export class ZipNamesError extends AppError {}
export class AIFilesError extends AppError {}
export class AIObligationError extends AppError {}
