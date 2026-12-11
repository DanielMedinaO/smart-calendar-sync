import type { CalendarAccountState, CalendarEventInput, CalendarEventResource, CalendarResource } from '../models/google-calendar.model';
import { GoogleAuthError, GoogleAuthService } from './google-auth.service';
import { StorageService } from './storage.service';
import { logger } from '../utils/logger';

const BASE = 'https://www.googleapis.com/calendar/v3';
const CALENDAR = { summary: 'SMART – English Classes', description: 'Clases de inglés sincronizadas mediante Smart Calendar Sync', timeZone: 'America/Bogota' };
const emptyAccount = (): CalendarAccountState => ({ calendar: null, creationPending: false, lastResult: null, lastSuccessfulResult: null });
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

type CalendarOperation = 'CREATE_CALENDAR' | 'GET_CALENDAR' | 'VERIFY_ACCESS' | 'CREATE_EVENT' | 'GET_EVENT' | 'PATCH_EVENT' | 'LIST_EVENTS' | 'DELETE_EVENT';
type AccessDiagnostic = { calendarToken?: string };

function retryAfterMs(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    return Number.isSafeInteger(seconds) && Number.isSafeInteger(seconds * 1000) ? seconds * 1000 : undefined;
  }
  if (!/[a-z]/i.test(text)) return undefined;
  const date = Date.parse(text);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

async function authenticationReason(response: Response): Promise<string> {
  try {
    const data: unknown = await response.json();
    if (!record(data) || !record(data.error)) return 'UNAVAILABLE';
    const errors: unknown = data.error.errors;
    const first: unknown = Array.isArray(errors) ? errors[0] : undefined;
    const reason = record(first) && typeof first.reason === 'string' ? first.reason : '';
    if (reason === 'authError') return 'AUTH_ERROR';
    if (reason === 'invalidCredentials') return 'INVALID_CREDENTIALS';
    if (data.error.status === 'UNAUTHENTICATED') return 'UNAUTHENTICATED';
    return 'OTHER';
  } catch {
    return 'UNAVAILABLE';
  }
}

export class GoogleCalendarError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly reason?: string;
  readonly retryAfterMs?: number;
  constructor(code: string, message: string, status?: number, reason?: string, retryAfter?: number) {
    super(message);
    this.code = code;
    this.status = status;
    this.reason = reason;
    this.retryAfterMs = retryAfter;
  }
}

export class GoogleCalendarService {
  #creating: Promise<CalendarResource> | undefined;
  #creatingFor: string | undefined;
  readonly #auth: GoogleAuthService;
  readonly #storage: StorageService;

  constructor(auth: GoogleAuthService, storage: StorageService) {
    this.#auth = auth;
    this.#storage = storage;
  }

