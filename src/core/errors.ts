/**
 * Error hierarchy of gridlens (design §4.6). Every error thrown on purpose by the library is a `GridlensError`.
 * Messages never contain secrets: HTTP errors carry URLs that were masked before the error was built.
 */
export class GridlensError extends Error {
  /** Stable machine-readable code, e.g. `HTTP_ERROR`. */
  readonly code: string;

  constructor(message: string, code = 'GRIDLENS_ERROR', options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** Missing or invalid configuration, for example an API key that is not set. */
export class ConfigError extends GridlensError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, 'CONFIG_ERROR', options);
  }
}

/**
 * A request failed: a non-success HTTP status, a network error or a timeout. `status` is `null` when no response
 * arrived. `url` is always masked (no tokens or keys).
 */
export class HttpError extends GridlensError {
  readonly status: number | null;
  readonly url: string;

  constructor(
    message: string,
    details: { status: number | null; url: string; code?: string },
    options?: { cause?: unknown },
  ) {
    super(message, details.code ?? 'HTTP_ERROR', options);
    this.status = details.status;
    this.url = details.url;
  }
}

/**
 * The source keeps refusing requests (HTTP 429) or asks the client to wait longer than allowed. The client gives up
 * instead of retrying, because some sources extend a ban when a client keeps knocking.
 */
export class RateLimitError extends HttpError {
  /** How long the source asked to wait, when it said so. */
  readonly retryAfterMs: number | null;

  constructor(message: string, details: { status: number | null; url: string; retryAfterMs: number | null }) {
    super(message, { status: details.status, url: details.url, code: 'RATE_LIMIT' });
    this.retryAfterMs = details.retryAfterMs;
  }
}

/** The source answered that it has nothing for this query. Not a failure for the CLI: it is an empty result. */
export class NoDataError extends GridlensError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, 'NO_DATA', options);
  }
}

/** A response or a value could not be understood, or a series breaks the model's invariants. */
export class ParseError extends GridlensError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, 'PARSE_ERROR', options);
  }
}

/** An operation would publish data whose licence does not allow it. */
export class LicenceError extends GridlensError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, 'LICENCE_ERROR', options);
  }
}
