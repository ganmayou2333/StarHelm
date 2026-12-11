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
 * The text path has to cope with the shapes a JSON document has: a quoted
 * key ("GITHUB_TOKEN":"..."), a key whose quotes are escaped and a key whose
 * letters are escaped. The bridge writes JSON to its output, so the text
 * that reaches the log is JSON.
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

/** What a value is replaced with when it is too deep to be looked at. */
export const TRUNCATED = '[truncated]';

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

/** The candidates of a name in a text: letters, digits, dots, dashes, brackets. */
const NAME_CANDIDATE = /[A-Za-z0-9_.[\]-]+/g;

/**
 * The separator between a name and its value.
 *
 * The closing quote of the key may stand between the name and the
 * separator: in JSON the name is written "GITHUB_TOKEN":"value".
 */
const SEPARATOR = /^(\s*((?:\\")|["'])?\s*[:=]\s*)/;

/** A quoted value, with the escapes inside it. */
const QUOTED_VALUE = /^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/;

/** A value without quotes. */
const PLAIN_VALUE = /^[^\s,;)}\]]+/;

/**
 * A pair of an array: the name of the secret first, its value after it.
 *
 * An array carries a secret the way an object does - ["GITHUB_TOKEN",
 * "ghp_..."] is the same secret as {"GITHUB_TOKEN":"ghp_..."}. The name
 * may be quoted or not, and so may the value.
 */
const ARRAY_PAIR =
  /\[\s*(["']?)([A-Za-z0-9_.\[\]-]+)\1(\s*,\s*)(["']?)([^"'\]\s]+)\4/g;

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

/** How deep the structured form is looked at. */
const MAX_DEPTH = 32;

/**
 * The name as it is judged.
 *
 * The trailing noise of a name is dropped: a key that was written
 * "GITHUB_TOKEN]" or "token " is still the name GITHUB_TOKEN.
 */
function normalizeName(name: string): string {
  return name.replace(/[\s"'\])}>]+$/g, '').trim();
}

/**
 * The name with its escaped letters read.
 *
 * A key may hide its letters behind unicode escapes; the name that is
 * judged is the one the document means.
 */
function decodeUnicodeEscapes(name: string): string {
  return name.replace(/\\u([0-9a-fA-F]{4})/g, (_match, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
}

/**
 * True when the name of a field holds a secret.
 *
 * The same rules serve the text and the structured form, so a key that is
 * masked in a log line is masked in an object as well.
 */
export function isSecretName(name: string): boolean {
  const normalized = normalizeName(name);
  if (SECRET_ENDING.test(normalized)) return true;
  if (SECRET_COMPOUND.test(normalized)) return true;
  if (CONTAINS_SECRET.test(normalized)) return true;
  if (ONLY_KEY.test(normalized)) return true;
  // A key whose letters are escaped is judged by the name it means.
  const decoded = normalizeName(decodeUnicodeEscapes(name));
  if (decoded !== normalized && isSecretName(decoded)) return true;
  return false;
}

/**
 * Masks every secret in one text.
 *
 * The text is not parsed: the mask is applied to what it looks like, so a
 * diagnostic line that was never meant to be read by a human still cannot
 * carry a key out of the harness. A JSON document is text as well, and a
 * quoted key is a name like any other.
 *
 * The mask is idempotent: text that was masked once is the same after a
 * second pass.
 */
export function redact(text: string): string {
  let masked = maskArrayValues(maskNamedValues(text));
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
    if (!isSecretName(name)) {
      result += name;
      index = after;
      NAME_CANDIDATE.lastIndex = after;
      continue;
    }
    const separator = SEPARATOR.exec(text.slice(after));
    if (!separator) {
      result += name;
      index = after;
      NAME_CANDIDATE.lastIndex = after;
      continue;
    }
    const valueStart = after + separator[1].length;
    // A value that is already masked is left alone.
    if (text.startsWith(REDACTED, valueStart)) {
      result += name;
      index = after;
      NAME_CANDIDATE.lastIndex = after;
      continue;
    }
    const quoted = QUOTED_VALUE.exec(text.slice(valueStart));
    if (quoted) {
      const inner = quoted[1].slice(1, -1);
      if (inner === REDACTED) {
        result += name;
        index = after;
        NAME_CANDIDATE.lastIndex = after;
        continue;
      }
      result += name + separator[1] + quoted[1][0] + REDACTED + quoted[1][quoted[1].length - 1];
      index = valueStart + quoted[1].length;
      NAME_CANDIDATE.lastIndex = index;
      continue;
    }
    const plain = PLAIN_VALUE.exec(text.slice(valueStart));
    if (!plain) {
      result += name;
      index = after;
      NAME_CANDIDATE.lastIndex = after;
      continue;
    }
    result += name + separator[1] + REDACTED;
    index = valueStart + plain[0].length;
    NAME_CANDIDATE.lastIndex = index;
  }
  return result + text.slice(index);
}

/**
 * Masks the value of every array that carries a secret by name.
 *
 * The name comes first, the value after it: ["GITHUB_TOKEN","ghp_..."].
 * The text path cannot see that the name is a name and the value is a
 * value, so the pair is looked for as a whole.
 */
function maskArrayValues(text: string): string {
  return text.replace(
    ARRAY_PAIR,
    (match, openName: string, name: string, separator: string, openValue: string, value: string) => {
      if (!isSecretName(name)) return match;
      if (value === REDACTED) return match;
      return '[' + openName + name + openName + separator + openValue + REDACTED + openValue;
    },
  );
}

/**
 * Masks every secret in a value that is not text.
 *
 * A value that is too deep to be looked at is not returned as it is: what
 * is below the limit was never looked at, and what was never looked at
 * cannot be declared free of secrets.
 */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return TRUNCATED;
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return redactArray(value, depth);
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

/**
 * Masks every secret in an array.
 *
 * An array may carry a secret the way an object does: the name of the
 * secret first, its value after it. ["GITHUB_TOKEN","ghp_..."] is the
 * same secret as {"GITHUB_TOKEN":"ghp_..."} and is masked the same way.
 */
function redactArray(value: unknown[], depth: number): unknown[] {
  const masked = value.map((entry) => redactValue(entry, depth + 1));
  for (let index = 0; index < value.length - 1; index += 1) {
    const name = value[index];
    if (typeof name !== 'string' || !isSecretName(name)) continue;
    const next = value[index + 1];
    if (typeof next !== 'string') continue;
    masked[index + 1] = REDACTED;
  }
  return masked;
}
