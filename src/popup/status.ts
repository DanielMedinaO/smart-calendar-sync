import type { SmartClassesResponse } from '../models/messages';
import type { CachedSmartClassesResponse } from '../models/storage.model';
import { isFetchInProgress } from '../services/storage.service';

export type StatusState = 'loading' | 'ok' | 'pending' | 'error';

export interface SmartStatusView {
  state: StatusState;
  label: string;
  /** Explanation shown under the connection list. */
  notice: string | null;
  /** Whether the "Abrir SchoolPack" button should be offered. */
  offerPortal: boolean;
}

/** Translates a background response into what the popup shows for SchoolPack. */
export function describeSmartStatus(response: SmartClassesResponse): SmartStatusView {
  if (response.success) {
    const skipped = response.skippedCount;
    return {
      state: 'ok',
      label: 'Conectado',
      notice:
        skipped > 0
          ? `Se omitieron ${skipped} ${skipped === 1 ? 'clase' : 'clases'} con datos inválidos.`
          : null,
      offerPortal: false,
    };
  }

  switch (response.errorCode) {
    case 'NO_SMART_TAB':
      return {
        state: 'pending',
        label: 'Sin pestaña abierta',
        notice: 'Abre SchoolPack e inicia sesión para consultar tus clases.',
        offerPortal: true,
      };
    case 'SESSION_EXPIRED':
    case 'AUTHENTICATION_REQUIRED':
      return {
        state: 'error',
        label: 'Sesión expirada',
        notice:
          'Tu sesión de SMART expiró. Inicia sesión nuevamente en SchoolPack y pulsa «Sincronizar ahora».',
        offerPortal: true,
      };
    case 'SMART_PAGE_REQUIRED':
      return { state: 'pending', label: 'Página incorrecta', notice: response.errorMessage, offerPortal: true };
    case 'SCHEDULE_BUTTON_NOT_FOUND':
      return { state: 'error', label: 'Horario no disponible', notice: response.errorMessage, offerPortal: false };
    case 'SCHEDULE_INITIALIZATION_TIMEOUT':
      return { state: 'error', label: 'Tiempo agotado', notice: response.errorMessage, offerPortal: false };
    case 'SECURITY_CHALLENGE':
    case 'UNEXPECTED_REDIRECT':
      return { state: 'error', label: 'Acción requerida', notice: response.errorMessage, offerPortal: true };
    case 'CONTENT_SCRIPT_UNAVAILABLE':
      return { state: 'pending', label: 'Recarga necesaria', notice: response.errorMessage, offerPortal: false };
    default:
      return { state: 'error', label: 'Error de consulta', notice: response.errorMessage, offerPortal: false };
  }
}

export interface CachedView {
  status: SmartStatusView;
  /** Classes are shown but may not reflect SMART right now. */
  stale: boolean;
  inProgress: boolean;
}

const STALE_NOTICE = 'Mostrando las últimas clases conocidas; pueden estar desactualizadas.';

/**
 * Status derived only from what is stored plus whether a SchoolPack tab exists. Stored
 * classes never make SchoolPack look connected: that needs an open tab and a last fetch
 * that did not fail.
 */
export function describeCachedState(cache: CachedSmartClassesResponse, nowMs: number): CachedView {
  const hasData = cache.data !== null;
  const withStale = (view: SmartStatusView): SmartStatusView =>
    hasData ? { ...view, notice: [view.notice, STALE_NOTICE].filter(Boolean).join(' ') } : view;

  if (isFetchInProgress(cache.fetchState, nowMs)) {
    return {
      status: {
        state: 'loading',
        label: 'Consultando…',
        notice: 'Inicializando calendario de SMART...',
        offerPortal: false,
      },
      stale: hasData,
      inProgress: true,
    };
  }

  if (!cache.smartTabOpen) {
    return {
      status: withStale({
        state: 'pending',
        label: 'SchoolPack cerrado',
        notice: hasData ? null : 'Abre SchoolPack e inicia sesión para consultar tus clases.',
        offerPortal: true,
      }),
      stale: hasData,
      inProgress: false,
    };
  }

  const { lastError } = cache.fetchState;
  if (lastError) {
    const view = describeSmartStatus({
      success: false,
      errorCode: lastError.errorCode,
      errorMessage: lastError.errorMessage,
      fetchedAt: lastError.at,
    });
    return { status: withStale(view), stale: hasData, inProgress: false };
  }

  if (hasData) {
    return {
      status: { state: 'ok', label: 'Conectado', notice: null, offerPortal: false },
      stale: false,
      inProgress: false,
    };
  }

  return {
    status: {
      state: 'pending',
      label: 'Sin consultar',
      notice: 'SchoolPack está abierto. Pulsa «Sincronizar ahora» para consultar tus clases.',
      offerPortal: false,
    },
    stale: false,
    inProgress: false,
  };
}
