import type { CalendarAccountState, CalendarStatus, SyncResponse, SyncResult } from '../models/google-calendar.model';
import type { StoredSmartClass } from '../models/storage.model';
import type { SmartClassesResponse } from '../models/messages';
import { mapCalendarEvent } from '../utils/calendar-event.mapper';
import { parseSmartDateTime } from '../utils/date';
import { logger } from '../utils/logger';
import { GoogleAuthError, GoogleAuthService } from './google-auth.service';
import { AccountLinkingService, type SyncDestination } from './account-linking.service';
import { GoogleCalendarError, GoogleCalendarService } from './google-calendar.service';
import { StorageService } from './storage.service';

const MAX_AGE_MS = 15 * 60_000;
const blank = (): CalendarAccountState => ({ calendar: null, creationPending: false, lastResult: null, lastSuccessfulResult: null });
export interface SyncFetchResult {
  response: SmartClassesResponse;
  studentFingerprint: string | null;
  verifyStudent: () => Promise<boolean>;
}

export class GoogleCalendarSyncService {
  readonly #auth: GoogleAuthService;
  readonly #calendar: GoogleCalendarService;
  readonly #storage: StorageService;
  readonly #linking: AccountLinkingService;
  #running: Promise<SyncResponse> | undefined;
  #runningAutomatic = false;
  #pendingManual: Promise<SyncResponse> | undefined;
  #pendingDestination: SyncDestination | undefined;

  constructor(auth: GoogleAuthService, calendar: GoogleCalendarService, storage: StorageService, linking: AccountLinkingService) {
    this.#auth = auth;
    this.#calendar = calendar;
    this.#storage = storage;
    this.#linking = linking;
  }

