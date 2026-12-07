import './popup.css';
import {
  MESSAGE_CONNECT_GOOGLE,
  MESSAGE_DISCONNECT_GOOGLE,
  MESSAGE_GET_GOOGLE_AUTH_STATUS,
  isSmartStatusMessage,
  type SmartClassesResponse,
} from '../models/messages';
import { GOOGLE_AUTH_STORAGE_KEY, isGoogleAuthState, type GoogleAuthState } from '../models/google-auth.model';
import {
  STORAGE_KEY_CLASSES,
  STORAGE_KEY_FETCH_STATE,
  toSmartClass,
  type CachedSmartClassesResponse,
} from '../models/storage.model';
import {
  clearSmartData,
  requestCachedSmartClasses,
  requestGoogleAuth,
  requestSmartClasses,
  sendPing,
} from '../services/messaging';
import { SMART_PORTAL_URL } from '../services/smart-constants';
import { isSmartTabUrl } from '../services/smart-tabs.service';
import { selectUpcoming } from '../utils/class-utils';
import { formatDateTime } from '../utils/format';
import { renderClassList, renderMessage, renderNextClass } from './render';
import { describeCachedState, describeSmartStatus, type StatusState } from './status';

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
  refresh: byId<HTMLButtonElement>('refresh-button'),
  refreshLabel: byId('refresh-label'),
  googleStatus: byId('google-status'),
  googleStatusText: byId('google-status-text'),
  googleNotice: byId('google-notice'),
  connectGoogle: byId<HTMLButtonElement>('connect-google'),
  connectGoogleLabel: byId('connect-google-label'),
  disconnectGoogle: byId<HTMLButtonElement>('disconnect-google'),
};

/** Last read of the stored data; the popup keeps no classes of its own. */
let cache: CachedSmartClassesResponse | undefined;
/** Result of the last manual refresh when storage cannot explain it (e.g. content script missing). */
let manualFailure: SmartClassesResponse | undefined;
let loading = false;
let googleRevision = 0;
let googleStorageRevision = 0;

function renderGoogle(state: GoogleAuthState): void {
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
  ui.googleStatus.dataset.state = connecting ? 'loading' : connected ? 'ok' :
    state.status === 'DISCONNECTED' ? 'pending' : 'error';
  ui.googleStatusText.textContent = labels[state.status];
  ui.googleNotice.hidden = state.message === null;
  ui.googleNotice.textContent = state.message ?? '';
  ui.connectGoogle.hidden = connected;
  ui.connectGoogle.disabled = connecting;
  ui.connectGoogle.setAttribute('aria-busy', String(connecting));
  ui.connectGoogleLabel.textContent = connecting ? 'Conectando…' : 'Conectar con Google';
  ui.disconnectGoogle.hidden = !state.connectionRequested && state.status !== 'ERROR';
  ui.disconnectGoogle.disabled = false;
}

async function updateGoogle(
  type: typeof MESSAGE_CONNECT_GOOGLE | typeof MESSAGE_DISCONNECT_GOOGLE | typeof MESSAGE_GET_GOOGLE_AUTH_STATUS,
): Promise<void> {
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
    }
  } catch {
    if (revision === googleRevision) {
      renderGoogle({
        connectionRequested: false,
        status: 'ERROR',
        message: 'No fue posible comprobar la conexión con Google. Vuelve a intentarlo.',
      });
    }
  }
}

function setDiagnostic(state: DiagnosticState, text: string): void {
  const container = document.getElementById('diagnostic');
  const label = document.getElementById('diagnostic-text');
  if (!container || !label) return;
  container.dataset.state = state;
  label.textContent = text;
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
  if (loading || !cache) return;
  const now = new Date();
  const view = describeCachedState(cache, now.getTime());

  const override = manualFailure && !view.inProgress ? describeSmartStatus(manualFailure) : undefined;
  const status = override ?? view.status;
  setStatus(status.state, status.label);
  setNotice(status.notice, status.offerPortal);
  setRefreshEnabled(!view.inProgress);

  const { data } = cache;
  ui.lastUpdated.hidden = !data;
  ui.clearData.hidden = !data;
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

function setRefreshEnabled(enabled: boolean): void {
  ui.refresh.disabled = !enabled;
}

function setLoading(value: boolean): void {
  loading = value;
  ui.refresh.disabled = value;
  ui.refresh.setAttribute('aria-busy', String(value));
  ui.refreshLabel.textContent = value ? 'Consultando…' : 'Actualizar clases';
  if (value) {
    setStatus('loading', 'Consultando…');
    setNotice(null, false);
    if (!cache?.data) renderMessage(ui.nextClass, 'Consultando clases…');
  }
}

async function loadClasses(): Promise<void> {
  if (loading) return;
  manualFailure = undefined;
  setLoading(true);
  try {
    const response = await requestSmartClasses(chrome.runtime);
    if (!response.success) manualFailure = response;
  } catch {
    manualFailure = {
      success: false,
      errorCode: 'UNKNOWN',
      errorMessage: 'No fue posible comunicarse con la extensión. Vuelve a intentarlo.',
      fetchedAt: new Date().toISOString(),
    };
  } finally {
    setLoading(false);
  }
  await refreshCache();
}

// Progress reported by the SchoolPack content script while a query is running.
chrome.runtime.onMessage.addListener((message: unknown, sender) => {
  if (sender.id !== chrome.runtime.id || !isSmartStatusMessage(message)) return;
  if (!loading || !isSmartTabUrl(sender.tab?.url)) return;

  if (message.status === 'INITIALIZING_SCHEDULE') {
    setStatus('loading', 'Inicializando…');
    setNotice('Inicializando calendario de SMART...', false);
  } else {
    setStatus('loading', 'Consultando…');
    setNotice(null, false);
  }
});

ui.refresh.addEventListener('click', () => void loadClasses());
ui.connectGoogle.addEventListener('click', () => void updateGoogle(MESSAGE_CONNECT_GOOGLE));
ui.disconnectGoogle.addEventListener('click', () => void updateGoogle(MESSAGE_DISCONNECT_GOOGLE));
ui.clearData.addEventListener('click', () => {
  void clearSmartData(chrome.runtime).then(refreshCache);
});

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
    // New stored classes mean a fetch succeeded, so an older manual failure no longer applies.
    if (!loading && STORAGE_KEY_CLASSES in changes) manualFailure = undefined;
    void refreshCache();
  }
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
