import './popup.css';
import {
  MESSAGE_CONNECT_GOOGLE,
  MESSAGE_DISCONNECT_GOOGLE,
  MESSAGE_GET_GOOGLE_AUTH_STATUS,
} from '../models/messages';
import { GOOGLE_AUTH_STORAGE_KEY, isGoogleAuthState, type GoogleAuthState } from '../models/google-auth.model';
import {
  STORAGE_KEY_CLASSES,
  STORAGE_KEY_FETCH_STATE,
  STORAGE_KEY_SYNC_QUEUE,
  toSmartClass,
  type CachedSmartClassesResponse,
} from '../models/storage.model';
import {
  clearSmartData,
  requestCachedSmartClasses,
  requestGoogleAuth,
  requestCalendarStatus,
  requestCalendarSync,
  requestQueueDiagnostics,
  type QueueDiagnostics,
  sendPing,
  unlinkAccounts,
} from '../services/messaging';
import { SMART_PORTAL_URL } from '../services/smart-constants';
import { selectUpcoming } from '../utils/class-utils';
import { formatDateTime } from '../utils/format';
import { renderClassList, renderMessage, renderNextClass } from './render';
import { describeCachedState, type StatusState } from './status';
import type { CalendarStatus } from '../models/google-calendar.model';
import { describeSynchronization } from './presentation';

type DiagnosticState = 'checking' | 'ok' | 'error';

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as T;
}

const ui = {
  smartStatus: byId('smart-status'),
  smartStatusText: byId('smart-status-text'),
  notice: byId('smart-notice'),
  openPortal: byId<HTMLButtonElement>('open-schoolpack'),
  nextClass: byId('next-class'),
  upcoming: byId<HTMLDetailsElement>('upcoming'),
  upcomingSummary: byId('upcoming-summary'),
  upcomingList: byId('upcoming-list'),
  lastUpdated: byId('last-updated'),
  clearData: byId<HTMLButtonElement>('clear-data'),
  googleStatus: byId('google-status'),
  googleStatusText: byId('google-status-text'),
  googleNotice: byId('google-notice'),
  connectGoogle: byId<HTMLButtonElement>('connect-google'),
  connectGoogleLabel: byId('connect-google-label'),
  disconnectGoogle: byId<HTMLButtonElement>('disconnect-google'),
  calendarControls: byId('calendar-controls'),
  calendarName: byId('calendar-name'),
  calendarSyncStatus: byId('calendar-sync-status'),
  lastSync: byId('last-sync'),
  syncCalendar: byId<HTMLButtonElement>('sync-calendar'),
  openCalendar: byId<HTMLButtonElement>('open-calendar'),
  unlinkAccounts: byId<HTMLButtonElement>('unlink-accounts'),
  confirmation: byId('sync-confirmation'),
  confirmationText: byId('sync-confirmation-text'),
  confirmSync: byId<HTMLButtonElement>('confirm-sync'),
  cancelSync: byId<HTMLButtonElement>('cancel-sync'),
  autoSyncIndicator: byId('auto-sync-indicator'),
};

/** Last read of the stored data; the popup keeps no classes of its own. */
let cache: CachedSmartClassesResponse | undefined;
let googleRevision = 0;
let googleStorageRevision = 0;
let calendarLoading = false;
let googleLoading = false;
let clearing = false;
let confirmation: 'destination' | 'creation' | 'legacy' | null = null;
let googleConnected = false;
let authState: GoogleAuthState | undefined;
let calendarState: CalendarStatus | undefined;
let queueState: QueueDiagnostics | undefined;
let queueRevision = 0;
let workerState = 'Comprobando';

