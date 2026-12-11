/**
 * Secret redaction (M1-3).
 *
 * The harness talks about credentials: the bridge names the file it reads a
 * key from, a gateway answers with a token inside a URL, the CLI prints the
 * environment in a diagnostic line. None of that may end up in the event
 * stream, in the log or in an error message the user sees.
 *
 * The redaction works by shape, not by a list of known secrets. A value that
 * looks like a key is masked wherever it appears, so a secret the hub has
 * never seen is masked too.
 *
 * Two sides are covered. The name says what the value is (GITHUB_TOKEN,
 * NPM_TOKEN, apiKey, x-api-key) and the value says what it is (sk-, ghp_,
 * npm_, xoxb-, AKIA, eyJ). The same name rules serve the text and the
 * structured form, so a key that is masked in a log line is masked in an
 * object of the event stream as well.
 *
 * The rules are deliberately careful about what they call a secret. A field
 * that ends in KEY is not a secret on its own: "public_key" and "monkey" are
 * ordinary names, and masking them would only teach the reader to ignore
 * the mask. A name is a secret when it carries a secret word (TOKEN,
 * SECRET, PASSWORD, PASSPHRASE, CREDENTIAL) or one of the known shapes
 * (api key, access token, private key, client secret).
 */

/** What a masked value is replaced with. */
export const REDACTED = '[redacted]';

/**
 * The words that make the end of a name a secret.
 *
 * The word must be the end of the name: "tokens" and "passwordless" are
 * ordinary names.
 */
const SECRET_ENDING = /(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?)$/i;

/**
 * The shapes that are a secret wherever they appear in a name.
 *
 * The compound may be written with a dash, an underscore or nothing at all:
 * api_key, api-key and apiKey are the same name.
 */
const SECRET_COMPOUND =
  /API[-_ ]?KEY|APIKEY|AUTH[-_ ]?TOKEN|ACCESS[-_ ]?TOKEN|REFRESH[-_ ]?TOKEN|ID[-_ ]?TOKEN|SESSION[-_ ]?TOKEN|BEARER[-_ ]?TOKEN|CLIENT[-_ ]?SECRET|APP[-_ ]?SECRET|SECRET[-_ ]?KEY|PRIVATE[-_ ]?KEY|SIGNING[-_ ]?KEY|SECRET[-_ ]?TOKEN/i;

/** The word SECRET inside a name, as a word and not as part of another. */
const CONTAINS_SECRET = /(^|[^A-Za-z])SECRET([^A-Za-z]|$)/i;

/** The name that is nothing but a key. */
const ONLY_KEY = /^key$/i;

/** The candidates of a name in a text: letters, digits, dots, dashes. */
const NAME_CANDIDATE = /[A-Za-z0-9_.-]+/g;

/** The separator between a name and its value. */
const SEPARATOR = /^(\s*[:=]\s*)/;

/** The value behind a name: quoted or plain. */
const VALUE = /^("[^"]*"|'[^']*'|[^\s,;)}\]]+)/;

/** The values that are a secret by their own shape. */
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{8,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bnpm_[A-Za-z0-9]{16,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bASIA[0-9A-Z]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

/** A scheme and the value behind it, in a header or in a token. */
const BEARER_TOKEN = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

/** The credentials inside a URL. */
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;

/**
 * True when the name of a field holds a secret.
 *
 * The same rules serve the text and the structured form, so a key that is
 * masked in a log line is masked in an object as well.
 */
export function isSecretName(name: string): boolean {
  if (SECRET_ENDING.test(name)) return true;
  if (SECRET_COMPOUND.test(name)) return true;
  if (CONTAINS_SECRET.test(name)) return true;
  return ONLY_KEY.test(name);
}

/**
 * Masks every secret in one text.
 *
 * The text is not parsed: the mask is applied to what it looks like, so a
 * diagnostic line that was never meant to be read by a human still cannot
 * carry a key out of the harness.
 *
 * The mask is idempotent: text that was masked once is the same after a
 * second pass.
 */
export function redact(text: string): string {
  let masked = maskNamedValues(text);
  for (const pattern of SECRET_VALUE_PATTERNS) {
    masked = masked.replace(pattern, REDACTED);
  }
  return masked
    .replace(BEARER_TOKEN, (_match, scheme: string) => scheme + ' ' + REDACTED)
    .replace(URL_CREDENTIALS, (_match, scheme: string, user: string) => scheme + user + ':' + REDACTED + '@');
}

/**
 * Masks the value behind every name that holds a secret.
 *
 * The names are looked for as words in the text, and the value behind them
 * is replaced. A value that is already masked stays as it is, which is what
 * makes a second pass a no-op.
 */
function maskNamedValues(text: string): string {
  let result = '';
  let index = 0;
  NAME_CANDIDATE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NAME_CANDIDATE.exec(text)) !== null) {
    const name = match[0];
    const start = match.index;
    result += text.slice(index, start);
    const after = start + name.length;
    const separator = SEPARATOR.exec(text.slice(after));
    if (!separator || !isSecretName(name)) {
      result += name;
      index = after;
      NAME_CANDIDATE.lastIndex = after;
      continue;
    }
    const valueStart = after + separator[1].length;
    // A value that is already masked is left alone: a second pass over the
    // same text must not change it.
    if (text.startsWith(REDACTED, valueStart)) {
      result += name;
      index = after;
      NAME_CANDIDATE.lastIndex = after;
      continue;
    }
    const value = VALUE.exec(text.slice(valueStart));
    if (!value) {
      result += name;
      index = after;
      NAME_CANDIDATE.lastIndex = after;
      continue;
    }
    result += name + separator[1] + REDACTED;
    index = valueStart + value[1].length;
    NAME_CANDIDATE.lastIndex = index;
  }
  return result + text.slice(index);
}

/** Masks every secret in a value that is not text. */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 12) return value;
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, depth + 1));
  if (value === null || typeof value !== 'object') return value;
  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(source)) {
    if (isSecretName(key)) {
      result[key] = REDACTED;
      continue;
    }
    result[key] = redactValue(entry, depth + 1);
  }
  return result;
}
