export const SMART_ERROR_CODES = [
  /** No SchoolPack tab is open. */
  'NO_SMART_TAB',
  /** A SchoolPack tab exists but has no (live) content script: the tab must be reloaded. */
  'CONTENT_SCRIPT_UNAVAILABLE',
  'SESSION_EXPIRED',
  /** Cloudflare or another security layer answered instead of the scheduler. */
  'SECURITY_CHALLENGE',
  'UNEXPECTED_REDIRECT',
  'HTTP_ERROR',
  'NETWORK_ERROR',
  'TIMEOUT',
  'INVALID_XML',
  'UNEXPECTED_STRUCTURE',
  'INVALID_DATA',
  'UNKNOWN',
] as const;

export type SmartErrorCode = (typeof SMART_ERROR_CODES)[number];

export function isSmartErrorCode(value: unknown): value is SmartErrorCode {
  return typeof value === 'string' && (SMART_ERROR_CODES as readonly string[]).includes(value);
}

/** Error with a machine-readable code. Messages never contain server payloads. */
export class SmartError extends Error {
  readonly code: SmartErrorCode;

  constructor(code: SmartErrorCode, message: string) {
    super(message);
    this.name = 'SmartError';
    this.code = code;
  }
}