function diagnosticRows(): [string, string][] {
  const date = (value: string | number | null | undefined): string =>
    value != null && Number.isFinite(new Date(value).getTime()) ? formatDateTime(new Date(value).toISOString()) : 'No disponible';
  const count = (value: number | undefined): string => value === undefined ? 'No disponible' : String(value);
  return [
    ['Background Service Worker', workerState],
    ['Persistencia', cache ? 'Lectura disponible' : 'No disponible'],
    ['Autorización OAuth', authState?.status ?? 'No disponible'],
    ['Vinculación', calendarState ? (calendarState.linked ? 'Vinculado' : 'No vinculado') : 'No disponible'],
    ['Chrome Alarms (recuperación)', queueState?.alarms == null ? 'No disponible' : queueState.alarms ? 'Activa' : 'No activa'],
    ['Trabajos pendientes', count(queueState?.counts.pending)],
    ['Trabajos en procesamiento', count(queueState?.counts.processing)],
    ['Trabajos esperando reintento', count(queueState?.counts.retry)],
    ['Trabajos bloqueados', count(queueState?.counts.blocked)],
    ['Trabajos fallidos', count(queueState?.counts.failed)],
    ['Trabajos fallidos del destino actual', count(queueState?.current.counts.failed)],
    ['Trabajos completados', 'No disponible'],
    ['Última recuperación de SchoolPack', date(cache?.data?.lastSuccessfulFetch)],
    ['Último intento de sincronización', 'No disponible'],
    ['Última sincronización exitosa', date(calendarState?.lastSuccessfulResult?.syncedAt)],
    ['Próximo reintento', date(queueState?.nextRetry)],
    ['Código del último error', queueState?.errorCode ?? 'No disponible'],
    ['Código del último error del destino actual', queueState?.current.errorCode ?? 'No disponible'],
  ];
}

function renderDiagnostics(): void {
  const list = byId('diagnostic-details');
  list.replaceChildren(...diagnosticRows().flatMap(([label, value]) => {
    const term = document.createElement('dt');
    const detail = document.createElement('dd');
    term.textContent = label;
    detail.textContent = value;
    return [term, detail];
  }));
}

function showView(view: 'home' | 'settings' | 'diagnostics'): void {
  byId('home-view').hidden = view !== 'home';
  byId('settings-view').hidden = view !== 'settings';
  byId('diagnostics-view').hidden = view !== 'diagnostics';
  if (view === 'home') byId<HTMLButtonElement>('open-settings').focus();
  else byId(view === 'settings' ? 'settings-title' : 'diagnostics-title').focus();
}

byId('open-settings').addEventListener('click', () => showView('settings'));
byId('settings-back').addEventListener('click', () => showView('home'));
byId('open-diagnostics').addEventListener('click', () => { showView('diagnostics'); void runDiagnostic(); void refreshQueue(); });
byId('diagnostics-back').addEventListener('click', () => showView('settings'));
byId('copy-diagnostics').addEventListener('click', () => {
  const text = diagnosticRows().map(([label, value]) => `${label}: ${value}`).join('\n');
  void navigator.clipboard.writeText(text).then(() => {
    byId('copy-feedback').textContent = 'Diagnóstico copiado.';
  }).catch(() => { byId('copy-feedback').textContent = 'No se pudo copiar el diagnóstico.'; });
});

function renderPresentation(): void {
  const view = calendarLoading ? { title: 'Sincronizando', state: 'loading' } :
    describeSynchronization(authState, calendarState, queueState, cache);
  const title = byId('sync-title');
  title.textContent = view.title;
  title.dataset.state = view.state;
  const button = ui.syncCalendar;
  button.textContent = view.state === 'loading' && (calendarState?.syncing || queueState?.counts.processing || calendarLoading)
    ? 'Sincronizando…' : calendarState && !calendarState.linked ? 'Confirmar destino' : 'Sincronizar ahora';
  const synced = byId('next-class-sync');
  const result = calendarState?.lastResult;
  const classes = cache?.data?.classes.map(toSmartClass) ?? [];
  const currentNext = selectUpcoming(classes, new Date())[0];
  const fetchedNext = cache?.data ? selectUpcoming(classes, new Date(cache.data.fetchedAt))[0] : undefined;
  const proven = view.state === 'ok' && result && cache?.data &&
    Date.parse(result.syncedAt) >= Date.parse(cache.data.fetchedAt) &&
    currentNext && fetchedNext && currentNext.id === fetchedNext.id &&
    result.nextClass !== null && result.nextClass !== 'failed' &&
    Date.parse(result.syncedAt) < Date.parse(currentNext.startTime);
  synced.hidden = !proven;
  synced.textContent = proven ? '✓ Sincronizada con Google Calendar' : '';
  renderDiagnostics();
}

