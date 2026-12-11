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
 */

/** What a masked value is replaced with. */
export const REDACTED = '[redacted]';

/**
 * The environment variables whose value is a secret.
 *
 * The name is what makes it a secret, not the value: a variable that is named
 * like a key holds one, whatever it happens to contain right now.
 */
const SECRET_NAME =
  /[A-Z0-9_]*(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_KEY|SECRET|PASSWORD|CREDENTIALS?|PRIVATE_KEY|OAUTH_TOKEN)[A-Z0-9_]*/;

const NAMED_SECRET =
  /([A-Z0-9_]*(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_KEY|SECRET|PASSWORD|CREDENTIALS?|PRIVATE_KEY|OAUTH_TOKEN)[A-Z0-9_]*)=("?)([^\s"']+)/gi;
const SK_TOKEN = /\bsk-[A-Za-z0-9_-]{8,}/g;
const BEARER_TOKEN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;

/**
 * Masks every secret in one text.
 *
 * The text is not parsed: the mask is applied to what it looks like, so a
 * diagnostic line that was never meant to be read by a human still cannot
 * carry a key out of the harness.
 */
export function redact(text: string): string {
  return text
    .replace(NAMED_SECRET, (_match, name: string, quote: string) => name + '=' + quote + REDACTED)
    .replace(SK_TOKEN, REDACTED)
    .replace(BEARER_TOKEN, (_match, scheme: string) => scheme + ' ' + REDACTED)
    .replace(URL_CREDENTIALS, (_match, scheme: string, user: string) => scheme + user + ':' + REDACTED + '@');
}

/** Masks every secret in a value that is not text. */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return value;
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, depth + 1));
  if (value === null || typeof value !== 'object') return value;
  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(source)) {
    if (SECRET_NAME.test(key)) {
      result[key] = REDACTED;
      continue;
    }
    result[key] = redactValue(entry, depth + 1);
  }
  return result;
}
