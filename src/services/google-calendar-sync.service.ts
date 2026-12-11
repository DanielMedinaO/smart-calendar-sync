import type { CalendarAccountState, CalendarStatus, SyncResponse, SyncResult } from '../models/google-calendar.model';
import type { StoredSmartClass } from '../models/storage.model';
import type { SmartClassesResponse } from '../models/messages';
import { mapCalendarEvent } from '../utils/calendar-event.mapper';
import { bogotaDayStartMs, getCurrentMonthRange, isWithinRange, parseSmartDateTime } from '../utils/date';
import { logger } from '../utils/logger';
import { GoogleAuthError, GoogleAuthService } from './google-auth.service';
import { AccountLinkingService, type SyncDestination } from './account-linking.service';
import { GoogleCalendarError, GoogleCalendarService } from './google-calendar.service';
import { canonicalStorageValue, StorageService } from './storage.service';
import type { CancellationJob } from './sync-queue.service';

const MAX_AGE_MS = 15 * 60_000;
const RETRYABLE_CODES = new Set(['NETWORK', 'RATE_LIMIT', 'HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_504']);
const blank = (): CalendarAccountState => ({ calendar: null, creationPending: false, lastResult: null, lastSuccessfulResult: null });
export interface SyncFetchResult {
  response: SmartClassesResponse;
  studentFingerprint: string | null;
  verifyStudent: () => Promise<boolean>;
  verifySnapshot?: () => Promise<boolean>;
  invalidationRevision?: string;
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
  #pendingLegacy: { context: string; calendarId: string; eventId: string; etag?: string } | undefined;

  constructor(auth: GoogleAuthService, calendar: GoogleCalendarService, storage: StorageService, linking: AccountLinkingService) {
    this.#auth = auth;
    this.#calendar = calendar;
    this.#storage = storage;
    this.#linking = linking;
  }