async function refreshQueue(processingWasActive = false): Promise<void> {
  const revision = ++queueRevision;
  try {
    const result = await requestQueueDiagnostics(chrome.runtime);
    if (revision === queueRevision) {
      const processingEnded = (processingWasActive || !!queueState?.counts.processing) && !result.counts.processing;
      queueState = result;
      if (processingEnded) void refreshCalendarStatus();
      else if (calendarState && !calendarLoading) renderCalendar(calendarState);
    }
  } catch {
    if (revision === queueRevision) queueState = undefined;
  }
  renderPresentation();
  updateButtons();
}
function updateButtons(): void {
  const busy = calendarLoading || googleLoading || clearing || !!calendarState?.syncing ||
    !!queueState?.counts.processing || (cache ? describeCachedState(cache, Date.now()).inProgress : false);
  ui.syncCalendar.disabled = busy;
  ui.connectGoogle.disabled = busy;
  ui.disconnectGoogle.disabled = busy;
  ui.clearData.disabled = busy;
  ui.openCalendar.disabled = busy;
  ui.openPortal.disabled = busy;
  ui.unlinkAccounts.disabled = busy;
  ui.confirmSync.disabled = busy;
  ui.cancelSync.disabled = busy;
}

function clearPreviousErrors(): void {
  setNotice(null, false);
  ui.googleNotice.hidden = true;
  ui.googleNotice.textContent = '';
  ui.calendarSyncStatus.textContent = '';
}

function renderGoogle(state: GoogleAuthState): void {
  authState = state;
  const labels: Record<GoogleAuthState['status'], string> = {
    DISCONNECTED: 'Desconectado',
    CONNECTING: 'Conectando…',
    CONNECTED: 'Conectado',
    AUTHORIZATION_REQUIRED: 'Autorización requerida',
    AUTHORIZATION_DENIED: 'Autorización denegada',
    INSUFFICIENT_SCOPES: 'Permiso insuficiente',
    ERROR: 'Error de conexión',
  };
  const connecting = state.status === 'CONNECTING';
  const connected = state.status === 'CONNECTED';
  googleConnected = connected;
  if (!connected) calendarState = undefined;
  byId('settings-google').textContent = labels[state.status];
  ui.googleStatus.dataset.state = connecting ? 'loading' : connected ? 'ok' :
    state.status === 'DISCONNECTED' ? 'pending' : 'error';
  ui.googleStatusText.textContent = labels[state.status];
  ui.googleNotice.hidden = state.message === null;
  ui.googleNotice.textContent = state.message ?? '';
  ui.googleNotice.dataset.state = state.status === 'AUTHORIZATION_REQUIRED' || state.status === 'AUTHORIZATION_DENIED'
    ? 'warning' : 'error';
  ui.connectGoogle.hidden = connected;
  ui.connectGoogle.setAttribute('aria-busy', String(connecting));
  ui.connectGoogleLabel.textContent = connecting ? 'Conectando…' : state.connectionRequested ? 'Reconectar Google' : 'Conectar con Google';
  ui.disconnectGoogle.hidden = !state.connectionRequested && state.status !== 'ERROR';
  ui.unlinkAccounts.hidden = false;
  ui.calendarControls.hidden = !connected;
  if (!connected) {
    ui.calendarName.hidden = false;
    ui.calendarName.textContent = 'No disponible';
    ui.calendarSyncStatus.textContent = '';
    ui.autoSyncIndicator.hidden = true;
    ui.lastSync.textContent = 'Última sincronización exitosa: No disponible';
  }
  renderPresentation();
  updateButtons();
}