  async #request(operation: CalendarOperation, sub: string, path: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: unknown, safe = false, diagnostic?: AccessDiagnostic, etag?: string): Promise<unknown> {
    let refreshed = false;
    let rejectedToken: string | undefined;
    try {
      for (let attempt = 0; ; attempt++) {
        const context = await this.#auth.getIdentityContext();
        if (context.sub !== sub) throw new GoogleCalendarError('ACCOUNT_CHANGED', 'La cuenta de Google cambió. Actualiza las clases antes de sincronizar.');
        if (refreshed) {
          logger.info(`TOKEN_RECOVERY_RESULT origen=CALENDAR operacion=${operation} mismo_token=${context.token === rejectedToken}`);
          rejectedToken = undefined;
        }
        let response: Response;
        try {
          response = await fetch(BASE + path, {
            method,
            headers: { Authorization: `Bearer ${context.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(etag ? { 'If-Match': etag } : {}) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: AbortSignal.timeout(15_000),
          });
        } catch {
          logger.warn('NETWORK_ERROR origen=CALENDAR motivo=REQUEST_FAILED');
          if (safe && !refreshed && attempt < 2) {
            await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
            continue;
          }
          throw new GoogleCalendarError('NETWORK', 'No se pudo contactar con Google Calendar o se agotó el tiempo de espera.');
        }
        if (response.status === 401 && operation === 'VERIFY_ACCESS' && diagnostic?.calendarToken !== undefined) {
          logger.warn(`CALENDAR_ACCESS_DIAGNOSTIC mismo_token_lectura=${context.token === diagnostic.calendarToken} redireccionada=${response.redirected}`);
        }
        if (response.status === 401 && !refreshed) {
          const reason = await authenticationReason(response);
          logger.warn(`CALENDAR_REQUEST_FAILED codigo=HTTP_401 motivo=TOKEN_REJECTED operacion=${operation} detalle=${reason}`);
          refreshed = true;
          rejectedToken = context.token;
          await this.#auth.invalidateToken(context.token);
          continue;
        }
        if (response.status === 401) {
          const reason = await authenticationReason(response);
          logger.warn(`CALENDAR_REQUEST_FAILED codigo=HTTP_401 motivo=RETRY_REJECTED operacion=${operation} detalle=${reason}`);
          await this.#auth.invalidateToken(context.token);
          throw new GoogleAuthError('ERROR', 'Google Calendar rechazó la autorización después del reintento. Vuelve a intentarlo.', 'CALENDAR_HTTP_401');
        }
        if (response.ok) {
          if (operation === 'DELETE_EVENT') {
            if (response.status !== 204) throw new GoogleCalendarError('INVALID_RESPONSE', 'Google Calendar no confirmó la eliminación.');
            return undefined;
          }
          try {
            const value: unknown = await response.json();
            if (operation === 'GET_CALENDAR' && diagnostic) diagnostic.calendarToken = context.token;
            if (refreshed) logger.info('TOKEN_RECOVERY_SUCCEEDED origen=CALENDAR motivo=REQUEST_ACCEPTED');
            return value;
          } catch {
            throw new GoogleCalendarError('INVALID_RESPONSE', 'Google Calendar devolvió una respuesta inválida.');
          }
        }
        let reason = '';
        try {
          const data: unknown = await response.json();
          if (record(data) && record(data.error) && Array.isArray(data.error.errors)) {
            const first: unknown = data.error.errors[0];
            if (record(first) && typeof first.reason === 'string') reason = first.reason;
          }
        } catch {
          // HTTP status is sufficient if Google supplies no JSON error body.
        }
        const rateLimited = response.status === 429 ||
          (response.status === 403 && /^(rateLimitExceeded|userRateLimitExceeded)$/i.test(reason));
        const retryAfter = retryAfterMs(response.headers.get('Retry-After'), Date.now());
        const transient = rateLimited || [500, 502, 503, 504].includes(response.status);
        const cause = rateLimited ? 'RATE_LIMIT' : response.status === 403 ?
          (/^insufficientPermissions$/i.test(reason) ? 'INSUFFICIENT_PERMISSIONS' : 'PERMISSION_DENIED') : 'HTTP_ERROR';
        logger.warn(`CALENDAR_REQUEST_FAILED codigo=HTTP_${response.status} motivo=${cause}`);
        if (safe && !refreshed && attempt < 2 && transient && retryAfter === undefined) {
          await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
          continue;
        }
        const code = rateLimited ? 'RATE_LIMIT' : `HTTP_${response.status}`;
        const messages: Record<string, string> = {
          HTTP_400: 'Google Calendar rechazó la solicitud.',
          HTTP_403: 'Google Calendar denegó el acceso o faltan permisos.',
          HTTP_404: 'El recurso de Google Calendar no existe o no es accesible.',
          HTTP_409: 'Existe un conflicto con un recurso de Google Calendar.',
          RATE_LIMIT: 'Google Calendar limita temporalmente las solicitudes.',
        };
        const message = messages[code] ?? (response.status >= 500
          ? 'Google Calendar no está disponible temporalmente.'
          : 'Google Calendar no pudo completar la solicitud.');
        throw new GoogleCalendarError(code, `${message} (HTTP ${response.status}${reason ? `, motivo: ${reason}` : ''})`, response.status, reason || undefined, retryAfter);
      }
    } catch (error) {
      if (refreshed) {
        const reason = error instanceof GoogleAuthError ? error.reason :
          error instanceof GoogleCalendarError ? error.code : 'UNEXPECTED';
        const code = error instanceof GoogleAuthError ? error.status :
          error instanceof GoogleCalendarError ? error.code : 'ERROR';
        logger.warn(`TOKEN_RECOVERY_FAILED origen=CALENDAR codigo=${code} motivo=${reason}`);
      }
      throw error;
    }
  }

  async createCalendar(sub: string): Promise<CalendarResource> {
    const data = await this.#request('CREATE_CALENDAR', sub, '/calendars', 'POST', CALENDAR);
    return this.#calendar(data);
  }

  #calendar(data: unknown): CalendarResource {
    if (!record(data) || typeof data.id !== 'string' || !data.id.trim() ||
        data.id.trim().toLowerCase() === 'primary' || typeof data.summary !== 'string') {
      throw new GoogleCalendarError('INVALID_RESPONSE', 'Google Calendar devolvió un calendario inválido.');
    }
    return {
      id: data.id, summary: data.summary,
      ...(typeof data.description === 'string' ? { description: data.description } : {}),
      ...(typeof data.timeZone === 'string' ? { timeZone: data.timeZone } : {}),
    };
  }

  async getCalendar(sub: string, calendarId: string): Promise<CalendarResource> {
    return this.#getCalendar(sub, calendarId);
  }

  async #getCalendar(sub: string, calendarId: string, diagnostic?: AccessDiagnostic): Promise<CalendarResource> {
    this.#assertSecondary(calendarId);
    return this.#calendar(await this.#request('GET_CALENDAR', sub, `/calendars/${encodeURIComponent(calendarId)}`, 'GET', undefined, true, diagnostic));
  }

  async #verifyAccess(sub: string, calendarId: string, diagnostic: AccessDiagnostic): Promise<void> {
    const data = await this.#request(
      'VERIFY_ACCESS',
      sub,
      `/calendars/${encodeURIComponent(calendarId)}/events?maxResults=1&fields=accessRole`,
      'GET', undefined, true, diagnostic,
    );
    if (!record(data) || data.accessRole !== 'owner') {
      throw new GoogleCalendarError('CALENDAR_NOT_OWNED', 'No se pudo verificar el acceso de administrador al calendario secundario.');
    }
  }

  #assertSecondary(calendarId: string): void {
    if (!calendarId.trim() || calendarId.trim().toLowerCase() === 'primary') {
      throw new GoogleCalendarError('INVALID_CALENDAR', 'El identificador del calendario secundario no es válido.');
    }
  }

  ensureCalendarExists(sub: string, confirmCreation: boolean): Promise<CalendarResource> {
    if (this.#creating) {
      if (this.#creatingFor !== sub) return Promise.reject(new GoogleCalendarError('ACCOUNT_CHANGED', 'La cuenta de Google cambió durante la creación.'));
      return this.#creating;
    }
    const promise = (async () => {
      const account = await this.#storage.getCalendarAccount(sub) ?? emptyAccount();
      if (account.calendar) {
        const diagnostic: AccessDiagnostic = {};
        const calendar = await this.#getCalendar(sub, account.calendar.id, diagnostic);
        if (calendar.id !== account.calendar.id) throw new GoogleCalendarError('INVALID_RESPONSE', 'Google Calendar devolvió un identificador inesperado.');
        await this.#verifyAccess(sub, calendar.id, diagnostic);
        return calendar;
      }
      if (!confirmCreation) {
        throw new GoogleCalendarError('CONFIRM_CREATION', 'Confirma la creación de un calendario. Si ya existía otro, podría duplicarse.');
      }
      await this.#storage.saveCalendarAccount(sub, { ...account, creationPending: true });
      const calendar = await this.createCalendar(sub);
      await this.#storage.saveCalendarAccount(sub, { ...account, creationPending: false, calendar });
      return calendar;
    })();
    this.#creating = promise;
    this.#creatingFor = sub;
    void promise.finally(() => {
      if (this.#creating === promise) { this.#creating = undefined; this.#creatingFor = undefined; }
    }).catch(() => undefined);
    return promise;
  }

  async createEvent(sub: string, calendarId: string, event: CalendarEventInput): Promise<CalendarEventResource> {
    this.#assertSecondary(calendarId);
    const created = this.#event(await this.#request('CREATE_EVENT', sub, `/calendars/${encodeURIComponent(calendarId)}/events`, 'POST', event, true));
    if (created.id !== event.id) throw new GoogleCalendarError('INVALID_RESPONSE', 'Google Calendar devolvió un identificador de evento inesperado.');
    return created;
  }

  async getEvent(sub: string, calendarId: string, eventId: string): Promise<CalendarEventResource> {
    this.#assertSecondary(calendarId);
    return this.#event(await this.#request('GET_EVENT', sub, `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, 'GET', undefined, true));
  }

  async deleteManagedEvent(sub: string, calendarId: string, existing: CalendarEventResource, syncContext: string): Promise<void> {
    this.#assertSecondary(calendarId);
    const properties = existing.extendedProperties?.private;
    if (!/^[a-f0-9]{64}$/.test(existing.id) || !existing.etag || existing.status !== 'confirmed' ||
        existing.recurringException || !/^[a-f0-9]{64}$/.test(syncContext) ||
        properties?.managedBy !== 'smart-calendar-sync' || properties.source !== 'schoolpack' ||
        properties.schemaVersion !== '1' || properties.fingerprint !== existing.id || properties.syncContext !== syncContext) {
      throw new GoogleCalendarError('EVENT_CONFLICT', 'No se pudo verificar la procedencia del evento.');
    }
    await this.#request('DELETE_EVENT', sub, `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(existing.id)}`,
      'DELETE', undefined, false, undefined, existing.etag);
  }

  async restoreEvent(sub: string, calendarId: string, event: CalendarEventInput, existing: CalendarEventResource): Promise<CalendarEventResource> {
    this.#assertSecondary(calendarId);
    const { id, ...fields } = event;
    const body = { ...fields, status: 'confirmed', extendedProperties: {
      private: { ...existing.extendedProperties?.private, ...fields.extendedProperties.private },
    } };
    const data = await this.#request('PATCH_EVENT', sub, `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(id)}`,
      'PATCH', body, false, undefined, existing.etag);
    const restored = this.#event(data);
    const dateMatches = (value: unknown, expected: { dateTime: string; timeZone: string }): boolean =>
      record(value) && typeof value.dateTime === 'string' && Date.parse(value.dateTime) === Date.parse(expected.dateTime) &&
      value.timeZone === expected.timeZone;
    if (!record(data) || restored.id !== id || restored.status !== 'confirmed' || restored.recurringException ||
        restored.extendedProperties?.private?.managedBy !== event.extendedProperties.private.managedBy ||
        restored.extendedProperties?.private?.source !== event.extendedProperties.private.source ||
        restored.extendedProperties?.private?.fingerprint !== event.extendedProperties.private.fingerprint ||
        restored.extendedProperties?.private?.schemaVersion !== event.extendedProperties.private.schemaVersion ||
        restored.extendedProperties?.private?.syncContext !== event.extendedProperties.private.syncContext ||
        data.summary !== event.summary || data.location !== event.location || data.description !== event.description ||
        !dateMatches(data.start, event.start) || !dateMatches(data.end, event.end) ||
        !record(data.reminders) || data.reminders.useDefault !== false || !Array.isArray(data.reminders.overrides) ||
        data.reminders.overrides.length !== event.reminders.overrides.length ||
        !event.reminders.overrides.every((expected) => data.reminders && record(data.reminders) &&
          Array.isArray(data.reminders.overrides) && data.reminders.overrides.some((actual: unknown) =>
            record(actual) && actual.method === expected.method && actual.minutes === expected.minutes))) {
      throw new GoogleCalendarError('RESTORE_UNVERIFIED', 'Google Calendar no confirmó correctamente la restauración del evento.');
    }
    return restored;
  }

  #event(data: unknown): CalendarEventResource {
    if (!record(data) || typeof data.id !== 'string') throw new GoogleCalendarError('INVALID_RESPONSE', 'Google Calendar devolvió un evento inválido.');
    const status = typeof data.status === 'string' ? { status: data.status } : {};
    const metadata = { id: data.id, ...status, ...(typeof data.etag === 'string' && data.etag ? { etag: data.etag } : {}),
      ...(record(data.start) && typeof data.start.dateTime === 'string' ? { startTime: data.start.dateTime } : {}),
      recurringException: 'recurringEventId' in data || 'originalStartTime' in data || 'recurrence' in data };
    if (!record(data.extendedProperties) || !record(data.extendedProperties.private)) return metadata;
    const properties: Record<string, string> = {};
    for (const [key, value] of Object.entries(data.extendedProperties.private)) if (typeof value === 'string') properties[key] = value;
    return { ...metadata, extendedProperties: { private: properties } };
  }

