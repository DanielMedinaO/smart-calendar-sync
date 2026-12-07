import type { SmartClassesResponse } from '../models/messages';
import { SCHEDULE_BUTTON_SELECTOR } from '../services/schoolpack-initializer.service';
import { SMART_ORIGIN } from '../services/smart-constants';
import { WaitAbortedError, WaitTimeoutError, waitFor } from '../utils/dom.utils';
import { logger } from '../utils/logger';

/** How long the page may take to show the Horario button before giving up silently. */
export const BUTTON_WAIT_TIMEOUT_MS = 30_000;
const SCHOOLPACK_PATH_PREFIX = '/idiomas/';

export type AutoRunOutcome =
  /** Not the authenticated schedule page (login, other page) or the button never appeared. */
  | 'not-applicable'
  /** Another tab already owns the fetch. */
  | 'denied'
  | 'completed'
  | 'failed';

export interface AutoRunDeps {
  document: Document;
  location: Pick<Location, 'origin' | 'pathname'>;
  /** Shared with the manual refresh: initializer + SmartService, never throws. */
  runFetch: () => Promise<SmartClassesResponse>;
  /** Asks the background for permission to start; false when another tab is fetching. */
  requestStart: () => Promise<boolean>;
  /** Hands the outcome to the background, which persists it. */
  report: (response: SmartClassesResponse) => Promise<void>;
  signal?: AbortSignal;
  waitTimeoutMs?: number;
}

/**
 * Returns a function that runs the automatic fetch at most once per page load: later calls
 * get the same promise, so DOM changes or repeated triggers can never start another cycle.
 */
export function createAutoRun(deps: AutoRunDeps): () => Promise<AutoRunOutcome> {
  let started: Promise<AutoRunOutcome> | undefined;

  async function execute(): Promise<AutoRunOutcome> {
    const { origin, pathname } = deps.location;
    if (origin !== SMART_ORIGIN || !pathname.toLowerCase().startsWith(SCHOOLPACK_PATH_PREFIX)) {
      return 'not-applicable';
    }
    // The login page asks for a password and has no Horario button.
    if (deps.document.querySelector('input[type="password"]')) return 'not-applicable';

    try {
      await waitFor(
        (watch) => {
          watch.observe(deps.document, { childList: true, subtree: true });
          return deps.document.querySelector(SCHEDULE_BUTTON_SELECTOR) ?? undefined;
        },
        { timeoutMs: deps.waitTimeoutMs ?? BUTTON_WAIT_TIMEOUT_MS, signal: deps.signal },
      );
    } catch (error) {
      if (error instanceof WaitTimeoutError || error instanceof WaitAbortedError) {
        return 'not-applicable';
      }
      throw error;
    }

    if (!(await deps.requestStart())) return 'denied';

    const response = await deps.runFetch();
    try {
      await deps.report(response);
    } catch {
      logger.error('persistencia=false codigo=AUTO_REPORT_FAILED');
      return 'failed';
    }
    return response.success ? 'completed' : 'failed';
  }

  return () => {
    started ??= execute();
    return started;
  };
}
