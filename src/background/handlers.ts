import {
  MESSAGE_GET_QUEUE_DIAGNOSTICS,
  isDiagnosticErrorCode,
  isClearSmartDataMessage,
  isConnectGoogleMessage,
  isDisconnectGoogleMessage,
  isGetGoogleAuthStatusMessage,
  isSyncGoogleCalendarMessage,
  isUnlinkAccountsMessage,
  isGetGoogleCalendarStatusMessage,
  isGetLastSyncResultMessage,
  isGetCachedSmartClassesMessage,
  isGetSmartClassesMessage,
  isSmartFetchCompletedMessage,
  isSmartFetchFailedMessage,
  isSmartFetchStartedMessage,
  type SmartClassesResponse,
  type SmartFetchStartedResponse,
} from '../models/messages';
import type { CachedSmartClassesResponse } from '../models/storage.model';
import { SMART_ORIGIN } from '../services/smart-constants';
import { isSmartTabUrl, requestSmartClassesWithContext, requestStudentDocument, type TabsApi } from '../services/smart-tabs.service';
import { StoragePersistenceError, type StorageArea, type StorageService } from '../services/storage.service';
import { GoogleAuthError, type GoogleAuthService } from '../services/google-auth.service';
import type { GoogleCalendarSyncService, SyncFetchResult } from '../services/google-calendar-sync.service';
import type { AccountLinkingService } from '../services/account-linking.service';
import { GoogleCalendarError } from '../services/google-calendar.service';
import { rangeForCancellations, SyncQueueService, type CancellationJob, type QueueAlarm, type QueueOutcome, type SyncJob } from '../services/sync-queue.service';
import type { SyncResponse } from '../models/google-calendar.model';
import { logger } from '../utils/logger';

export interface BackgroundDeps {
  storage: StorageService;
  googleAuth: GoogleAuthService;
  calendarSync?: GoogleCalendarSyncService;
  linking?: AccountLinkingService;
  tabs: TabsApi;
  syncProgress?: (phase: string) => void;
  extensionId: string;
  /** `chrome.runtime.getURL('')`: prefix of every page of this extension. */
  extensionBaseUrl: string;
  alarms?: QueueAlarm;
  getQueueAlarms?: () => Promise<boolean>;
  queueStorage?: StorageArea;
  getStudentFingerprint?: (tabId: number) => Promise<string | null>;
  isActionRefreshBusy?: () => boolean;
  clearActionInvalidations?: () => Promise<void>;
  safeForDeletion?: (fingerprint: string, revision?: string) => Promise<boolean>;
}

export interface MessageSenderInfo {
  id?: string;
  url?: string;
  frameId?: number;
  tab?: { id?: number; url?: string };
}

/** Outcomes that say nothing about SMART itself and therefore are not stored as failures. */
const UNSTORED_FAILURES: ReadonlySet<string> = new Set(['NO_SMART_TAB', 'CONTENT_SCRIPT_UNAVAILABLE']);

/**
 * Message handling that depends on no module-level state: everything durable goes through
 * `StorageService`, so a restarted service worker loses nothing. Returns `undefined` for
 * messages it does not own, otherwise a promise with the response.
 */