  get syncing(): boolean { return !!this.#running || !!this.#pendingManual; }

  clearPendingDestination(): void { this.#pendingDestination = undefined; this.#pendingLegacy = undefined; }

  async #deletionScope(fetched: SyncFetchResult, cancellations: CancellationJob[]) {
    if (!fetched.response.success || !fetched.response.cancellationEvidence || !fetched.response.queryRange ||
        fetched.response.skippedCount !== 0 || !fetched.studentFingerprint) {
      const code = !fetched.response.success ? 'FETCH_FAILED'
        : !fetched.response.cancellationEvidence ? 'XML_EVIDENCE_INVALID'
          : !fetched.response.queryRange ? 'RANGE_MISSING'
            : fetched.response.skippedCount !== 0 ? 'CLASSES_SKIPPED' : 'STUDENT_MISSING';
      logger.warn(`CANCELLATION_EVIDENCE codigo=${code}`);
      throw new GoogleCalendarError('INCOMPLETE_CLASSES', 'No se pudo verificar el horario para la cancelación.');
    }
    const response = fetched.response;
    const range = response.queryRange;
    const data = await this.#storage.getData();
    const destination = await this.#linking.get();
    if (!range || !data || !destination || destination.studentFingerprint !== fetched.studentFingerprint) {
      throw new GoogleCalendarError('CONTEXT_CHANGED', 'La vinculación o el horario cambiaron.');
    }
    const account = await this.#storage.getCalendarAccount(destination.googleSub);
    if (!account?.calendar) throw new GoogleCalendarError('CONTEXT_CHANGED', 'No hay un calendario vinculado.');
    const calendarId = account.calendar.id;
    const context = await this.#linking.context(destination, false);
    if (!context || cancellations.some((item) => item.context !== context)) {
      throw new GoogleCalendarError('CONTEXT_CHANGED', 'La vinculación cambió.');
    }
    const verify = async (): Promise<void> => {
      const current = await this.#storage.getData();
      const latestAccount = await this.#storage.getCalendarAccount(destination.googleSub);
      const age = Date.now() - Date.parse(response.fetchedAt);
      if (!await fetched.verifyStudent() || (fetched.verifySnapshot && !await fetched.verifySnapshot()) ||
          (await this.#auth.getIdentityContext()).sub !== destination.googleSub ||
          await this.#linking.context(destination, false) !== context || latestAccount?.calendar?.id !== calendarId ||
          !current || canonicalStorageValue(current) !== canonicalStorageValue(data) ||
          !await this.#storage.classesBelongTo(destination.googleSub, response.fetchedAt) ||
          data.fetchedAt !== response.fetchedAt || !Number.isFinite(age) || age < 0 || age > MAX_AGE_MS ||
          canonicalStorageValue(data.queryRange) !== canonicalStorageValue(range) ||
          canonicalStorageValue(data.classes) !== canonicalStorageValue(response.classes.map(({ notes: _notes, ...item }) => item))) {
        throw new GoogleCalendarError('CONTEXT_CHANGED', 'La cuenta o el horario cambiaron durante la cancelación.');
      }
    };
    return { response, range, data, destination, calendarId, context, verify };
  }

  async deleteCancelled(fetched: SyncFetchResult, cancellations: CancellationJob[]): Promise<number> {
    const { response: _response, range, data, destination, calendarId, context, verify } = await this.#deletionScope(fetched, cancellations);
    let deleted = 0;
    logger.info(`CANCELLATION_VERIFICATION_STARTED candidatas=${cancellations.length}`);
    for (const entry of data.classes) {
      const start = parseSmartDateTime(entry.startTime);
      if (!start) throw new GoogleCalendarError('INCOMPLETE_CLASSES', 'Una clase del horario no se pudo validar.');
      if (start.epochMs >= Date.now()) {
        try { await mapCalendarEvent(entry); }
        catch { throw new GoogleCalendarError('INCOMPLETE_CLASSES', 'Una clase futura no se pudo validar.'); }
      }
    }
    for (const item of cancellations) {
      await verify();
      if (item.startMs <= Date.now()) {
        logger.info('EVENT_DELETE_SKIPPED codigo=PAST_EVENT');
        continue;
      }
      if (item.startMs < bogotaDayStartMs(range.from) || item.startMs >= bogotaDayStartMs(range.to)) {
        logger.warn('CANCELLATION_EVIDENCE codigo=OUTSIDE_RANGE');
        throw new GoogleCalendarError('INCOMPLETE_CLASSES', 'La consulta no cubre la clase cancelada.');
      }
      if (data.classes.some((entry) => parseSmartDateTime(entry.startTime)?.epochMs === item.startMs)) {
        logger.info('EVENT_DELETE_SKIPPED codigo=CLASS_ACTIVE');
        continue;
      }
      const assertMissing = async (): Promise<void> => {
        await verify();
        const calendar = await this.#calendar.ensureCalendarExists(destination.googleSub, false);
        if (calendar.id !== calendarId) throw new GoogleCalendarError('CONTEXT_CHANGED', 'El calendario vinculado cambió.');
        await verify();
        try {
          const current = await this.#calendar.getEvent(destination.googleSub, calendarId, item.eventId);
          if (current.id !== item.eventId || current.status !== 'cancelled') {
            throw new GoogleCalendarError('EVENT_CONFLICT', 'El evento reapareció durante la verificación.');
          }
        } catch (error) {
          if (!(error instanceof GoogleCalendarError) || ![404, 410].includes(error.status ?? 0)) throw error;
        }
      };
      for (let attempt = 0; ; attempt++) {
        let existing;
        try {
          existing = await this.#calendar.getEvent(destination.googleSub, calendarId, item.eventId);
        } catch (error) {
          if (!(error instanceof GoogleCalendarError) || ![404, 410].includes(error.status ?? 0)) throw error;
          await assertMissing();
          break;
        }
        if (existing.id !== item.eventId) throw new GoogleCalendarError('EVENT_CONFLICT', 'Google Calendar devolvió otro evento.');
        if (existing.status === 'cancelled') break;
        if (!existing.startTime || Date.parse(existing.startTime) !== item.startMs) {
          throw new GoogleCalendarError('EVENT_CONFLICT', 'El horario del evento cambió.');
        }
        await verify();
        try {
          logger.info('EVENT_DELETE_STARTED');
          await this.#calendar.deleteManagedEvent(destination.googleSub, calendarId, existing, context);
          deleted++;
          logger.info('EVENT_DELETE_COMPLETED codigo=HTTP_204');
          break;
        } catch (error) {
          if (error instanceof GoogleCalendarError && [404, 410].includes(error.status ?? 0)) {
            await assertMissing();
            break;
          }
          if (error instanceof GoogleCalendarError && error.status === 412 && attempt === 0) {
            logger.warn('EVENT_DELETE_RECHECK codigo=ETAG_CHANGED');
            continue;
          }
          throw error;
        }
      }
    }
    return deleted;
  }

  /** Deletes managed future events inside the queried range whose reservation is absent from the verified SchoolPack snapshot. */
  async reconcileOrphans(fetched: SyncFetchResult): Promise<number> {
    const { range, data, destination, calendarId, context, verify } = await this.#deletionScope(fetched, []);
    for (const entry of data.classes) {
      if (!parseSmartDateTime(entry.startTime)) throw new GoogleCalendarError('INCOMPLETE_CLASSES', 'Una clase del horario no se pudo validar.');
    }
    const active = new Set<string>();
    for (const entry of data.classes) {
      try { active.add((await mapCalendarEvent(entry)).id); }
      catch { throw new GoogleCalendarError('INCOMPLETE_CLASSES', 'Una clase del horario no se pudo validar.'); }
    }
    logger.info('RECONCILIATION_STARTED');
    await verify();
    const from = new Date(Math.max(Date.now(), bogotaDayStartMs(range.from)));
    const to = new Date(bogotaDayStartMs(range.to));
    if (from >= to) return 0;
    const listed = await this.#calendar.listManagedEvents(destination.googleSub, calendarId, from, to);
    const orphans = listed.filter((event) => event.status === 'confirmed' && !event.recurringException && event.id &&
      !active.has(event.id) && event.extendedProperties?.private?.syncContext === context && event.extendedProperties.private.fingerprint === event.id && event.startTime && Date.parse(event.startTime) > Date.now() &&
      Date.parse(event.startTime) >= from.getTime() && Date.parse(event.startTime) < to.getTime());
    logger.info(`RECONCILIATION_PLAN_CREATED listados=${listed.length} huerfanos=${orphans.length}`);
    let deleted = 0;
    for (const orphan of orphans) {
      for (let attempt = 0; ; attempt++) {
        await verify();
        let existing = orphan;
        if (attempt > 0) {
          try { existing = await this.#calendar.getEvent(destination.googleSub, calendarId, orphan.id); }
          catch (error) {
            if (error instanceof GoogleCalendarError && [404, 410].includes(error.status ?? 0)) break;
            throw error;
          }
          if (existing.status === 'cancelled') break;
          if (existing.startTime !== orphan.startTime) { logger.info('EVENT_DELETE_SKIPPED codigo=EVENT_CHANGED'); break; }
        }
        try {
          logger.info('EVENT_DELETE_STARTED');
          await this.#calendar.deleteManagedEvent(destination.googleSub, calendarId, existing, context);
          deleted++;
          logger.info('EVENT_DELETE_COMPLETED codigo=HTTP_204');
          break;
        } catch (error) {
          if (error instanceof GoogleCalendarError && [404, 410].includes(error.status ?? 0)) break;
          if (error instanceof GoogleCalendarError && error.status === 412 && attempt === 0) continue;
          throw error;
        }
      }
    }
    logger.info(`RECONCILIATION_COMPLETED eliminadas=${deleted}`);
    return deleted;
  }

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
        !['AUTHORIZATION_REQUIRED', 'HTTP_401', 'NO_CLASSES', 'NO_FUTURE_CLASSES'].includes(automatic.result.code) &&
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
    progress?: (phase: string) => void, confirmLegacy = false): Promise<SyncResponse> {
    return this.#start(confirmCreation, confirmDestination, refresh, false, progress, confirmLegacy);
  }

  syncAutomatic(refresh: () => Promise<SyncFetchResult>): Promise<SyncResponse> {
    return this.#start(false, false, refresh, true);
  }

  #start(confirmCreation: boolean, confirmDestination: boolean, refresh: () => Promise<SyncFetchResult>,
    automatic: boolean, progress?: (phase: string) => void, confirmLegacy = false): Promise<SyncResponse> {
    if (automatic && this.#running) return Promise.resolve({
      ok: false, code: 'SYNC_IN_PROGRESS', message: 'Ya hay una sincronización en curso.',
    });
    if (!automatic && this.#pendingManual) return this.#pendingManual;
    if (this.#running && this.#runningAutomatic) {
      const current = this.#running;
      const queued = current.then(() => {
        if (this.#running === current) this.#running = undefined;
        this.#pendingManual = undefined;
        return this.#start(confirmCreation, confirmDestination, refresh, false, progress, confirmLegacy);
      });
      this.#pendingManual = queued;
      return queued;
    }
    if (this.#running) return this.#running;
    const pending = this.#run(confirmCreation, confirmDestination, refresh, progress, automatic, confirmLegacy).catch(async (error: unknown): Promise<SyncResponse> => {
      const code = error instanceof GoogleCalendarError ? error.code : error instanceof GoogleAuthError ? error.status : 'SYNC_ERROR';
      if (code !== 'CONFIRM_DESTINATION' && code !== 'CONFIRM_CREATION') this.#pendingDestination = undefined;
      if (error instanceof GoogleCalendarError && (error.code === 'ACCOUNT_CHANGED' || error.code === 'CONTEXT_CHANGED')) {
        await this.#linking.unlink();
        await this.#storage.clearClassOwner();
      }
      logger.error(`validacion=false codigo=${code}`);
      return { ok: false, code,
        message: error instanceof Error ? error.message : 'No fue posible sincronizar con Google Calendar.',
        ...(error instanceof GoogleAuthError && ['NETWORK_ERROR', 'RATE_LIMIT'].includes(error.reason)
          ? { retryableCode: error.reason === 'NETWORK_ERROR' ? 'NETWORK' : 'RATE_LIMIT' } : {}),
        ...(error instanceof GoogleCalendarError && error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}) };
    });
    this.#running = pending;
    this.#runningAutomatic = automatic;
    void pending.finally(() => { if (this.#running === pending) this.#running = undefined; }).catch(() => undefined);
    return pending;
  }

  async #run(confirmCreation: boolean, confirmDestination: boolean, refresh: () => Promise<SyncFetchResult>,
    progress?: (phase: string) => void, automatic = false, confirmLegacy = false): Promise<SyncResponse> {
    const confirmedLegacy = !automatic && confirmLegacy ? this.#pendingLegacy : undefined;
    if (!automatic) this.#pendingLegacy = undefined;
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
      if (!automatic && fetched.response.errorCode !== 'GOOGLE_IDENTITY_UNAVAILABLE') {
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
    const verifySnapshot = async (): Promise<void> => {
      if (fetched.verifySnapshot && !await fetched.verifySnapshot()) {
        throw new GoogleCalendarError('STALE_CLASSES', 'Hay una actualización de SchoolPack pendiente.');
      }
    };
    await verifySnapshot();
    const destination = { googleSub: sub, studentFingerprint: fetched.studentFingerprint };
    const needsAuthorization = !await this.#linking.matches(destination);
    if (automatic && needsAuthorization) {
      throw new GoogleCalendarError('ACCOUNT_LINK_REQUIRED', 'El destino ya no está autorizado. Sincroniza manualmente para confirmarlo.');
    }
    if (needsAuthorization) await this.#linking.unlink();
    data = await this.#storage.getData();
    progress?.('Validando clases...');
    if (!data) {
      if (needsAuthorization) await this.#storage.clearClassOwner();
      throw new GoogleCalendarError('INCOMPLETE_CLASSES', 'No se pudieron verificar los datos de la consulta de SchoolPack.');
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
    const starts = data.classes.map((item) => parseSmartDateTime(item.startTime));
    if (starts.every((start) => start && start.epochMs < now)) {
      if (fetched.response.skippedCount > 0) {
        throw new GoogleCalendarError('INCOMPLETE_CLASSES', 'La consulta de SchoolPack contiene clases inválidas.');
      }
      const context = needsAuthorization ? null : await this.#linking.context(destination, false);
      if (!await fetched.verifyStudent() || (await this.#auth.getIdentityContext()).sub !== sub ||
          (!needsAuthorization && (!context || await this.#linking.context(destination, false) !== context))) {
        await this.#linking.unlink();
        await this.#storage.clearClassOwner();
        throw new GoogleCalendarError('CONTEXT_CHANGED', 'La sesión cambió. Vuelve a iniciar la sincronización.');
      }
      const current = await this.#storage.getData();
      const currentAge = Date.now() - fetchedAtMs;
      if (!current || canonicalStorageValue(current) !== canonicalStorageValue(data) ||
          !await this.#storage.classesBelongTo(sub, data.fetchedAt) || currentAge < 0 || currentAge > MAX_AGE_MS) {
        throw new GoogleCalendarError('CONTEXT_CHANGED', 'Las clases cambiaron durante la sincronización. Vuelve a intentarlo.');
      }
      const account = await this.#storage.getCalendarAccount(sub) ?? blank();
      const result: SyncResult = { created: 0, alreadyExists: 0, restored: 0, failed: 0, skipped: 0,
        syncedAt: new Date().toISOString(), calendarId: account.calendar?.id ?? null,
        nextClass: null, errors: [], noFutureClasses: true };
      if (needsAuthorization) await this.#storage.clearClassOwner();
      else await this.#storage.saveCalendarAccount(sub, { ...account, lastResult: result, lastSuccessfulResult: result });
      this.#pendingDestination = undefined;
      progress?.('No hay clases futuras para sincronizar.');
      return { ok: true, result };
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
    const syncContext = await this.#linking.context(destination, true);
    if (!syncContext) throw new GoogleCalendarError('CONTEXT_CHANGED', 'La vinculación cambió. Vuelve a sincronizar.');
    logger.info(`validacion=true clases=${data.classes.length}`);
    let skipped = 0;
    const candidates: StoredSmartClass[] = [];
    for (const item of data.classes) {
      const start = parseSmartDateTime(item.startTime);
      if (!start || start.epochMs < now) skipped++;
      else candidates.push(item);
    }
    candidates.sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime));
    const events: { event: Awaited<ReturnType<typeof mapCalendarEvent>>; item: StoredSmartClass; isNext: boolean }[] = [];
    let nextInvalid = false;
    for (const [index, item] of candidates.entries()) {
      try {
        const event = await mapCalendarEvent(item);
        event.extendedProperties.private.syncContext = syncContext;
        events.push({ event, item, isNext: index === 0 });
      } catch {
        skipped++;
        if (index === 0) nextInvalid = true;
      }
    }
    if (!events.length) throw new GoogleCalendarError('INCOMPLETE_CLASSES', 'No se pudieron validar las clases de la consulta de SchoolPack.');
    const verifyDestination = async (): Promise<void> => {
      if (!await fetched.verifyStudent() || await this.#linking.context(destination, false) !== syncContext) {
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
    const result: SyncResult = { created: 0, alreadyExists: 0, restored: 0, failed: 0, skipped,
      syncedAt: new Date().toISOString(), calendarId: calendar.id, nextClass: nextInvalid ? 'failed' : null, errors: [] };
    let account = await this.#storage.getCalendarAccount(sub) ?? blank();
    progress?.('Sincronizando eventos...');
    for (const { event, item, isNext } of events) {
      await verifySnapshot();
      await verifyDestination();
      const current = await this.#storage.getData();
      if (!current || canonicalStorageValue(current) !== canonicalStorageValue(data) ||
          !await this.#storage.classesBelongTo(sub, data.fetchedAt)) {
        throw new GoogleCalendarError('CONTEXT_CHANGED', 'Las clases cambiaron durante la sincronización. Vuelve a intentarlo.');
      }
      let outcome: 'created' | 'alreadyExists' | 'restored' | 'failed';
      try {
        await this.#calendar.createEvent(sub, calendar.id, event);
        result.created++;
        outcome = 'created';
      } catch (error) {
        if (error instanceof GoogleAuthError) throw error;
        if (error instanceof GoogleCalendarError && error.code === 'ACCOUNT_CHANGED') throw error;
        if (error instanceof GoogleCalendarError && error.status === 409) {
          try {
            for (let attempt = 0; ; attempt++) {
              const existing = await this.#calendar.getEvent(sub, calendar.id, event.id);
              const properties = existing.extendedProperties?.private;
              if (existing.id !== event.id || existing.recurringException ||
                  properties?.managedBy !== 'smart-calendar-sync' || properties.source !== 'schoolpack' ||
                  properties.fingerprint !== event.extendedProperties.private.fingerprint ||
                  properties.schemaVersion !== event.extendedProperties.private.schemaVersion ||
                  (properties.syncContext !== undefined && properties.syncContext !== syncContext) ||
                  !['confirmed', 'cancelled'].includes(existing.status ?? '')) {
                throw new GoogleCalendarError('EVENT_CONFLICT', 'Conflicto de evento: procedencia, fingerprint o estado insuficientes o diferentes; no se modificó.');
              }
              await verifyDestination();
              await verifySnapshot();
              const latest = await this.#storage.getData();
              const latestAccount = await this.#storage.getCalendarAccount(sub);
              const currentAge = Date.now() - fetchedAtMs;
              const range = fetched.response.queryRange ?? getCurrentMonthRange(new Date(fetchedAtMs));
              const start = parseSmartDateTime(item.startTime);
              const responseClasses = fetched.response.classes.map(({ notes: _notes, ...rest }) => rest);
              if (!latest || canonicalStorageValue(latest) !== canonicalStorageValue(data) ||
                  !await this.#storage.classesBelongTo(sub, data.fetchedAt) || latestAccount?.calendar?.id !== calendar.id ||
                  currentAge < 0 || currentAge > MAX_AGE_MS || !start || start.epochMs < Date.now() ||
                  latest.queryRange.from !== range.from || latest.queryRange.to !== range.to ||
                  !isWithinRange(start.epochMs, range) || canonicalStorageValue(responseClasses) !== canonicalStorageValue(latest.classes)) {
                throw new GoogleCalendarError('CONTEXT_CHANGED', 'La consulta, la clase o el calendario cambiaron o están desactualizados. Vuelve a sincronizar.');
              }
              if (existing.status === 'confirmed') {
                result.alreadyExists++;
                outcome = 'alreadyExists';
                break;
              }
              if (fetched.response.skippedCount !== 0) {
                throw new GoogleCalendarError('INCOMPLETE_CLASSES', 'La consulta de SchoolPack está incompleta; no se restauró el evento.');
              }
              if (properties.syncContext === undefined &&
                  (!confirmedLegacy || confirmedLegacy.context !== syncContext || confirmedLegacy.calendarId !== calendar.id ||
                    confirmedLegacy.eventId !== event.id || confirmedLegacy.etag !== existing.etag)) {
                if (!automatic) this.#pendingLegacy = { context: syncContext, calendarId: calendar.id, eventId: event.id, etag: existing.etag };
                throw new GoogleCalendarError(automatic ? 'LEGACY_CONFIRMATION_REQUIRED' : 'CONFIRM_LEGACY',
                  `El evento antiguo ${event.summary} (${event.start.dateTime}) coincide con la clase actual, pero no se puede demostrar su vinculación anterior. Confirma su recuperación para asociarlo al destino actual.`);
              }
              try {
                await this.#calendar.restoreEvent(sub, calendar.id, event, existing);
                result.restored++;
                outcome = 'restored';
                break;
              } catch (restoreError) {
                if (restoreError instanceof GoogleCalendarError && restoreError.status === 412 && attempt === 0) continue;
                throw restoreError;
              }
            }
          } catch (conflict) {
            if (conflict instanceof GoogleAuthError) throw conflict;
            if (conflict instanceof GoogleCalendarError &&
                ['ACCOUNT_CHANGED', 'CONTEXT_CHANGED', 'CONFIRM_LEGACY', 'LEGACY_CONFIRMATION_REQUIRED'].includes(conflict.code)) throw conflict;
            result.failed++;
            outcome = 'failed';
            if (conflict instanceof GoogleCalendarError && RETRYABLE_CODES.has(conflict.code)) {
              result.retryableError = { code: conflict.code, retryAfterMs: Math.max(result.retryableError?.retryAfterMs ?? 0, conflict.retryAfterMs ?? 0) };
            }
            result.errors.push(conflict instanceof GoogleCalendarError ? `${conflict.code}: ${conflict.message}` :
              conflict instanceof Error ? conflict.message : 'No se pudo verificar el conflicto.');
          }
        } else {
          result.failed++;
          outcome = 'failed';
          if (error instanceof GoogleCalendarError && RETRYABLE_CODES.has(error.code)) {
            result.retryableError = { code: error.code, retryAfterMs: Math.max(result.retryableError?.retryAfterMs ?? 0, error.retryAfterMs ?? 0) };
          }
          result.errors.push(error instanceof Error ? error.message : 'No se pudo crear el evento.');
        }
      }
      if (isNext) result.nextClass = outcome;
      result.syncedAt = new Date().toISOString();
      account = { ...account, lastResult: { ...result, errors: [...result.errors] } };
      await this.#storage.saveCalendarAccount(sub, account);
      if (result.retryableError) break;
    }
    await verifyDestination();
    if (result.failed === 0 && result.nextClass !== 'failed') {
      account = { ...account, lastSuccessfulResult: result };
      await this.#storage.saveCalendarAccount(sub, account);
    }
    progress?.(result.failed === 0 && result.nextClass !== 'failed' ? 'Sincronización completada.' : 'Sincronización con errores.');
    this.#pendingDestination = undefined;
    return { ok: true, result };
  }
}
