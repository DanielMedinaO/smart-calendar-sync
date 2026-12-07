import type { CalendarAccountState, CalendarStatus, SyncResponse, SyncResult } from '../models/google-calendar.model';
import type { StoredSmartClass } from '../models/storage.model';
import type { SmartClassesResponse } from '../models/messages';
import { mapCalendarEvent } from '../utils/calendar-event.mapper';
import { parseSmartDateTime } from '../utils/date';
import { logger } from '../utils/logger';
import { GoogleAuthError, GoogleAuthService } from './google-auth.service';
import { GoogleCalendarError, GoogleCalendarService } from './google-calendar.service';
import { StorageService } from './storage.service';

const MAX_AGE_MS = 15 * 60_000;
const blank = (): CalendarAccountState => ({ calendar: null, creationPending: false, lastResult: null, lastSuccessfulResult: null });

export class GoogleCalendarSyncService {
  readonly #auth: GoogleAuthService;
  readonly #calendar: GoogleCalendarService;
  readonly #storage: StorageService;
  #running: Promise<SyncResponse> | undefined;
  #pendingStudentSub: string | undefined;

  constructor(auth: GoogleAuthService, calendar: GoogleCalendarService, storage: StorageService) {
    this.#auth = auth;
    this.#calendar = calendar;
    this.#storage = storage;
  }

  get syncing(): boolean { return !!this.#running; }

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

  sync(confirmCreation: boolean, confirmStudent: boolean, refresh?: () => Promise<SmartClassesResponse>,
    progress?: (phase: string) => void): Promise<SyncResponse> {
    if (this.#running) return this.#running;
    const pending = this.#run(confirmCreation, confirmStudent, refresh, progress).catch((error: unknown): SyncResponse => {
      const code = error instanceof GoogleCalendarError ? error.code : error instanceof GoogleAuthError ? error.status : 'SYNC_ERROR';
      if (code !== 'CONFIRM_STUDENT' && code !== 'CONFIRM_CREATION') this.#pendingStudentSub = undefined;
      if (error instanceof GoogleAuthError) logger.warn('identidad_google=false');
      logger.error(`validacion=false codigo=${code}`);
      return { ok: false, code,
        message: error instanceof Error ? error.message : 'No fue posible sincronizar con Google Calendar.' };
    });
    this.#running = pending;
    void pending.finally(() => { if (this.#running === pending) this.#running = undefined; });
    return pending;
  }

  async #run(confirmCreation: boolean, confirmStudent: boolean, refresh?: () => Promise<SmartClassesResponse>,
    progress?: (phase: string) => void): Promise<SyncResponse> {
    progress?.('Verificando cuenta de Google...');
    const { sub } = await this.#auth.getIdentityContext();
    logger.info('identidad_google=true');
    let data = await this.#storage.getData();
    const age = data ? Date.now() - Date.parse(data.fetchedAt) : NaN;
    const ownerAvailable = await this.#storage.hasClassOwner();
    const matches = data ? await this.#storage.classesBelongTo(sub, data.fetchedAt) : false;
    logger.info(`contexto_disponible=${ownerAvailable} contexto_coincide=${matches} antiguedad_ms=${Number.isFinite(age) ? age : 'desconocida'}`);
    if (ownerAvailable && !matches) await this.#storage.clearClassOwner();
    if (!confirmStudent) {
      this.#pendingStudentSub = sub;
      throw new GoogleCalendarError('CONFIRM_STUDENT', 'Confirma que la sesión de SchoolPack corresponde a la cuenta de Google conectada.');
    }
    if (refresh && this.#pendingStudentSub !== sub) {
      this.#pendingStudentSub = sub;
      throw new GoogleCalendarError('CONFIRM_STUDENT', 'La cuenta de Google cambió o la confirmación expiró. Confirma nuevamente la sesión de SchoolPack.');
    }
    // SchoolPack does not expose a verified student identity; a fresh query and explicit
    // confirmation are needed even when the previous Google context is still fresh.
    if (refresh) {
      progress?.('Actualizando clases de SchoolPack...');
      const response = await refresh();
      if ((await this.#auth.getIdentityContext()).sub !== sub) {
        throw new GoogleCalendarError('ACCOUNT_CHANGED', 'La cuenta de Google cambió durante la consulta. Vuelve a sincronizar.');
      }
      if (!response.success) throw new GoogleCalendarError(response.errorCode, response.errorMessage);
      data = await this.#storage.getData();
    }
    progress?.('Validando clases...');
    if (!data || !data.classes.length) throw new GoogleCalendarError('NO_CLASSES', 'No hay clases disponibles en la sesión actual de SchoolPack.');
    const now = Date.now();
    const fetched = Date.parse(data.fetchedAt);
    if (!Number.isFinite(fetched) || fetched > now || now - fetched > MAX_AGE_MS) {
      throw new GoogleCalendarError('STALE_CLASSES', 'Los datos tienen más de 15 minutos. Actualiza las clases en SchoolPack antes de sincronizar.');
    }
    if (!await this.#storage.classesBelongTo(sub, data.fetchedAt)) {
      throw new GoogleCalendarError('REFRESH_FOR_ACCOUNT', refresh
        ? 'No se pudo asociar la consulta con la cuenta de Google. Comprueba la conexión y vuelve a sincronizar.'
        : 'Actualiza las clases con esta cuenta de Google conectada antes de sincronizar.');
    }
    logger.info(`validacion=true clases=${data.classes.length}`);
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
    progress?.('Preparando calendario...');
    const calendar = await this.#calendar.ensureCalendarExists(sub, confirmCreation);
    const result: SyncResult = { created: 0, alreadyExists: 0, failed: 0, skipped,
      syncedAt: new Date().toISOString(), calendarId: calendar.id, nextClass: nextInvalid ? 'failed' : null, errors: [] };
    let account = await this.#storage.getCalendarAccount(sub) ?? blank();
    progress?.('Sincronizando eventos...');
    for (const { event, isNext } of events) {
      const current = await this.#storage.getData();
      if (!current || JSON.stringify(current) !== JSON.stringify(data) ||
          !await this.#storage.classesBelongTo(sub, data.fetchedAt)) {
        throw new GoogleCalendarError('CONTEXT_CHANGED', 'Las clases cambiaron durante la sincronización. Vuelve a intentarlo.');
      }
      let outcome: 'created' | 'alreadyExists' | 'failed';
      try {
        await this.#calendar.createEvent(sub, calendar.id, event);
        result.created++;
        outcome = 'created';
      } catch (error) {
        if (error instanceof GoogleCalendarError && error.code === 'ACCOUNT_CHANGED') throw error;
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
            if (conflict instanceof GoogleCalendarError && conflict.code === 'ACCOUNT_CHANGED') throw conflict;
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
    progress?.('Sincronización completada.');
    this.#pendingStudentSub = undefined;
    return { ok: true, result };
  }
}
