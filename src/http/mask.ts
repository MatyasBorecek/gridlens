/**
 * Secret masking. Query parameters and headers whose names look like credentials are replaced with `***` before a
 * URL or a header set reaches an error message or a log.
 */

export const MASK = '***';

const SENSITIVE_NAME = /token|key|secret|password|passwd|auth|signature|credential|session|^sig$/i;
const SENSITIVE_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key']);

/** True for query-parameter names such as `securityToken`, `api_key`, `x-api-key`, `password`. */
export function isSensitiveParam(name: string): boolean {
  return SENSITIVE_NAME.test(name);
}

/** True for header names such as `Authorization`, `x-api-key`, `Cookie`. */
export function isSensitiveHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return SENSITIVE_HEADERS.has(lower) || SENSITIVE_NAME.test(lower);
}

// `#` is a separator too, so fragments such as `#access_token=...` are covered.
const PARAM_FALLBACK = /([?&;#])([^=&#;\s]*)=([^&#;\s]*)/g;

/**
 * Free text (an error message, a response body) with sensitive `name=value` pairs masked wherever they appear, for
 * example inside a URL quoted in the text. Unlike `maskUrl` it never parses or re-serialises anything.
 */
export function maskText(text: string): string {
  return text.replace(PARAM_FALLBACK, (whole, sep: string, name: string) =>
    isSensitiveParam(safeDecode(name)) ? `${sep}${name}=${MASK}` : whole,
  );
}

/** The URL with sensitive query values and any user info (name and password) replaced by `***`. */
export function maskUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return maskText(url);
  }
  if (parsed.password !== '') parsed.password = MASK;
  // A user name in a URL is often a token in disguise; mask it as well.
  if (parsed.username !== '') parsed.username = MASK;
  // Query and fragment are masked in place, so values that are not secret keep their original encoding.
  if (parsed.search !== '') parsed.search = maskText(parsed.search);
  if (parsed.hash !== '') parsed.hash = maskText(parsed.hash);
  return parsed.toString();
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** A copy of the headers with sensitive values replaced by `***`. */
export function maskHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) out[name] = isSensitiveHeader(name) ? MASK : value;
  return out;
}

/** Secret values carried by a request: sensitive query values and sensitive header values. */
export function collectSecrets(url: string, headers: Record<string, string> = {}): string[] {
  const secrets: string[] = [];
  try {
    const parsed = new URL(url);
    for (const part of [parsed.username, parsed.password]) {
      if (part !== '') secrets.push(part, safeDecode(part));
    }
    for (const [name, value] of parsed.searchParams) {
      if (isSensitiveParam(name) && value !== '') secrets.push(value, encodeURIComponent(value));
    }
  } catch {
    // An unparsable URL carries no secret we could identify; maskUrl still masks it textually.
  }
  for (const [name, value] of Object.entries(headers)) {
    if (!isSensitiveHeader(name) || value === '') continue;
    secrets.push(value);
    const scheme = /^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(value);
    if (scheme?.[1] !== undefined) secrets.push(scheme[1]);
  }
  return [...new Set(secrets)].filter((s) => s.length >= 4);
}

/** `text` with every occurrence of each secret replaced by `***`. Secrets shorter than 4 characters are ignored. */
export function maskSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret.length < 4) continue;
    out = out.split(secret).join(MASK);
  }
  return out;
}
