import type { SmartClassesResponse } from '../models/messages';
import type { ScheduleProgressStatus } from '../models/schoolpack-status';
import { SmartError } from '../models/smart-errors';
import type { SchoolPackInitializer } from '../services/schoolpack-initializer.service';

export interface FetchHandlerDeps {
  initializer: Pick<SchoolPackInitializer, 'run'>;
  /** The existing SmartService query (fetch + XML parser). */
  fetchClasses: () => Promise<SmartClassesResponse>;
  notify?: (status: ScheduleProgressStatus) => void;
  signal?: AbortSignal;
  onCloseFailed?: () => void;
  now?: () => Date;
}

/**
 * ContentScript -> SchoolPackInitializer -> SmartService. An initialization failure is
 * reported as an error and the query is not run, so it can never look like "no classes".
 */
export function createFetchHandler(deps: FetchHandlerDeps): () => Promise<SmartClassesResponse> {
  const now = deps.now ?? (() => new Date());

  return async () => {
    try {
      return await deps.initializer.run(deps.fetchClasses, {
        signal: deps.signal,
        onStatus: deps.notify,
        onCloseFailed: deps.onCloseFailed,
      });
    } catch (error) {
      const fetchedAt = now().toISOString();
      if (error instanceof SmartError) {
        return { success: false, errorCode: error.code, errorMessage: error.message, fetchedAt };
      }
      return {
        success: false,
        errorCode: 'UNKNOWN',
        errorMessage: 'Ocurrió un error inesperado al preparar la consulta a SMART.',
        fetchedAt,
      };
    }
  };
}
