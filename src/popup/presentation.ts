import type { GoogleAuthState } from '../models/google-auth.model';
import type { CalendarStatus } from '../models/google-calendar.model';
import type { CachedSmartClassesResponse } from '../models/storage.model';
import type { QueueDiagnostics } from '../services/messaging';

export function describeSynchronization(auth: GoogleAuthState | undefined, calendar: CalendarStatus | undefined,
  queue: QueueDiagnostics | undefined, cache: CachedSmartClassesResponse | undefined): { title: string; state: string } {
  if (!auth) return { title: 'Comprobando sincronización…', state: 'loading' };
  if (auth.status !== 'CONNECTED') return { title: auth.status === 'CONNECTING' ? 'Conectando…' : 'Autorización requerida', state: 'warning' };
  if (calendar?.syncing || queue?.counts.processing) return { title: 'Sincronizando', state: 'loading' };
  if (!calendar || !queue || !cache) return { title: 'Estado de sincronización no disponible', state: 'warning' };
  const current = queue.current;
  if (current.counts.retry) return { title: 'Reintento programado', state: 'warning' };
  if (current.counts.pending) return { title: 'Sincronización pendiente', state: 'warning' };
  if (current.counts.failed) return { title: calendar.lastResult && calendar.lastResult.failed > 0 &&
    calendar.lastResult.created + calendar.lastResult.alreadyExists + calendar.lastResult.restored > 0 ? 'Éxito parcial' : 'Error permanente', state: 'error' };
  if (current.counts.blocked) return { title: current.errorCode === 'NO_SMART_TAB' || current.errorCode === 'SESSION_EXPIRED' ||
    current.errorCode === 'AUTHENTICATION_REQUIRED' || current.errorCode === 'SMART_PAGE_REQUIRED' ||
    current.errorCode === 'CONTENT_SCRIPT_UNAVAILABLE' ? 'Esperando SchoolPack' :
    current.errorCode === 'AUTHORIZATION_REQUIRED' || current.errorCode === 'INSUFFICIENT_SCOPES' ||
    current.errorCode === 'AUTHORIZATION_DENIED' ? 'Autorización requerida' :
    !calendar.linked || current.errorCode === 'CONFIRM_DESTINATION' || current.errorCode === 'ACCOUNT_LINK_REQUIRED' ||
    current.errorCode === 'CONTEXT_CHANGED' || current.errorCode === 'ACCOUNT_CHANGED' ? 'Vinculación requerida' : 'Acción requerida', state: 'warning' };
  if (calendar.error) return { title: 'Error de sincronización', state: 'error' };
  if (!calendar.linked) return { title: 'Vinculación requerida', state: 'warning' };
  if (calendar.lastResult && (calendar.lastResult.failed > 0 || calendar.lastResult.nextClass === 'failed' || calendar.lastResult.skipped > 0)) {
    return { title: 'Éxito parcial', state: 'warning' };
  }
  if (!calendar.lastSuccessfulResult || !cache.data ||
      !Number.isFinite(Date.parse(calendar.lastSuccessfulResult.syncedAt)) ||
      !Number.isFinite(Date.parse(cache.data.fetchedAt)) ||
      Date.parse(calendar.lastSuccessfulResult.syncedAt) < Date.parse(cache.data.fetchedAt)) {
    return { title: 'Sincronización pendiente', state: 'warning' };
  }
  if (calendar.calendar) return { title: 'Cancelaciones no verificadas', state: 'warning' };
  if (calendar.lastResult?.noFutureClasses) return { title: 'Sin clases futuras', state: 'ok' };
  return { title: 'Sincronización pendiente', state: 'warning' };
}
