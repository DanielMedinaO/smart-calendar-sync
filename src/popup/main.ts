import './popup.css';
import { isSmartStatusMessage, type SmartClassesResponse } from '../models/messages';
import type { SmartClass } from '../models/smart-class.model';
import { requestSmartClasses, sendPing } from '../services/messaging';
import { SMART_PORTAL_URL } from '../services/smart-constants';
import { isSmartTabUrl } from '../services/smart-tabs.service';
import { selectUpcoming } from '../utils/class-utils';
import { formatDateTime } from '../utils/format';
import { renderClassList, renderMessage, renderNextClass } from './render';
import { describeSmartStatus, type StatusState } from './status';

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
  refresh: byId<HTMLButtonElement>('refresh-button'),
  refreshLabel: byId('refresh-label'),
};

/** Classes from the last successful query. Kept in memory only, never persisted. */
let lastSuccess: { classes: SmartClass[]; fetchedAt: string } | undefined;
let loading = false;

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

/** `fresh`: the latest query succeeded, so an empty upcoming list is a real result. */
function renderClasses(fresh: boolean): void {
  ui.lastUpdated.hidden = !lastSuccess;
  if (!lastSuccess) {
    ui.upcoming.hidden = true;
    return;
  }

  ui.lastUpdated.textContent = `Última consulta exitosa: ${formatDateTime(lastSuccess.fetchedAt)}`;

  // Re-evaluated on every render so "upcoming" reflects the current instant.
  const [next, ...others] = selectUpcoming(lastSuccess.classes, new Date());
  if (!next) {
    renderMessage(
      ui.nextClass,
      fresh ? 'No hay clases próximas disponibles este mes.' : 'Aún no hay información de clases.',
    );
    ui.upcoming.hidden = true;
    return;
  }

  renderNextClass(ui.nextClass, next);
  ui.upcoming.hidden = others.length === 0;
  ui.upcomingSummary.textContent = `Más clases (${others.length})`;
  renderClassList(ui.upcomingList, others);
}

function applyResponse(response: SmartClassesResponse): void {
  const view = describeSmartStatus(response);
  setStatus(view.state, view.label);
  setNotice(view.notice, view.offerPortal);

  if (response.success) {
    lastSuccess = { classes: response.classes, fetchedAt: response.fetchedAt };
  }
  renderClasses(response.success);
  if (!response.success && !lastSuccess) {
    renderMessage(ui.nextClass, 'Aún no hay información de clases.');
  }
}

function setLoading(value: boolean): void {
  loading = value;
  ui.refresh.disabled = value;
  ui.refresh.setAttribute('aria-busy', String(value));
  ui.refreshLabel.textContent = value ? 'Consultando…' : 'Actualizar clases';
  if (value) {
    setStatus('loading', 'Consultando…');
    setNotice(null, false);
    if (!lastSuccess) renderMessage(ui.nextClass, 'Consultando clases…');
  }
}

async function loadClasses(): Promise<void> {
  if (loading) return;
  setLoading(true);
  try {
    applyResponse(await requestSmartClasses(chrome.runtime));
  } catch {
    setStatus('error', 'Error de consulta');
    setNotice('No fue posible comunicarse con la extensión. Vuelve a intentarlo.', false);
    if (!lastSuccess) renderMessage(ui.nextClass, 'Aún no hay información de clases.');
  } finally {
    setLoading(false);
  }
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
ui.openPortal.addEventListener('click', () => {
  void chrome.tabs.create({ url: SMART_PORTAL_URL });
});

renderVersion();
void runDiagnostic();
void loadClasses();