  /** Lists every page of the extension's own events starting inside [from, to); any failure rejects so callers never act on partial data. */
  async listManagedEvents(sub: string, calendarId: string, from: Date, to: Date): Promise<CalendarEventResource[]> {
    this.#assertSecondary(calendarId);
    const events: CalendarEventResource[] = [];
    let token: string | undefined;
    do {
      const params = new URLSearchParams({ privateExtendedProperty: 'managedBy=smart-calendar-sync',
        timeMin: from.toISOString(), timeMax: to.toISOString(), maxResults: '250', showDeleted: 'false' });
      if (token) params.set('pageToken', token);
      const data = await this.#request('LIST_EVENTS', sub, `/calendars/${encodeURIComponent(calendarId)}/events?${params}`, 'GET', undefined, true);
      if (!record(data) || !Array.isArray(data.items)) throw new GoogleCalendarError('INVALID_RESPONSE', 'Google Calendar devolvió una lista inválida.');
      events.push(...data.items.map((item: unknown) => this.#event(item)));
      token = typeof data.nextPageToken === 'string' ? data.nextPageToken : undefined;
    } while (token);
    return events;
  }

  async listEvents(sub: string, calendarId: string): Promise<CalendarEventResource[]> {
    this.#assertSecondary(calendarId);
    const events: CalendarEventResource[] = [];
    let token: string | undefined;
    do {
      const query = token ? `?pageToken=${encodeURIComponent(token)}` : '';
      const data = await this.#request('LIST_EVENTS', sub, `/calendars/${encodeURIComponent(calendarId)}/events${query}`, 'GET', undefined, true);
      if (!record(data) || !Array.isArray(data.items)) throw new GoogleCalendarError('INVALID_RESPONSE', 'Google Calendar devolvió una lista inválida.');
      events.push(...data.items.map((item: unknown) => this.#event(item)));
      token = typeof data.nextPageToken === 'string' ? data.nextPageToken : undefined;
    } while (token);
    return events;
  }
}