  get syncing(): boolean { return !!this.#running || !!this.#pendingManual; }

  clearPendingDestination(): void { this.#pendingDestination = undefined; }

  async status(): Promise<CalendarStatus> {
    try {
      let sub: string;
      ({ sub } = await this.#auth.getIdentityContext());
      const account = await this.#storage.getCalendarAccount(sub);
      const automatic = await this.#storage.getAutoSyncResult(sub);
      const destination = await this.#linking.get();
      if (destination && destination.googleSub !== sub) {
        await this.#linking.unlink();
        await this.#storage.clearClassOwner();
      }
      const recentFailure = automatic && !automatic.result.ok &&
        !['AUTHORIZATION_REQUIRED', 'HTTP_401'].includes(automatic.result.code) &&
        Date.parse(automatic.at) >= Date.parse(account?.lastResult?.syncedAt ?? '1970-01-01T00:00:00Z')
        ? automatic.result.message : null;
      return { linked: destination?.googleSub === sub, calendar: account?.calendar ?? null, lastResult: account?.lastResult ?? null,
        lastSuccessfulResult: account?.lastSuccessfulResult ?? null, syncing: this.syncing, error: recentFailure };
    } catch (error) {
      return { linked: false, calendar: null, lastResult: null, lastSuccessfulResult: null, syncing: this.syncing,
        error: error instanceof Error ? error.message : 'No se pudo verificar Google Calendar.' };
    }
  }

  sync(confirmCreation: boolean, confirmDestination: boolean, refresh: () => Promise<SyncFetchResult>,
    progress?: (phase: string) => void): Promise<SyncResponse> {
    return this.#start(confirmCreation, confirmDestination, refresh, false, progress);
  }

  syncAutomatic(refresh: () => Promise<SyncFetchResult>): Promise<SyncResponse> {
    return this.#start(false, false, refresh, true);
  }

  #start(confirmCreation: boolean, confirmDestination: boolean, refresh: () => Promise<SyncFetchResult>,
    automatic: boolean, progress?: (phase: string) => void): Promise<SyncResponse> {
    if (automatic && this.#running) return Promise.resolve({
      ok: false, code: 'SYNC_IN_PROGRESS', message: 'Ya hay una sincronización en curso.',
    });
    if (!automatic && this.#pendingManual) return this.#pendingManual;
    if (this.#running && this.#runningAutomatic) {
      const current = this.#running;
      const queued = current.then(() => {
        if (this.#running === current) this.#running = undefined;
        this.#pendingManual = undefined;
        return this.#start(confirmCreation, confirmDestination, refresh, false, progress);
      });
      this.#pendingManual = queued;
      return queued;
    }
    if (this.#running) return this.#running;
    const pending = this.#run(confirmCreation, confirmDestination, refresh, progress, automatic).catch(async (error: unknown): Promise<SyncResponse> => {
      const code = error instanceof GoogleCalendarError ? error.code : error instanceof GoogleAuthError ? error.status : 'SYNC_ERROR';
      if (code !== 'CONFIRM_DESTINATION' && code !== 'CONFIRM_CREATION') this.#pendingDestination = undefined;
      if (error instanceof GoogleCalendarError && (error.code === 'ACCOUNT_CHANGED' || error.code === 'CONTEXT_CHANGED')) {
        await this.#linking.unlink();
        await this.#storage.clearClassOwner();
      }
      logger.error(`validacion=false codigo=${code}`);
      return { ok: false, code,
        message: error instanceof Error ? error.message : 'No fue posible sincronizar con Google Calendar.' };
    });
    this.#running = pending;
    this.#runningAutomatic = automatic;
    void pending.finally(() => { if (this.#running === pending) this.#running = undefined; }).catch(() => undefined);
    return pending;
  }

  async #run(confirmCreation: boolean, confirmDestination: boolean, refresh: () => Promise<SyncFetchResult>,
    progress?: (phase: string) => void, automatic = false): Promise<SyncResponse> {
    progress?.('Verificando cuenta de Google...');
    const { sub } = await this.#auth.getIdentityContext();
    logger.info('identidad_google=true');
    let data = await this.#storage.getData();
    const age = data ? Date.now() - Date.parse(data.fetchedAt) : NaN;
    const ownerAvailable = await this.#storage.hasClassOwner();
    const matches = data ? await this.#storage.classesBelongTo(sub, data.fetchedAt) : false;
    logger.info(`contexto_disponible=${ownerAvailable} contexto_coincide=${matches} antiguedad_ms=${Number.isFinite(age) ? age : 'desconocida'}`);
    if (ownerAvailable && !matches) await this.#storage.clearClassOwner();
    progress?.('Actualizando clases de SchoolPack...');
    let fetched: SyncFetchResult;
    try {
      fetched = await refresh();
    } catch (error) {
      if (!automatic && !(error instanceof GoogleAuthError)) {
        await this.#linking.unlink();
        await this.#storage.clearClassOwner();
      }
      throw error;
    }
    if ((await this.#auth.getIdentityContext()).sub !== sub) {
      await this.#linking.unlink();
      await this.#storage.clearClassOwner();
      throw new GoogleCalendarError('ACCOUNT_CHANGED', 'La cuenta de Google cambió durante la consulta. Vuelve a sincronizar.');
    }
    if (!fetched.response.success) {
      if (fetched.response.errorCode !== 'GOOGLE_IDENTITY_UNAVAILABLE') {
        await this.#linking.unlink();
        await this.#storage.clearClassOwner();
      }
      throw new GoogleCalendarError(fetched.response.errorCode, fetched.response.errorMessage);
    }
    if (!fetched.studentFingerprint) {
      await this.#linking.unlink();
      await this.#storage.clearClassOwner();
      throw new GoogleCalendarError('STUDENT_IDENTITY_UNAVAILABLE', 'No se pudo identificar al estudiante. Abre SchoolPack y verifica la sesión antes de sincronizar.');
    }
    const destination = { googleSub: sub, studentFingerprint: fetched.studentFingerprint };
    const needsAuthorization = !await this.#linking.matches(destination);
    if (automatic && needsAuthorization) {
      throw new GoogleCalendarError('ACCOUNT_LINK_REQUIRED', 'El destino ya no está autorizado. Sincroniza manualmente para confirmarlo.');
    }
    if (needsAuthorization) await this.#linking.unlink();
    data = await this.#storage.getData();
    progress?.('Validando clases...');
    if (!data || !data.classes.length) {
      if (needsAuthorization) await this.#storage.clearClassOwner();
      throw new GoogleCalendarError('NO_CLASSES', 'No hay clases disponibles en la sesión actual de SchoolPack.');
    }
    const now = Date.now();
    const fetchedAtMs = Date.parse(data.fetchedAt);
    if (!Number.isFinite(fetchedAtMs) || fetchedAtMs > now || now - fetchedAtMs > MAX_AGE_MS) {
      if (needsAuthorization) await this.#storage.clearClassOwner();
      throw new GoogleCalendarError('STALE_CLASSES', 'Los datos tienen más de 15 minutos. Actualiza las clases en SchoolPack antes de sincronizar.');
    }
    if (data.fetchedAt !== fetched.response.fetchedAt || !await this.#storage.classesBelongTo(sub, data.fetchedAt)) {
      if (needsAuthorization) await this.#storage.clearClassOwner();
      throw new GoogleCalendarError('REFRESH_FOR_ACCOUNT', 'No se pudo asociar la consulta con la cuenta de Google. Comprueba la conexión y vuelve a sincronizar.');
    }
    if (needsAuthorization) {
      await this.#storage.clearClassOwner();
      const pending = this.#pendingDestination;
      if (!confirmDestination || pending?.googleSub !== sub || pending.studentFingerprint !== destination.studentFingerprint) {
        this.#pendingDestination = destination;
        throw new GoogleCalendarError('CONFIRM_DESTINATION', 'Autoriza enviar las clases de la sesión actual a la cuenta de Google conectada.');
      }
      if (!await fetched.verifyStudent() || (await this.#auth.getIdentityContext()).sub !== sub) {
        throw new GoogleCalendarError('CONTEXT_CHANGED', 'La sesión cambió. Vuelve a iniciar la sincronización.');
      }
      await this.#linking.authorize(destination);
      // The confirmed attempt has freshly fetched classes; restore its verified owner.
      if (fetched.response.success) await this.#storage.saveClassOwner(sub, fetched.response.fetchedAt, fetched.response.classes);
    }
    if (!await this.#storage.classesBelongTo(sub, data.fetchedAt)) {
      throw new GoogleCalendarError('REFRESH_FOR_ACCOUNT', 'No se pudo asociar la consulta con la cuenta de Google. Comprueba la conexión y vuelve a sincronizar.');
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
    const verifyDestination = async (): Promise<void> => {
      if (!await fetched.verifyStudent() || !await this.#linking.matches(destination)) {
        await this.#linking.unlink();
        await this.#storage.clearClassOwner();
        throw new GoogleCalendarError('CONTEXT_CHANGED', 'La sesión de SchoolPack cambió o no está disponible. Vuelve a sincronizar.');
      }
      if ((await this.#auth.getIdentityContext()).sub !== sub) {
        await this.#linking.unlink();
        await this.#storage.clearClassOwner();
        throw new GoogleCalendarError('ACCOUNT_CHANGED', 'La cuenta de Google cambió. Vuelve a sincronizar.');
      }
    };
    await verifyDestination();
    progress?.('Preparando calendario...');
    const calendar = await this.#calendar.ensureCalendarExists(sub, confirmCreation);
    const result: SyncResult = { created: 0, alreadyExists: 0, failed: 0, skipped,
      syncedAt: new Date().toISOString(), calendarId: calendar.id, nextClass: nextInvalid ? 'failed' : null, errors: [] };
    let account = await this.#storage.getCalendarAccount(sub) ?? blank();
    progress?.('Sincronizando eventos...');
    for (const { event, isNext } of events) {
      await verifyDestination();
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
        if (error instanceof GoogleAuthError) throw error;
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
            if (conflict instanceof GoogleAuthError) throw conflict;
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
    this.#pendingDestination = undefined;
    return { ok: true, result };
  }
}
