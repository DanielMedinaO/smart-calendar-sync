import type { CalendarAccountState, CalendarStatus, SyncResponse, SyncResult } from '../models/google-calendar.model';
import type { StoredSmartClass } from '../models/storage.model';
import { mapCalendarEvent } from '../utils/calendar-event.mapper';
import { parseSmartDateTime } from '../utils/date';
import { GoogleAuthService } from './google-auth.service';
import { GoogleCalendarError, GoogleCalendarService } from './google-calendar.service';
import { StorageService } from './storage.service';

const MAX_AGE_MS = 15 * 60_000;
const blank = (): CalendarAccountState => ({ calendar: null, creationPending: false, lastResult: null, lastSuccessfulResult: null });

export class GoogleCalendarSyncService {
  readonly #auth: GoogleAuthService;
  readonly #calendar: GoogleCalendarService;
  readonly #storage: StorageService;
  #running: Promise<SyncResponse> | undefined;

  constructor(auth: GoogleAuthService, calendar: GoogleCalendarService, storage: StorageService) {
    this.#auth = auth;
    this.#calendar = calendar;
    this.#storage = storage;
  }

  async status(): Promise<CalendarStatus> {
    try {
      const { sub } = await this.#auth.getIdentityContext();
      const account = await this.#storage.getCalendarAccount(sub);
      return { calendar: account?.calendar ?? null, lastResult: account?.lastResult ?? null,
        lastSuccessfulResult: account?.lastSuccessfulResult ?? null, syncing: !!this.#running, error: null };
    } catch (error) {
      return { calendar: null, lastResult: null, lastSuccessfulResult: null, syncing: !!this.#running,
        error: error instanceof Error ? error.message : 'No se pudo verificar Google Calendar.' };
    }
  }

  sync(confirmCreation: boolean, confirmStudent: boolean): Promise<SyncResponse> {
    if (this.#running) return this.#running;
    const pending = this.#run(confirmCreation, confirmStudent).catch((error: unknown): SyncResponse => ({
      ok: false,
      code: error instanceof GoogleCalendarError ? error.code : 'SYNC_ERROR',
      message: error instanceof Error ? error.message : 'No fue posible sincronizar con Google Calendar.',
    }));
    this.#running = pending;
    void pending.finally(() => { if (this.#running === pending) this.#running = undefined; });
    return pending;
  }

  async #run(confirmCreation: boolean, confirmStudent: boolean): Promise<SyncResponse> {
    const { sub } = await this.#auth.getIdentityContext();
    const data = await this.#storage.getData();
    if (!data || !data.classes.length) throw new GoogleCalendarError('NO_CLASSES', 'No hay clases almacenadas. Actualiza las clases en SchoolPack.');
    const now = Date.now();
    const fetched = Date.parse(data.fetchedAt);
    if (!Number.isFinite(fetched) || fetched > now || now - fetched > MAX_AGE_MS) {
      throw new GoogleCalendarError('STALE_CLASSES', 'Los datos tienen más de 15 minutos. Actualiza las clases en SchoolPack antes de sincronizar.');
    }
    if (!await this.#storage.classesBelongTo(sub, data.fetchedAt)) {
      throw new GoogleCalendarError('REFRESH_FOR_ACCOUNT', 'Actualiza las clases con esta cuenta de Google conectada antes de sincronizar.');
    }
    if (!confirmStudent) {
      throw new GoogleCalendarError('CONFIRM_STUDENT', 'Confirma que la sesión de SchoolPack corresponde a la cuenta de Google conectada.');
    }
    let skipped = 0;
    const candidates: StoredSmartClass[] = [];
    for (const item of data.classes) {
      const start = parseSmartDateTime(item.startTime);
      if (!start || start.epochMs < now) skipped++;
      else candidates.push(item);
    }
    candidates.sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime));
    const events: { event: Awaited<ReturnType<typeof mapCalendarEvent>>; isNext: boolean }[] = [];
    let nextInvalid = false;
    for (const [index, item] of candidates.entries()) {
      try { events.push({ event: await mapCalendarEvent(item), isNext: index === 0 }); } catch {
        skipped++;
        if (index === 0) nextInvalid = true;
      }
    }
    if (!events.length) throw new GoogleCalendarError('NO_FUTURE_CLASSES', 'No hay clases futuras válidas para sincronizar.');
    const calendar = await this.#calendar.ensureCalendarExists(sub, confirmCreation);
    const result: SyncResult = { created: 0, alreadyExists: 0, failed: 0, skipped,
      syncedAt: new Date().toISOString(), calendarId: calendar.id, nextClass: nextInvalid ? 'failed' : null, errors: [] };
    let account = await this.#storage.getCalendarAccount(sub) ?? blank();
    for (const { event, isNext } of events) {
      let outcome: 'created' | 'alreadyExists' | 'failed';
      try {
        await this.#calendar.createEvent(sub, calendar.id, event);
        result.created++;
        outcome = 'created';
      } catch (error) {
        if (error instanceof GoogleCalendarError && error.status === 409) {
          try {
            const existing = await this.#calendar.getEvent(sub, calendar.id, event.id);
            const properties = existing.extendedProperties?.private;
            if (existing.id !== event.id || existing.status === 'cancelled' || properties?.managedBy !== 'smart-calendar-sync' ||
                properties.source !== 'schoolpack' || properties.fingerprint !== event.id) {
              throw new GoogleCalendarError('CONFLICT', 'Existe un evento con el mismo identificador que no pertenece a esta sincronización.');
            }
            result.alreadyExists++;
            outcome = 'alreadyExists';
          } catch (conflict) {
            result.failed++;
            outcome = 'failed';
            result.errors.push(conflict instanceof Error ? conflict.message : 'No se pudo verificar el conflicto.');
          }
        } else {
          result.failed++;
          outcome = 'failed';
          result.errors.push(error instanceof Error ? error.message : 'No se pudo crear el evento.');
        }
      }
      if (isNext) result.nextClass = outcome;
      result.syncedAt = new Date().toISOString();
      account = { ...account, lastResult: { ...result, errors: [...result.errors] } };
      await this.#storage.saveCalendarAccount(sub, account);
    }
    if (result.failed === 0) {
      account = { ...account, lastSuccessfulResult: result };
      await this.#storage.saveCalendarAccount(sub, account);
    }
    if ((await this.#auth.getIdentityContext()).sub !== sub) {
      throw new GoogleCalendarError('ACCOUNT_CHANGED', 'La cuenta de Google cambió durante la sincronización. Actualiza las clases.');
    }
    return { ok: true, result };
  }
}