function renderCalendar(status: CalendarStatus): void {
  calendarState = status;
  ui.autoSyncIndicator.hidden = !status.linked || status.calendar === null;
  ui.calendarName.hidden = false;
  ui.calendarName.textContent = status.calendar?.summary ?? 'No disponible';
  updateButtons();
  ui.syncCalendar.setAttribute('aria-busy', String(status.syncing || calendarLoading));
  const last = status.lastSuccessfulResult;
  const recent = status.lastResult;
  ui.lastSync.textContent = last ? `Última sincronización exitosa: ${formatDateTime(last.syncedAt)}.` :
    'Aún no hay una sincronización exitosa.';
  renderPresentation();
  if (calendarLoading) return;
  const queueBusy = queueState && (queueState.current.counts.pending || queueState.counts.processing ||
    queueState.current.counts.retry || queueState.current.counts.blocked || queueState.current.counts.failed);
  const presentation = describeSynchronization(authState, status, queueState, cache);
  ui.calendarSyncStatus.textContent = queueBusy ? presentation.title + '.' :
    status.error ?? (status.syncing
    ? 'Sincronizando…'
    : last && presentation.title === 'Cancelaciones no verificadas'
      ? 'Las clases canceladas no se eliminan automáticamente de Google Calendar.'
    : last && presentation.state === 'ok'
      ? last.noFutureClasses ? 'No hay clases futuras para sincronizar.' :
        `Calendario actualizado. Clases sincronizadas: ${last.created + last.alreadyExists + last.restored}.`
      : last ? 'Estado pendiente de verificación.' : 'Todavía no se ha sincronizado el calendario.');
  ui.calendarSyncStatus.dataset.state = status.error ? 'error' : status.syncing ? 'warning' :
    recent && recent.failed > 0 ? 'warning' : presentation.state === 'ok' ? 'ok' : 'warning';
  if (!status.error && !status.syncing && !queueBusy) {
    const recentError = recent?.errors.find((error) => !/autorización de Google expiró/i.test(error));
    if (recent && recent.failed > 0) ui.calendarSyncStatus.textContent += ` ${recent.failed} clases fallaron. ${recentError ?? ''}`;
    if (recent?.nextClass === 'created') ui.calendarSyncStatus.textContent += ' La próxima clase fue creada.';
    if (recent?.nextClass === 'alreadyExists') ui.calendarSyncStatus.textContent += ' La próxima clase ya existía.';
    if (recent?.nextClass === 'restored') ui.calendarSyncStatus.textContent += ' La próxima clase fue restaurada.';
    else if (recent && recent.restored > 0) ui.calendarSyncStatus.textContent += ` ${recent.restored} clases restauradas.`;
  }
}

async function refreshCalendarStatus(): Promise<void> {
  const revision = googleRevision;
  try {
    const status = await requestCalendarStatus(chrome.runtime);
    if (revision === googleRevision && googleConnected) renderCalendar(status);
  } catch {
    if (revision === googleRevision && !calendarLoading) {
      calendarState = undefined;
      renderPresentation();
      ui.autoSyncIndicator.hidden = true;
      ui.calendarSyncStatus.dataset.state = 'error';
      ui.calendarSyncStatus.textContent = 'No se pudo consultar el estado de sincronización.';
    }
  }
}

