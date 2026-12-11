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
 * never seen is masked too. The rule is deliberately blunt: a masked value
 * that was not a secret is a small loss of detail, an unmasked secret is a
 * lost boundary.
 *
 * Both sides of a credential are covered. The name says what the value is
 * (GITHUB_TOKEN, NPM_TOKEN, apiKey, x-api-key), and the value says what it
 * is (sk-, ghp_, npm_, xoxb-, AKIA, eyJ). Names are matched without regard
 * to case, because the tools that write them are not consistent about it.
 */

/** What a masked value is replaced with. */
export const REDACTED = '[redacted]';

/**
 * The names that hold a secret, as one group.
 *
 * The compound names carry their own meaning ("api key", "access token"),
 * so they need no boundary around them. The bare words are only a secret
 * when they stand on their own: a variable named TOKENIZER is not a token.
 */
const COMPOUND_NAME =
  'API[-_]?KEY|APIKEY|SECRET[-_]?KEY|PRIVATE[-_]?KEY|SIGNING[-_]?KEY|ACCESS[-_]?TOKEN|AUTH[-_]?TOKEN|REFRESH[-_]?TOKEN|ID[-_]?TOKEN|SESSION[-_]?TOKEN|BEARER[-_]?TOKEN|CLIENT[-_]?SECRET|APP[-_]?SECRET|SECRET[-_]?TOKEN';

const BARE_NAME = 'KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?';

/** The value of a named secret, quoted or not. */
const VALUE = '("[^"]*"|\'[^\']*\'|[^\\s,;)}\\]]+)';

/** A name that holds a secret, with its value: NAME=value or "name": value. */
const NAMED_SECRET = new RegExp(
  '([A-Za-z0-9_.-]*(?:' + COMPOUND_NAME + ')[A-Za-z0-9_.-]*)(\\s*[:=]\\s*)' + VALUE,
  'gi',
);

/** The same, for a name that is only a secret when it stands on its own. */
const NAMED_BARE_SECRET = new RegExp(
  '(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]*(?:' + BARE_NAME + '))(?![A-Za-z0-9_.-])(\\s*[:=]\\s*)' + VALUE,
  'gi',
);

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
 * Masks every secret in one text.
 *
 * The text is not parsed: the mask is applied to what it looks like, so a
 * diagnostic line that was never meant to be read by a human still cannot
 * carry a key out of the harness.
 */
export function redact(text: string): string {
  let masked = text
    .replace(NAMED_SECRET, (_match, name: string, separator: string) => name + separator + REDACTED)
    .replace(
      NAMED_BARE_SECRET,
      (_match, name: string, separator: string) => name + separator + REDACTED,
    );
  for (const pattern of SECRET_VALUE_PATTERNS) {
    masked = masked.replace(pattern, REDACTED);
  }
  return masked
    .replace(BEARER_TOKEN, (_match, scheme: string) => scheme + ' ' + REDACTED)
    .replace(URL_CREDENTIALS, (_match, scheme: string, user: string) => scheme + user + ':' + REDACTED + '@');
}

/** True when the name of a field holds a secret. */
export function isSecretName(name: string): boolean {
  return (
    new RegExp('(?:' + COMPOUND_NAME + ')', 'i').test(name) ||
    new RegExp('(?<![A-Za-z0-9_.-])(?:' + BARE_NAME + ')(?![A-Za-z0-9_.-])', 'i').test(name)
  );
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
