export const GOOGLE_AUTH_STORAGE_KEY = 'googleAuth';
export const GOOGLE_CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.app.created';
export const GOOGLE_OPENID_SCOPE = 'openid';

export const GOOGLE_AUTH_STATUSES = [
  'DISCONNECTED',
  'CONNECTING',
  'CONNECTED',
  'AUTHORIZATION_REQUIRED',
  'AUTHORIZATION_DENIED',
  'INSUFFICIENT_SCOPES',
  'ERROR',
] as const;

export type GoogleAuthStatus = (typeof GOOGLE_AUTH_STATUSES)[number];

export interface GoogleAuthState {
  connectionRequested: boolean;
  status: GoogleAuthStatus;
  message: string | null;
  calendarAuthorizationRejected?: boolean;
}

export const DISCONNECTED_GOOGLE_AUTH: GoogleAuthState = {
  connectionRequested: false,
  status: 'DISCONNECTED',
  message: null,
};

export function isGoogleAuthState(value: unknown): value is GoogleAuthState {
  if (typeof value !== 'object' || value === null) return false;
  if (!('connectionRequested' in value) || typeof value.connectionRequested !== 'boolean') return false;
  if (!('status' in value) || !(GOOGLE_AUTH_STATUSES as readonly unknown[]).includes(value.status)) return false;
  return 'message' in value && (value.message === null || typeof value.message === 'string') &&
    (!('calendarAuthorizationRejected' in value) || typeof value.calendarAuthorizationRejected === 'boolean');
}