async function syncCalendar(confirmCreation = false, confirmDestination = false, confirmLegacy = false): Promise<void> {
  if (calendarLoading || googleLoading || clearing) return;
  const revision = googleRevision;
  calendarLoading = true;
  queueState = undefined;
  confirmation = null;
  ui.confirmation.hidden = true;
  clearPreviousErrors();
  updateButtons();
  ui.syncCalendar.setAttribute('aria-busy', 'true');
  renderPresentation();
  ui.calendarSyncStatus.textContent = 'Verificando cuenta de Google...';
  try {
    const response = await requestCalendarSync(chrome.runtime, confirmCreation, confirmDestination, confirmLegacy);
    if (revision !== googleRevision) return;
    if (!response.ok) {
      ui.calendarSyncStatus.textContent = response.message;
      ui.calendarSyncStatus.dataset.state = response.code.startsWith('CONFIRM_') ? 'warning' : 'error';
      if (response.code === 'CONFIRM_DESTINATION' || response.code === 'CONFIRM_CREATION' || response.code === 'CONFIRM_LEGACY') {
        confirmation = response.code === 'CONFIRM_DESTINATION' ? 'destination' : response.code === 'CONFIRM_LEGACY' ? 'legacy' : 'creation';
        ui.confirmationText.textContent = confirmation === 'destination'
          ? 'Autoriza enviar las clases de la sesión actual de SchoolPack a la cuenta de Google conectada. Una vez vinculadas, tus clases se sincronizarán automáticamente. Puedes elegir cualquier cuenta de destino.'
          : confirmation === 'legacy' ? response.message : 'Se creará un calendario secundario. Si ya existía uno cuyo identificador se perdió, podría duplicarse.';
        ui.confirmation.hidden = false;
      }
    } else {
      const { result } = response;
      const succeeded = result.created + result.alreadyExists + result.restored;
      const hasErrors = result.failed > 0 || result.nextClass === 'failed';
      ui.calendarSyncStatus.dataset.state = hasErrors ? (succeeded ? 'warning' : 'error') :
        result.calendarId ? 'warning' : 'ok';
      const next = result.nextClass === 'created' ? 'La próxima clase fue creada.' :
        result.nextClass === 'alreadyExists' ? 'La próxima clase ya existía.' :
          result.nextClass === 'restored' ? 'La próxima clase fue restaurada.' :
            result.nextClass === 'failed' ? 'No se pudo sincronizar la próxima clase.' : '';
      const summary = hasErrors ? (succeeded ? 'Sincronización parcial.' : 'No se pudo sincronizar ninguna clase.') :
        result.retryableError ? 'Sincronización pendiente de reintento.' :
          result.noFutureClasses ? 'No hay clases futuras para sincronizar.' : 'Resultado de sincronización recibido.';
      ui.calendarSyncStatus.textContent = `${summary} ${result.created} creadas, ${result.alreadyExists} existentes, ${result.restored} restauradas, ${result.failed} fallidas, ${result.skipped} omitidas. ${next} ${result.errors[0] ?? ''}${result.calendarId ? ' Las clases canceladas no se eliminan automáticamente de Google Calendar.' : ''}`;
      const status = await requestCalendarStatus(chrome.runtime);
      calendarState = status;
      ui.calendarName.hidden = status.calendar === null;
      ui.calendarName.textContent = status.calendar?.summary ?? '';
      if (status.lastSuccessfulResult) {
        ui.lastSync.textContent = `Última sincronización exitosa: ${formatDateTime(status.lastSuccessfulResult.syncedAt)}.`;
      }
      ui.autoSyncIndicator.hidden = !status.linked || status.calendar === null;
    }
  } catch {
    ui.calendarSyncStatus.dataset.state = 'error';
    ui.calendarSyncStatus.textContent = 'No fue posible comunicarse con el servicio de sincronización.';
  } finally {
    calendarLoading = false;
    updateButtons();
    ui.syncCalendar.setAttribute('aria-busy', 'false');
    void refreshCache();
    void refreshQueue();
  }
}

async function updateGoogle(
  type: typeof MESSAGE_CONNECT_GOOGLE | typeof MESSAGE_DISCONNECT_GOOGLE | typeof MESSAGE_GET_GOOGLE_AUTH_STATUS,
): Promise<void> {
  if (type !== MESSAGE_GET_GOOGLE_AUTH_STATUS) {
    if (calendarLoading || googleLoading || clearing) return;
    clearPreviousErrors();
    googleLoading = true;
    updateButtons();
  }
  const revision = ++googleRevision;
  const storageRevision = googleStorageRevision;
  if (type === MESSAGE_CONNECT_GOOGLE) {
    renderGoogle({ connectionRequested: true, status: 'CONNECTING', message: null });
  } else if (type === MESSAGE_DISCONNECT_GOOGLE) {
    ui.disconnectGoogle.disabled = true;
  }
  try {
    const state = await requestGoogleAuth(chrome.runtime, type);
    if (revision === googleRevision &&
        (type !== MESSAGE_GET_GOOGLE_AUTH_STATUS || storageRevision === googleStorageRevision)) {
      renderGoogle(state);
      if (state.status === 'CONNECTED') void refreshCalendarStatus();
    }
  } catch {
    if (revision === googleRevision) {
      renderGoogle({
        connectionRequested: false,
        status: 'ERROR',
        message: 'No fue posible comprobar la conexión con Google. Vuelve a intentarlo.',
      });
    }
  } finally {
    if (type !== MESSAGE_GET_GOOGLE_AUTH_STATUS) {
      googleLoading = false;
      updateButtons();
    }
  }
}

function setDiagnostic(state: DiagnosticState, text: string): void {
  const container = document.getElementById('diagnostic');
  const label = document.getElementById('diagnostic-text');
  if (!container || !label) return;
  container.dataset.state = state;
  label.textContent = text;
  workerState = state === 'ok' ? 'Activo' : state === 'error' ? 'Sin respuesta' : 'Comprobando';
  renderDiagnostics();
}

function renderVersion(): void {
  const element = document.getElementById('version');
  if (element) element.textContent = `v${chrome.runtime.getManifest().version}`;
}

