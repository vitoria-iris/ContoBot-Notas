// What must never leave in an address, for the log and for the traces. No imports: the tracing loads
// this before anything it instruments.

export const SENSITIVE_LOG_FIELD_NAMES = [
  'password',
  'passwordChangeToken',
  'client_secret',
  'secret',
  'webhookSecret',
  'signature',
  'apiKey',
  'authorizationCode',
  'code',
  'state',
  'token',
  'access_token',
  'refresh_token',
  'taxID',
  'taxId',
  'tax_id',
  'cpf',
  'cnpj',
  'pixKey',
  'providerResponse',
  'externalId',
  'externalChargeId',
  'accessTokenEncrypted',
  'webhookSecret',
  'verifyToken',
  // Woovi sends the webhook secret as `?authorization=` in the callback url.
  'authorization',
  'key',
  'api_key',
  'auth',
  'secret_key',
];

const SENSITIVE_QUERY_PARAMETER_PATTERN = new RegExp(
  `([?&](?:${SENSITIVE_LOG_FIELD_NAMES.map(escapeRegExp).join('|')})=)[^&#]*`,
  'gi',
);

const SLASH = '(?:/|%2F)+';
/** Where a value ends in an address, a sentence or a JSON string. */
const VALUE = '[^/?#&%"\\\\\\s]+';
/**
 * Secrets that open a file without login, wherever their address shows up in a line: the permanent
 * link of an invoice e-mail (`/d/<token>[/pdf|/xml]`), the month package link
 * (`/v1/invoice-package-links/<token>`) and the signature of the storage address both lead to.
 */
const DOWNLOAD_LINK_PATTERNS = [
  new RegExp(`((?:^|/|%2F)d${SLASH})[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])`, 'gi'),
  new RegExp(`(invoice-package-links${SLASH})(?!:)${VALUE}`, 'gi'),
  new RegExp(
    `(X-Amz-(?:Signature|Security-Token)(?:=|%3D))(?:${VALUE}|%(?!26|23))+`,
    'gi',
  ),
];
/** The same address as the path of a request: whatever comes after it, however it is written. */
const DOWNLOAD_PATH_PATTERN =
  /^((?:\/+[^/?#]+)?\/+(?:d|invoice-package-links)\/+)[^/?#]+/i;

/** Also the last step of every log line, so no field, error message or stack can carry a link. */
export function redactDownloadLinks(text: string): string {
  return DOWNLOAD_LINK_PATTERNS.reduce(
    (line, pattern) => line.replace(pattern, '$1[REDACTED]'),
    text,
  );
}

export function sanitizeRequestUrl(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return redactDownloadLinks(
    value
      .replace(SENSITIVE_QUERY_PARAMETER_PATTERN, '$1[REDACTED]')
      .replace(DOWNLOAD_PATH_PATTERN, '$1[REDACTED]'),
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
