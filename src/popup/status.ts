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
      return {
        state: 'error',
        label: 'Sesión expirada',
        notice:
          'Tu sesión de SMART expiró. Inicia sesión nuevamente en SchoolPack y pulsa «Actualizar clases».',
        offerPortal: true,
      };
    case 'SECURITY_CHALLENGE':
    case 'UNEXPECTED_REDIRECT':
      return { state: 'error', label: 'Acción requerida', notice: response.errorMessage, offerPortal: true };
    case 'CONTENT_SCRIPT_UNAVAILABLE':
      return { state: 'pending', label: 'Recarga necesaria', notice: response.errorMessage, offerPortal: false };
    default:
      return { state: 'error', label: 'Error de consulta', notice: response.errorMessage, offerPortal: false };
  }
}