async function runDiagnostic(): Promise<void> {
  try {
    await sendPing(chrome.runtime);
    setDiagnostic('ok', 'Diagnóstico: comunicación con el background activa (PING/PONG)');
  } catch {
    setDiagnostic('error', 'Diagnóstico: sin respuesta del background');
  }
}

function setStatus(state: StatusState, label: string): void {
  ui.smartStatus.dataset.state = state;
  ui.smartStatusText.textContent = label;
}

function setNotice(text: string | null, offerPortal: boolean): void {
  ui.notice.hidden = text === null;
  ui.notice.textContent = text ?? '';
  ui.openPortal.hidden = !offerPortal;
}

/** Everything shown is derived from the stored cache, re-evaluated against the current time. */
function render(): void {
  if (!cache) return;
  const now = new Date();
  const view = describeCachedState(cache, now.getTime());

  const status = view.status;
  setStatus(status.state, status.label);
  setNotice(status.notice, status.offerPortal);
  updateButtons();

  const { data } = cache;
  ui.lastUpdated.hidden = !data;
  renderPresentation();
  if (!data) {
    ui.upcoming.hidden = true;
    renderMessage(ui.nextClass, 'Aún no hay información de clases.');
    return;
  }

  ui.lastUpdated.textContent = `Última consulta exitosa: ${formatDateTime(data.lastSuccessfulFetch)}`;
  const [next, ...others] = selectUpcoming(data.classes.map(toSmartClass), now);
  if (!next) {
    renderMessage(
      ui.nextClass,
      view.stale
        ? 'No hay clases próximas en los datos almacenados.'
        : 'No hay clases próximas disponibles este mes.',
    );
    ui.upcoming.hidden = true;
    return;
  }

  renderNextClass(ui.nextClass, next);
  ui.upcoming.hidden = others.length === 0;
  ui.upcomingSummary.textContent = `Más clases (${others.length})`;
  renderClassList(ui.upcomingList, others);
}

async function refreshCache(): Promise<void> {
  try {
    cache = await requestCachedSmartClasses(chrome.runtime);
  } catch {
    setStatus('error', 'Error de lectura');
    setNotice('No fue posible leer los datos de la extensión.', false);
    return;
  }
  render();
}

chrome.runtime.onMessage.addListener((message: unknown, sender) => {
  if (sender.id !== chrome.runtime.id) return;
  if (calendarLoading && sender.tab === undefined && typeof message === 'object' && message !== null &&
      'type' in message && message.type === 'CALENDAR_SYNC_PROGRESS' && 'phase' in message &&
      typeof message.phase === 'string' && [
        'Verificando cuenta de Google...', 'Actualizando clases de SchoolPack...', 'Validando clases...',
        'Preparando calendario...', 'Sincronizando eventos...', 'Sincronización completada.', 'Sincronización con errores.',
      ].includes(message.phase)) {
    ui.calendarSyncStatus.textContent = message.phase;
    return;
  }
});

