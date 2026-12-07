export const SMART_ERROR_CODES = [
  /** No SchoolPack tab is open. */
  'NO_SMART_TAB',
  /** A SchoolPack tab exists but has no (live) content script: the tab must be reloaded. */
  'CONTENT_SCRIPT_UNAVAILABLE',
  'SESSION_EXPIRED',
  /** The SchoolPack page itself is asking the user to log in. */
  'AUTHENTICATION_REQUIRED',
  /** The tab is on SchoolPack but not on the page that hosts the schedule. */
  'SMART_PAGE_REQUIRED',
  /** The "Horario" button is missing or disabled. */
  'SCHEDULE_BUTTON_NOT_FOUND',
  /** The schedule did not finish initializing in time. */
  'SCHEDULE_INITIALIZATION_TIMEOUT',
  /** Cloudflare or another security layer answered instead of the scheduler. */
  'SECURITY_CHALLENGE',
  'UNEXPECTED_REDIRECT',
  'HTTP_ERROR',
  'NETWORK_ERROR',
  'TIMEOUT',
  'INVALID_XML',
  'UNEXPECTED_STRUCTURE',
  'INVALID_DATA',
  'PERSISTENCE_ERROR',
  'GOOGLE_IDENTITY_UNAVAILABLE',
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
