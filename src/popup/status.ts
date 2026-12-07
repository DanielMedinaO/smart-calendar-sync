import type { SmartClassesResponse } from '../models/messages';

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
          'Tu sesión de SMART expiró. Inicia sesión nuevamente en SchoolPack y pulsa «Actualizar clases».',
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