ui.connectGoogle.addEventListener('click', () => void updateGoogle(MESSAGE_CONNECT_GOOGLE));
let sensitiveAction: 'disconnect' | 'unlink' | 'clear' | null = null;
function confirmSensitive(action: 'disconnect' | 'unlink' | 'clear'): void {
  sensitiveAction = action;
  const labels = { disconnect: 'desconectar Google', unlink: 'desvincular el destino', clear: 'borrar los datos locales' };
  byId('sensitive-text').textContent = `¿Deseas ${labels[action]}? Los eventos existentes de Google Calendar no se eliminan automáticamente.`;
  byId('sensitive-confirmation').hidden = false;
  byId<HTMLButtonElement>('confirm-sensitive').focus();
}
ui.disconnectGoogle.addEventListener('click', () => confirmSensitive('disconnect'));
byId('cancel-sensitive').addEventListener('click', () => {
  sensitiveAction = null;
  byId('sensitive-confirmation').hidden = true;
});
byId('confirm-sensitive').addEventListener('click', () => {
  const action = sensitiveAction;
  sensitiveAction = null;
  byId('sensitive-confirmation').hidden = true;
  if (action === 'disconnect') void updateGoogle(MESSAGE_DISCONNECT_GOOGLE);
  else if (action === 'unlink') void performUnlink();
  else if (action === 'clear') void performClear();
});
ui.syncCalendar.addEventListener('click', () => void syncCalendar());
ui.confirmSync.addEventListener('click', () => {
  if (confirmation) void syncCalendar(confirmation === 'creation', confirmation === 'destination', confirmation === 'legacy');
});
ui.cancelSync.addEventListener('click', () => {
  confirmation = null;
  ui.confirmation.hidden = true;
  ui.calendarSyncStatus.textContent = 'Confirmación pendiente. No se inició una nueva sincronización.';
});
ui.unlinkAccounts.addEventListener('click', () => confirmSensitive('unlink'));
async function performUnlink(): Promise<void> {
  if (calendarLoading || googleLoading || clearing) return;
  clearing = true;
  confirmation = null;
  ui.confirmation.hidden = true;
  clearPreviousErrors();
  updateButtons();
    try {
      await unlinkAccounts(chrome.runtime);
      ui.calendarSyncStatus.textContent = 'Destino desvinculado. Los eventos existentes no se eliminan.';
      byId('settings-feedback').textContent = 'Destino desvinculado. Los eventos existentes no se eliminan.';
      ui.calendarSyncStatus.dataset.state = 'warning';
      ui.autoSyncIndicator.hidden = true;
    } catch {
      ui.calendarSyncStatus.dataset.state = 'error';
      ui.calendarSyncStatus.textContent = 'No se pudo desvincular el destino.';
      byId('settings-feedback').textContent = 'No se pudo desvincular el destino.';
    } finally {
      clearing = false;
      updateButtons();
      void refreshCalendarStatus();
      void refreshQueue();
    }
}
ui.openCalendar.addEventListener('click', () => { void chrome.tabs.create({ url: 'https://calendar.google.com/calendar/' }); });
ui.clearData.addEventListener('click', () => confirmSensitive('clear'));
async function performClear(): Promise<void> {
  if (calendarLoading || googleLoading || clearing) return;
  clearing = true;
  clearPreviousErrors();
  updateButtons();
    try {
      await clearSmartData(chrome.runtime);
      await refreshCache();
      byId('settings-feedback').textContent = 'Datos locales borrados. Los eventos existentes no se eliminan.';
    } catch {
      setNotice('No fue posible borrar los datos locales.', false);
      byId('settings-feedback').textContent = 'No fue posible borrar los datos locales.';
    } finally {
      clearing = false;
      updateButtons();
    }
}

// Automatic fetches finish while the popup is open: follow the stored data.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (GOOGLE_AUTH_STORAGE_KEY in changes) {
    const state = changes[GOOGLE_AUTH_STORAGE_KEY]?.newValue;
    if (isGoogleAuthState(state)) {
      googleStorageRevision += 1;
      renderGoogle(state);
    }
  }
  if (STORAGE_KEY_CLASSES in changes || STORAGE_KEY_FETCH_STATE in changes) {
    void refreshCache();
  }
  if (Object.keys(changes).some((key) => key === 'authorizedSyncDestination' ||
      key.startsWith('googleCalendarAccount:') || key.startsWith('autoSyncResult:'))) {
    void refreshCalendarStatus();
  }
  if (STORAGE_KEY_SYNC_QUEUE in changes) {
    const processingWasActive = !!queueState?.counts.processing;
    queueState = undefined;
    if (!calendarLoading) ui.calendarSyncStatus.textContent = 'Actualizando estado de la cola…';
    renderPresentation();
    void refreshQueue(processingWasActive);
  }
});

chrome.identity?.onSignInChanged?.addListener(() => {
  ui.calendarName.hidden = true;
  ui.calendarName.textContent = '';
  ui.calendarSyncStatus.textContent = 'Comprobando la cuenta de Google…';
  void updateGoogle(MESSAGE_GET_GOOGLE_AUTH_STATUS);
});

// "Upcoming" depends on the current time, so keep it fresh while the popup stays open.
setInterval(render, 60_000);
ui.openPortal.addEventListener('click', () => {
  void chrome.tabs.create({ url: SMART_PORTAL_URL });
});

renderVersion();
void runDiagnostic();
void refreshCache();
void updateGoogle(MESSAGE_GET_GOOGLE_AUTH_STATUS);
void refreshQueue();
