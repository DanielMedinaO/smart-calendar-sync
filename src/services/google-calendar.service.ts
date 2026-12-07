import type { CalendarAccountState, CalendarEventInput, CalendarEventResource, CalendarResource } from '../models/google-calendar.model';
import { GoogleAuthError, GoogleAuthService } from './google-auth.service';
import { StorageService } from './storage.service';
import { logger } from '../utils/logger';

const BASE = 'https://www.googleapis.com/calendar/v3';
const CALENDAR = { summary: 'SMART – English Classes', description: 'Clases de inglés sincronizadas mediante Smart Calendar Sync', timeZone: 'America/Bogota' };
const emptyAccount = (): CalendarAccountState => ({ calendar: null, creationPending: false, lastResult: null, lastSuccessfulResult: null });
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

export class GoogleCalendarError extends Error {
  readonly code: string;
  readonly status?: number;
  constructor(code: string, message: string, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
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

  async #request(sub: string, path: string, method: 'GET' | 'POST', body?: unknown, safe = false): Promise<unknown> {
    let refreshed = false;
    try {
      for (let attempt = 0; ; attempt++) {
        const context = await this.#auth.getIdentityContext();
        if (context.sub !== sub) throw new GoogleCalendarError('ACCOUNT_CHANGED', 'La cuenta de Google cambió. Actualiza las clases antes de sincronizar.');
        let response: Response;
        try {
          response = await fetch(BASE + path, {
            method,
            headers: { Authorization: `Bearer ${context.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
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
        if (response.status === 401 && !refreshed) {
          logger.warn('CALENDAR_REQUEST_FAILED codigo=HTTP_401 motivo=TOKEN_REJECTED');
          refreshed = true;
          await this.#auth.invalidateToken(context.token);
          continue;
        }
        if (response.status === 401) {
          logger.warn('CALENDAR_REQUEST_FAILED codigo=HTTP_401 motivo=RETRY_REJECTED');
          await this.#auth.invalidateToken(context.token);
          throw new GoogleAuthError('ERROR', 'Google Calendar rechazó el token renovado. Vuelve a intentarlo.', 'CALENDAR_HTTP_401');
        }
        if (response.ok) {
          try {
            const value: unknown = await response.json();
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
          (response.status === 403 && /^(rateLimitExceeded|userRateLimitExceeded|quotaExceeded|dailyLimitExceeded)$/i.test(reason));
        const cause = rateLimited ? 'RATE_LIMIT' : response.status === 403 ?
          (/^insufficientPermissions$/i.test(reason) ? 'INSUFFICIENT_PERMISSIONS' : 'PERMISSION_DENIED') : 'HTTP_ERROR';
        logger.warn(`CALENDAR_REQUEST_FAILED codigo=HTTP_${response.status} motivo=${cause}`);
        if (safe && !refreshed && attempt < 2 && (rateLimited || response.status >= 500)) {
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
        throw new GoogleCalendarError(code, messages[code] ?? (response.status >= 500
          ? 'Google Calendar no está disponible temporalmente.'
          : 'Google Calendar no pudo completar la solicitud.'), response.status);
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
    const data = await this.#request(sub, '/calendars', 'POST', CALENDAR);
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
    this.#assertSecondary(calendarId);
    return this.#calendar(await this.#request(sub, `/calendars/${encodeURIComponent(calendarId)}`, 'GET', undefined, true));
  }

  async #verifyAccess(sub: string, calendarId: string): Promise<void> {
    const data = await this.#request(
      sub,
      `/users/me/calendarList/${encodeURIComponent(calendarId)}?fields=id,accessRole,primary,deleted`,
      'GET', undefined, true,
    );
    if (!record(data) || data.id !== calendarId || data.accessRole !== 'owner' ||
        data.primary === true || data.deleted === true) {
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
        const calendar = await this.getCalendar(sub, account.calendar.id);
        if (calendar.id !== account.calendar.id) throw new GoogleCalendarError('INVALID_RESPONSE', 'Google Calendar devolvió un identificador inesperado.');
        await this.#verifyAccess(sub, calendar.id);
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
    const created = this.#event(await this.#request(sub, `/calendars/${encodeURIComponent(calendarId)}/events`, 'POST', event, true));
    if (created.id !== event.id) throw new GoogleCalendarError('INVALID_RESPONSE', 'Google Calendar devolvió un identificador de evento inesperado.');
    return created;
  }

  async getEvent(sub: string, calendarId: string, eventId: string): Promise<CalendarEventResource> {
    this.#assertSecondary(calendarId);
    return this.#event(await this.#request(sub, `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, 'GET', undefined, true));
  }

  #event(data: unknown): CalendarEventResource {
    if (!record(data) || typeof data.id !== 'string') throw new GoogleCalendarError('INVALID_RESPONSE', 'Google Calendar devolvió un evento inválido.');
    const status = typeof data.status === 'string' ? { status: data.status } : {};
    if (!record(data.extendedProperties) || !record(data.extendedProperties.private)) return { id: data.id, ...status };
    const properties: Record<string, string> = {};
    for (const [key, value] of Object.entries(data.extendedProperties.private)) if (typeof value === 'string') properties[key] = value;
    return { id: data.id, ...status, extendedProperties: { private: properties } };
  }

  async listEvents(sub: string, calendarId: string): Promise<CalendarEventResource[]> {
    this.#assertSecondary(calendarId);
    const events: CalendarEventResource[] = [];
    let token: string | undefined;
    do {
      const query = token ? `?pageToken=${encodeURIComponent(token)}` : '';
      const data = await this.#request(sub, `/calendars/${encodeURIComponent(calendarId)}/events${query}`, 'GET', undefined, true);
      if (!record(data) || !Array.isArray(data.items)) throw new GoogleCalendarError('INVALID_RESPONSE', 'Google Calendar devolvió una lista inválida.');
      events.push(...data.items.map((item: unknown) => this.#event(item)));
      token = typeof data.nextPageToken === 'string' ? data.nextPageToken : undefined;
    } while (token);
    return events;
  }
}