export function createBackgroundHandler(deps: BackgroundDeps) {
  const { storage, tabs } = deps;
  /** Only to share one tab query between simultaneous popups; not a source of truth. */
  let manualFetch: Promise<SyncFetchResult> | undefined;

  const fromExtensionPage = (sender: MessageSenderInfo): boolean =>
    sender.id === deps.extensionId &&
    sender.tab === undefined &&
    (sender.url ?? '').startsWith(deps.extensionBaseUrl);

  const fromPopup = (sender: MessageSenderInfo): boolean =>
    sender.id === deps.extensionId &&
    sender.tab === undefined &&
    sender.url === `${deps.extensionBaseUrl}index.html`;

  /** The main frame of a SchoolPack tab of this extension; returns its tab id. */
  const smartTabId = (sender: MessageSenderInfo): number | null =>
    sender.id === deps.extensionId &&
    sender.frameId === 0 &&
    sender.tab?.id !== undefined &&
    isSmartTabUrl(sender.tab.url)
      ? sender.tab.id
      : null;

  async function persist(response: SmartClassesResponse, owner?: string): Promise<SmartClassesResponse> {
    try {
      if (response.success) await storage.saveSuccess(response, undefined, owner);
      else if (UNSTORED_FAILURES.has(response.errorCode)) await storage.endFetch();
      else await storage.saveFailure(response);
      logger.info(`persistencia=true clases=${response.success ? response.classes.length : 0}`);
      return response;
    } catch (error) {
      const stage = error instanceof StoragePersistenceError ? error.stage : 'UNEXPECTED';
      logger.error(`persistencia=false codigo=PERSISTENCE_ERROR causa=${stage}`);
      try { await storage.endFetch(); } catch { logger.error('codigo=FETCH_LEASE_RELEASE_FAILED'); }
      return { success: false, errorCode: 'PERSISTENCE_ERROR',
        errorMessage: 'No se pudieron guardar y verificar las clases. Vuelve a intentarlo.', fetchedAt: new Date().toISOString() };
    }
  }

  async function invalidateChangedDestination(fingerprint: string | null, sub: string | undefined): Promise<boolean> {
    if (!deps.linking) return false;
    const linked = await deps.linking.get();
    if (!linked || (linked.googleSub === sub && linked.studentFingerprint === fingerprint)) return false;
    await deps.linking.unlink();
    return true;
  }

  function runManualFetch(queryRange?: { from: string; to: string }): Promise<SyncFetchResult> {
    manualFetch ??= (async (): Promise<SyncFetchResult> => {
      const noContext = (response: SmartClassesResponse): SyncFetchResult =>
        ({ response, studentFingerprint: null, verifyStudent: async () => false });
      try {
        while (!await storage.beginFetch()) {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      } catch {
        logger.error('codigo=FETCH_LEASE_FAILED');
        return noContext({ success: false, errorCode: 'PERSISTENCE_ERROR',
          errorMessage: 'No se pudo iniciar la consulta de SchoolPack.', fetchedAt: new Date().toISOString() });
      }
      let owner: string | undefined;
      let identityError = false;
      try {
        const state = await deps.googleAuth.getConnectionStatus();
        if (state.status === 'CONNECTED') owner = (await deps.googleAuth.getIdentityContext()).sub;
        else if (state.connectionRequested) identityError = true;
      } catch {
        identityError = true;
        logger.warn('No se pudo asociar la consulta de SchoolPack con una cuenta de Google.');
      }
      const fetched = await requestSmartClassesWithContext(tabs, undefined, queryRange);
      const response = fetched.response;
      if (response.success && owner) {
        try {
          const current = await deps.googleAuth.getIdentityContext();
          if (current.sub !== owner) {
            owner = undefined;
            identityError = true;
          }
        } catch {
          owner = undefined;
          identityError = true;
          logger.warn('No se pudo verificar la cuenta de Google tras la consulta de SchoolPack.');
        }
      }
      const saved = await persist(response, owner);
      const linking = deps.linking;
      const fingerprint = saved.success && fetched.studentDocument && linking
        ? await linking.fingerprint(fetched.studentDocument) : null;
      if (saved.success && owner && await invalidateChangedDestination(fingerprint, owner) && !fingerprint) {
        await storage.clearClassOwner();
      }
      if (saved.success && identityError) {
        logger.error('codigo=GOOGLE_IDENTITY_UNAVAILABLE');
        return noContext({ success: false, errorCode: 'GOOGLE_IDENTITY_UNAVAILABLE',
          errorMessage: 'Las clases se guardaron, pero no se pudo verificar la cuenta de Google. Comprueba la conexión y vuelve a intentarlo.',
          fetchedAt: saved.fetchedAt });
      }
      if (!saved.success || !fingerprint || fetched.tabId === null || !linking) return noContext(saved);
      const tabId = fetched.tabId;
      return {
        response: saved, studentFingerprint: fingerprint,
        verifyStudent: async () => {
          try {
            const document = await requestStudentDocument(tabs, tabId);
            return document !== null && await linking.fingerprint(document) === fingerprint;
          } catch {
            logger.warn('codigo=STUDENT_IDENTITY_UNAVAILABLE');
            return false;
          }
        },
      };
    })().finally(() => {
      manualFetch = undefined;
    });
    return manualFetch;
  }

  type QueueAction =
    | { kind: 'manual'; confirmCreation: boolean; confirmDestination: boolean; confirmLegacy: boolean }
    | { kind: 'automatic'; fetched: SyncFetchResult };
  const retryable = new Set(['NETWORK', 'RATE_LIMIT', 'HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_504']);
  const blocked = new Set(['CONFIRM_DESTINATION', 'CONFIRM_CREATION', 'CONFIRM_LEGACY', 'LEGACY_CONFIRMATION_REQUIRED',
    'AUTHORIZATION_REQUIRED', 'AUTHORIZATION_DENIED', 'INSUFFICIENT_SCOPES', 'ACCOUNT_LINK_REQUIRED',
    'ACCOUNT_CHANGED', 'CONTEXT_CHANGED', 'NO_SMART_TAB', 'SESSION_EXPIRED', 'AUTHENTICATION_REQUIRED',
    'CONTENT_SCRIPT_UNAVAILABLE', 'SMART_PAGE_REQUIRED', 'STUDENT_IDENTITY_UNAVAILABLE', 'STALE_CLASSES', 'CANCELLATION_UNVERIFIED']);
  const queue = deps.alarms && deps.calendarSync && deps.linking
    ? new SyncQueueService<SyncResponse, QueueAction>(storageArea(), deps.alarms, executeJob)
    : undefined;

  function storageArea() {
    if (!deps.queueStorage) throw new Error('No se configuró el almacenamiento de la cola.');
    return deps.queueStorage;
  }

  async function currentContext(create = true): Promise<string | null> {
    const destination = await deps.linking?.get();
    return destination ? await deps.linking!.context(destination, create) : null;
  }

  async function executeJob(job: SyncJob, action: QueueAction | undefined): Promise<QueueOutcome<SyncResponse>> {
    const sync = deps.calendarSync!;
    const linking = deps.linking!;
    const fail = (code: string, message: string): QueueOutcome<SyncResponse> =>
      ({ value: { ok: false, code, message }, disposition: 'blocked', code });
    const destination = await linking.get();
    if (job.context === null && action?.kind !== 'manual') {
      return fail('ACCOUNT_LINK_REQUIRED', 'Confirma nuevamente el destino antes de sincronizar.');
    }
    if (job.context !== null) {
      if (!destination || await linking.context(destination, false) !== job.context) {
        return fail('CONTEXT_CHANGED', 'La vinculación cambió. Confirma el destino antes de sincronizar.');
      }
    }
    let latestFetch: SyncFetchResult | undefined;
    const protectSnapshot = (fetched: SyncFetchResult): SyncFetchResult => ({
      ...fetched,
      verifySnapshot: async () => !deps.safeForDeletion || !!fetched.studentFingerprint &&
        await deps.safeForDeletion(fetched.studentFingerprint, fetched.invalidationRevision),
    });
    const refresh = async (): Promise<SyncFetchResult> => {
      if (job.context !== null && await currentContext() !== job.context) {
        throw new GoogleCalendarError('CONTEXT_CHANGED', 'La vinculación cambió antes de consultar SchoolPack.');
      }
      if (action?.kind === 'automatic') {
        const destination = await linking.get();
        const fetched = action.fetched;
        if (!destination || destination.studentFingerprint !== fetched.studentFingerprint ||
            (await deps.googleAuth.getIdentityContext()).sub !== destination.googleSub || !await fetched.verifyStudent()) {
          throw new GoogleCalendarError('CONTEXT_CHANGED', 'La sesión de SchoolPack cambió o no está disponible.');
        }
        if (!fetched.response.success) throw new GoogleCalendarError('SYNC_ERROR', 'No hay clases válidas.');
        await storage.saveClassOwner(destination.googleSub, fetched.response.fetchedAt, fetched.response.classes);
        latestFetch = protectSnapshot(fetched);
        return latestFetch;
      }
      latestFetch = protectSnapshot(await runManualFetch(job.cancellations?.length ? rangeForCancellations(job.cancellations) : undefined));
      return latestFetch;
    };
    let response: SyncResponse = action?.kind === 'manual'
      ? await sync.sync(action.confirmCreation, action.confirmDestination, refresh, deps.syncProgress, action.confirmLegacy)
      : await sync.syncAutomatic(refresh);
    if (job.cancellations?.length && (!response.ok || response.result.failed !== 0 || response.result.nextClass === 'failed')) {
      const code = response.ok ? 'EVENT_SYNC_FAILED' : response.code;
      logger.warn(`CANCELLATION_BLOCKED codigo=${/^[A-Z0-9_]{1,80}$/.test(code) ? code : 'SYNC_ERROR'}`);
    }
    if (response.ok && response.result.failed === 0 && response.result.nextClass !== 'failed' && (job.cancellations?.length || latestFetch)) {
      try {
        if (!latestFetch) throw new GoogleCalendarError('INCOMPLETE_CLASSES', 'No se pudo verificar el horario.');
        let deleted = job.cancellations?.length ? await sync.deleteCancelled(latestFetch, job.cancellations) : 0;
        try { deleted += await sync.reconcileOrphans(latestFetch); }
        catch (error) {
          // Reconciliation is best effort: creations already succeeded and the next sync retries it.
          const code = error instanceof GoogleCalendarError ? error.code : error instanceof GoogleAuthError ? error.status : 'SYNC_ERROR';
          logger.warn(`RECONCILIATION_BLOCKED codigo=${/^[A-Za-z0-9_]{1,80}$/.test(String(code)) ? code : 'SYNC_ERROR'}`);
        }
        if (deleted > 0 || job.cancellations?.length) response.result.deleted = deleted;
        if (destination && (deleted > 0 || job.cancellations?.length)) {
          const account = await storage.getCalendarAccount(destination.googleSub);
          if (account) await storage.saveCalendarAccount(destination.googleSub,
            { ...account, lastResult: response.result, lastSuccessfulResult: response.result });
        }
      } catch (error) {
        const code = error instanceof GoogleCalendarError
          ? error.code === 'INCOMPLETE_CLASSES' ? 'CANCELLATION_UNVERIFIED' : error.code
          : error instanceof GoogleAuthError ? error.status : 'SYNC_ERROR';
        logger.warn(`CANCELLATION_BLOCKED codigo=${code}`);
        response = { ok: false, code, message: error instanceof Error ? error.message : 'No se pudo verificar la cancelación.',
          ...(error instanceof GoogleAuthError && ['NETWORK_ERROR', 'RATE_LIMIT'].includes(error.reason)
            ? { retryableCode: error.reason === 'NETWORK_ERROR' ? 'NETWORK' : 'RATE_LIMIT' } : {}),
          ...(error instanceof GoogleCalendarError && error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}) };
      }
    }
    if (action?.kind !== 'manual' && destination) {
      await storage.saveAutoSyncResult(destination.googleSub, response);
    }
    const context = job.context === null ? await currentContext() : null;
    const addedContext = context ? { context } : {};
    if (response.ok) {
      const failure = response.result.retryableError;
      if (failure) return { value: response, disposition: 'retry', code: failure.code,
        ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}), ...addedContext };
      return { value: response, disposition: response.result.failed || response.result.nextClass === 'failed' ? 'failed' : 'success',
        code: 'EVENT_SYNC_FAILED', ...addedContext };
    }
    const code = response.retryableCode ?? response.code;
    return { value: response, disposition: retryable.has(code) ? 'retry' : blocked.has(code) ? 'blocked' : 'failed',
      code: /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'SYNC_ERROR',
      ...(response.retryAfterMs !== undefined ? { retryAfterMs: response.retryAfterMs } : {}), ...addedContext };
  }

  async function readCache(): Promise<CachedSmartClassesResponse> {
    const [data, fetchState] = await Promise.all([storage.getData(), storage.getFetchState()]);
    let smartTabOpen = false;
    try {
      smartTabOpen = (await tabs.query({ url: [`${SMART_ORIGIN}/*`] })).length > 0;
    } catch {
      // Unknown: treated as "no tab".
    }
    return { data, fetchState, smartTabOpen };
  }

  async function triggerAutoSync(fetched: SyncFetchResult, cancellations: CancellationJob[] = []): Promise<'enqueued' | 'not_applicable' | 'failed'> {
    if (!deps.calendarSync || !deps.linking || !fetched.response.success || !fetched.studentFingerprint) return 'not_applicable';
    const linking = deps.linking;
    try {
      const destination = await linking.get();
      if (!destination) return 'not_applicable';
      if (destination.studentFingerprint !== fetched.studentFingerprint) return 'not_applicable';
      if (queue) {
        const context = await linking.context(destination, true);
        if (context) {
          if (cancellations.some((item) => item.context !== context)) throw new GoogleCalendarError('CONTEXT_CHANGED', 'La vinculación cambió.');
          await queue.enqueue(context, { kind: 'automatic', fetched }, 0, cancellations);
          logger.info('AUTO_SYNC_ENQUEUED');
          return 'enqueued';
        }
        return 'not_applicable';
      }
      if (cancellations.length) {
        throw new GoogleCalendarError('SYNC_ERROR', 'La cola de cancelaciones no está disponible.');
      }
      const result = await deps.calendarSync.syncAutomatic(async () => {
        if (!await linking.matches(destination)) {
          throw new GoogleCalendarError('ACCOUNT_LINK_REQUIRED', 'El destino ya no está autorizado.');
        }
        const { sub } = await deps.googleAuth.getIdentityContext();
        if (sub !== destination.googleSub) {
          throw new GoogleCalendarError('ACCOUNT_CHANGED', 'La cuenta de Google cambió.');
        }
        if (!await fetched.verifyStudent()) {
          throw new GoogleCalendarError('CONTEXT_CHANGED', 'La sesión de SchoolPack cambió o no está disponible.');
        }
        if (!fetched.response.success) throw new GoogleCalendarError('SYNC_ERROR', 'No hay clases válidas.');
        await storage.saveClassOwner(sub, fetched.response.fetchedAt, fetched.response.classes);
        return fetched;
      });
      await storage.saveAutoSyncResult(destination.googleSub, result);
      if (result.ok) logger.info(`auto_sync exito=${result.result.failed === 0 && result.result.nextClass !== 'failed'} creadas=${result.result.created} existentes=${result.result.alreadyExists} restauradas=${result.result.restored} fallidas=${result.result.failed}`);
      else logger.warn(`auto_sync exito=false codigo=${result.code}`);
      return 'enqueued';
    } catch (error) {
      logger.error(`auto_sync exito=false codigo=${error instanceof GoogleCalendarError ? error.code : 'AUTO_SYNC_FAILED'}`);
      return 'failed';
    }
  }

  async function startAutomatic(tabId: number): Promise<SmartFetchStartedResponse> {
    if (deps.calendarSync?.syncing) return { granted: false };
    return { granted: await storage.beginFetch({ tabId }) };
  }

  /** Results are accepted only from the tab that holds the fetch lease. */
  async function finishAutomatic(tabId: number, response: SmartClassesResponse, studentDocument: string | null,
    verifiedFingerprint?: string, verifyContext?: () => Promise<boolean>, cancellations?: CancellationJob[],
    invalidationRevision?: string): Promise<boolean> {
    logger.info(`auto_report etapa=recibido exito=${response.success} documento=${studentDocument !== null}`);
    const state = await storage.getFetchState();
    if (state.status !== 'in_progress' || state.tabId !== tabId) {
      logger.warn('auto_report etapa=lease codigo=FETCH_LEASE_MISMATCH');
      return false;
    }
    if (verifiedFingerprint && verifyContext && !await verifyContext()) {
      await storage.endFetch();
      logger.warn('auto_report etapa=identidad codigo=CONTEXT_CHANGED');
      return false;
    }
    logger.info('auto_report etapa=mensaje_valido');

    // Automatic results remain unbound until the authorized context is verified.
    let sub: string | undefined;
    let identityKnown = false;
    try {
      if ((await deps.googleAuth.getConnectionStatus()).status === 'CONNECTED') {
        sub = (await deps.googleAuth.getIdentityContext()).sub;
        identityKnown = true;
      }
    } catch {
      logger.warn('auto_report etapa=identidad_google codigo=GOOGLE_IDENTITY_UNAVAILABLE');
    }
    logger.info(`auto_report etapa=identidad_google disponible=${identityKnown}`);

    // Classes are saved before any linking check: a stale link must never discard a valid result.
    const saved = await persist(response);
    if (verifiedFingerprint && saved.success) logger.info('SCHEDULE_SNAPSHOT_PERSISTED');
    logger.info(`auto_report etapa=persistencia exito=${saved.success === response.success}`);

    if (saved.success && deps.linking) {
      try {
        const linked = await deps.linking.get();
        logger.info(`auto_report etapa=vinculacion existente=${linked !== null}`);
        if (linked && identityKnown) {
          let fingerprint: string | null = verifiedFingerprint ?? null;
          if (studentDocument) {
            try {
              fingerprint = await deps.linking.fingerprint(studentDocument);
              logger.info('auto_report etapa=fingerprint generado=true');
            } catch {
              logger.error('auto_report etapa=fingerprint codigo=FINGERPRINT_FAILED');
            }
          } else if (!fingerprint) {
            logger.warn('auto_report etapa=fingerprint codigo=STUDENT_IDENTIFIER_MISSING');
          }
          const changed = await invalidateChangedDestination(fingerprint, sub);
          logger.info(`auto_report etapa=contexto_vinculacion coincide=${!changed}`);
          if (changed) await storage.clearClassOwner();
        }
      } catch {
        logger.error('auto_report etapa=vinculacion codigo=LINK_DATA_UNREADABLE');
      }
    }

    let autoSyncFailed = Boolean(cancellations?.length);
    if (saved.success && (studentDocument || verifiedFingerprint) && deps.linking && deps.calendarSync) {
      try {
        const fingerprint = verifiedFingerprint ?? await deps.linking.fingerprint(studentDocument!);
        const linking = deps.linking;
        const syncStatus = await triggerAutoSync({
          response: saved, studentFingerprint: fingerprint,
          ...(invalidationRevision ? { invalidationRevision } : {}),
          verifyStudent: async () => {
            try {
              if (verifiedFingerprint) {
                if (verifyContext) return await verifyContext();
                return deps.getStudentFingerprint ? await deps.getStudentFingerprint(tabId) === fingerprint : false;
              }
              const document = await requestStudentDocument(tabs, tabId);
              return document !== null && await linking.fingerprint(document) === fingerprint;
            } catch {
              logger.warn('codigo=STUDENT_IDENTITY_UNAVAILABLE');
              return false;
            }
          },
        }, cancellations);
        autoSyncFailed = syncStatus === 'failed' || (Boolean(cancellations?.length) && syncStatus !== 'enqueued');
      } catch {
        logger.error('auto_sync exito=false codigo=FINGERPRINT_FAILED');
        autoSyncFailed = true;
      }
    }

    const ok = saved.success === response.success && (saved.success || saved.errorCode !== 'PERSISTENCE_ERROR') &&
      !(verifiedFingerprint && autoSyncFailed);
    logger.info(`auto_report etapa=respuesta ok=${ok}`);
    return ok;
  }

  const handle = (message: unknown, sender: MessageSenderInfo): Promise<unknown> | undefined => {
    if (sender.id !== deps.extensionId) return undefined;

    if (typeof message === 'object' && message !== null && 'type' in message &&
        message.type === MESSAGE_GET_QUEUE_DIAGNOSTICS) {
      return fromPopup(sender) && queue ? (async () => {
        const summary = await queue.summary();
        const current = await queue.summary(await currentContext(false));
        return { ...summary, errorCode: summary.errorCode && isDiagnosticErrorCode(summary.errorCode) ? summary.errorCode : null,
          current: { ...current, errorCode: current.errorCode && isDiagnosticErrorCode(current.errorCode) ? current.errorCode : null },
          alarms: deps.getQueueAlarms ? await deps.getQueueAlarms() : null };
      })() : undefined;
    }
    if (isConnectGoogleMessage(message)) {
      return fromPopup(sender) ? deps.googleAuth.connect() : undefined;
    }
    if (isDisconnectGoogleMessage(message)) {
      return fromPopup(sender) ? deps.googleAuth.disconnect().then(async (state) => {
        if (state.status === 'DISCONNECTED') await queue?.cancelWaiting();
        return state;
      }) : undefined;
    }
    if (isGetGoogleAuthStatusMessage(message)) {
      return fromPopup(sender) ? deps.googleAuth.getConnectionStatus() : undefined;
    }
    if (isSyncGoogleCalendarMessage(message)) {
      return fromPopup(sender) && deps.calendarSync
        ? queue ? (async () => {
          const context = await currentContext();
          const queued = await queue.enqueue(context, {
            kind: 'manual',
            confirmCreation: message.confirmCreation, confirmDestination: message.confirmDestination,
            confirmLegacy: message.confirmLegacy === true,
          }, 1);
          return queued.result ?? { ok: false, code: 'SYNC_PENDING', message: 'La sincronización quedó pendiente.' };
        })() : deps.calendarSync.sync(message.confirmCreation, message.confirmDestination, runManualFetch, deps.syncProgress, message.confirmLegacy === true)
        : undefined;
    }
    if (isUnlinkAccountsMessage(message)) {
      if (!fromPopup(sender) || !deps.linking) return undefined;
      if (deps.calendarSync?.syncing || manualFetch || queue?.busy) return Promise.resolve({ ok: false });
      deps.calendarSync?.clearPendingDestination();
      return (async () => {
        await queue?.cancelWaiting();
        await deps.linking!.unlink();
        await storage.clearClassOwner();
        return { ok: true };
      })();
    }
    if (isGetGoogleCalendarStatusMessage(message) || isGetLastSyncResultMessage(message)) {
      return fromPopup(sender) && deps.calendarSync
        ? (async () => {
          const status = await deps.calendarSync!.status();
          const queueState = await queue?.stateFor(await currentContext(false));
          const messages = {
            pending: 'Sincronización pendiente.',
            retry: 'Hay una sincronización pendiente de reintento.',
            blocked: 'La sincronización necesita tu atención.',
            failed: 'No se pudo completar la sincronización.',
          };
          if (queueState === 'processing') status.syncing = true;
          else if (queueState) status.error = messages[queueState];
          return isGetLastSyncResultMessage(message)
            ? { result: status.lastResult, error: status.error } : status;
        })()
        : undefined;
    }

    if (isGetSmartClassesMessage(message)) {
      if (!fromExtensionPage(sender)) return undefined;
      if (deps.calendarSync?.syncing) return Promise.resolve({
        success: false, errorCode: 'UNKNOWN', errorMessage: 'Espera a que termine la sincronización.', fetchedAt: new Date().toISOString(),
      });
      return runManualFetch().then(async (result) => {
        await triggerAutoSync(result);
        return result.response;
      });
    }
    if (isGetCachedSmartClassesMessage(message)) {
      return fromExtensionPage(sender) ? readCache() : undefined;
    }
    if (isClearSmartDataMessage(message)) {
      if (!fromExtensionPage(sender)) return undefined;
      if (deps.calendarSync?.syncing || manualFetch || queue?.busy || deps.isActionRefreshBusy?.()) return Promise.resolve({ ok: false });
      return (async () => {
        await queue?.cancelWaiting();
        await deps.clearActionInvalidations?.();
        await storage.clear();
        return { ok: true };
      })();
    }

    const tabId = smartTabId(sender);
    if (tabId === null) return undefined;
    if (isSmartFetchStartedMessage(message)) return startAutomatic(tabId);
    if (isSmartFetchCompletedMessage(message) || isSmartFetchFailedMessage(message)) {
      return finishAutomatic(tabId, message.result, message.studentDocument ?? null).then((ok) => ({ ok }));
    }
    return undefined;
  };
  return Object.assign(handle, { queue, startAutomatic, finishAutomatic });
}
