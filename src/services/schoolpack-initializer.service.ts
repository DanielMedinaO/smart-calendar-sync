import type { ScheduleProgressStatus } from '../models/schoolpack-status';
import { SmartError } from '../models/smart-errors';
import {
  WaitAbortedError,
  WaitTimeoutError,
  getFrameDocument,
  isElementEnabled,
  isElementVisible,
  waitFor,
  type Watch,
} from '../utils/dom.utils';
import { SMART_ORIGIN } from './smart-constants';

/** Main selector of the "Horario" button (id/value identified in the real page). */
export const SCHEDULE_BUTTON_SELECTOR = 'input#BUTTON2[value="Horario"]';
/** Hint only: the schedule page seen in network traffic is wv0769.aspx. */
export const SCHEDULE_FRAME_SELECTOR = 'iframe[src*="wv0769" i]';
/** Root element DHTMLX Scheduler renders; used to verify the real structure. NEEDS CONFIRMATION. */
export const SCHEDULER_CONTAINER_SELECTOR = '.dhx_cal_container';
/** The scheduler itself requests this handler; its completion is the "data ready" signal. */
export const SCHEDULER_DATA_REQUEST_FRAGMENT = 'aschedulerrequesthandler';
/** Close control of the schedule popup (id identified in the real page). */
export const SCHEDULE_CLOSE_SELECTOR = 'span#gxp0_cls.gx-popup-close';
/** GeneXus may generate another popup id; then the class is searched inside the same modal only. */
export const SCHEDULE_CLOSE_FALLBACK_SELECTOR = 'span.gx-popup-close';
/** Title of the modal that owns the close control. */
export const SCHEDULE_MODAL_TITLE = 'Calendario Ocupaciones Estudiante';

export const SCHEDULE_INIT_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 3_000;
const SCHOOLPACK_PATH_PREFIX = '/idiomas/';
const CLOCK_TOLERANCE_MS = 100;

export type DataLoadedProbe = (win: Window, sinceEpochMs: number) => boolean;

/**
 * Whether the scheduler page already completed its own request to the scheduler handler.
 * Only reads the page's Resource Timing entries; no request is replayed. Entries that
 * started before `sinceEpochMs` are ignored so a stale load is never mistaken for a new one.
 */
export const hasSchedulerDataLoaded: DataLoadedProbe = (win, sinceEpochMs) => {
  const performance = win.performance as Performance | undefined;
  if (typeof performance?.getEntriesByType !== 'function') return false;
  return (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).some(
    (entry) =>
      entry.name.toLowerCase().includes(SCHEDULER_DATA_REQUEST_FRAGMENT) &&
      entry.responseEnd > 0 &&
      performance.timeOrigin + entry.startTime >= sinceEpochMs - CLOCK_TOLERANCE_MS,
  );
};

interface ScheduleContext {
  /** Document that holds the scheduler (the page itself or a same-origin iframe). */
  document: Document;
  /** Element that represents the open schedule in the top document. */
  host: Element;
}

function findScheduleContext(root: Document): ScheduleContext | null {
  const inline = root.querySelector(SCHEDULER_CONTAINER_SELECTOR);
  if (inline) return { document: root, host: inline };

  for (const frame of root.querySelectorAll('iframe')) {
    const frameDocument = getFrameDocument(frame);
    if (frameDocument?.querySelector(SCHEDULER_CONTAINER_SELECTOR)) {
      return { document: frameDocument, host: frame };
    }
  }
  return null;
}

/** Registers every source that can signal progress: DOM changes, frame loads, resource timing. */
function attachWatches(watch: Watch, root: Document): void {
  watch.observe(root, { childList: true, subtree: true });

  for (const frame of root.querySelectorAll('iframe')) {
    watch.listen(frame, 'load');
    const frameDocument = getFrameDocument(frame);
    if (!frameDocument) continue;

    watch.observe(frameDocument, { childList: true, subtree: true });
    const win = frameDocument.defaultView as (Window & typeof globalThis) | null;
    const Observer = win?.PerformanceObserver;
    if (win && Observer) {
      watch.subscribe(win, (notify) => {
        const observer = new Observer(() => notify());
        try {
          observer.observe({ type: 'resource' });
        } catch {
          return () => undefined;
        }
        return () => observer.disconnect();
      });
    }
  }
}

export interface SchoolPackInitializerOptions {
  document?: Document;
  location?: Pick<Location, 'origin' | 'pathname'>;
  timeoutMs?: number;
  /** See `SCHEDULE_CLOSE_SELECTOR`. */
  closeSelector?: string | null;
  closeFallbackSelector?: string | null;
  closeTimeoutMs?: number;
  hasDataLoaded?: DataLoadedProbe;
  now?: () => number;
}

export interface RunOptions {
  /** Cancels the wait (e.g. the page is being left). */
  signal?: AbortSignal;
  onStatus?: (status: ScheduleProgressStatus) => void;
  /**
   * Called when a schedule opened by the extension could not be closed. It is informational:
   * the task result is still returned.
   */
  onCloseFailed?: () => void;
}

/**
 * Prepares the SchoolPack schedule so the scheduler endpoint returns real data, runs the
 * given task (the XML query), and restores the visual state afterwards.
 *
 * Nothing is remembered between runs: every run inspects the live DOM, so a reload, a
 * navigation or a session change can never leave a stale "already initialized" flag.
 */
export class SchoolPackInitializer {
  readonly #document: Document;
  readonly #location: Pick<Location, 'origin' | 'pathname'>;
  readonly #timeoutMs: number;
  readonly #closeSelector: string | null;
  readonly #closeFallbackSelector: string | null;
  readonly #closeTimeoutMs: number;
  readonly #hasDataLoaded: DataLoadedProbe;
  readonly #now: () => number;
  #inFlight: Promise<unknown> | undefined;

  constructor(options: SchoolPackInitializerOptions = {}) {
    this.#document = options.document ?? document;
    this.#location = options.location ?? window.location;
    this.#timeoutMs = options.timeoutMs ?? SCHEDULE_INIT_TIMEOUT_MS;
    this.#closeSelector =
      options.closeSelector === undefined ? SCHEDULE_CLOSE_SELECTOR : options.closeSelector;
    this.#closeFallbackSelector =
      options.closeFallbackSelector === undefined
        ? SCHEDULE_CLOSE_FALLBACK_SELECTOR
        : options.closeFallbackSelector;
    this.#closeTimeoutMs = options.closeTimeoutMs ?? CLOSE_TIMEOUT_MS;
    this.#hasDataLoaded = options.hasDataLoaded ?? hasSchedulerDataLoaded;
    this.#now = options.now ?? Date.now;
  }

  /**
   * Single-flight: while a run is in progress, concurrent callers receive that same run's
   * result instead of starting another initialization (and another click).
   */
  run<T>(task: () => Promise<T>, options: RunOptions = {}): Promise<T> {
    if (this.#inFlight) return this.#inFlight as Promise<T>;

    const flight: Promise<T> = this.#execute(task, options).finally(() => {
      if (this.#inFlight === flight) this.#inFlight = undefined;
    });
    this.#inFlight = flight;
    return flight;
  }

  async #execute<T>(task: () => Promise<T>, options: RunOptions): Promise<T> {
    this.#assertSchoolPackPage();

    const session = { openedByExtension: false };
    try {
      await this.#ensureScheduleReady(session, options);
      options.onStatus?.('SCHEDULE_READY');
      return await task();
    } finally {
      // Only a schedule this extension opened is closed; a manually opened one stays.
      if (session.openedByExtension && !(await this.#closeSchedule())) {
        try {
          options.onCloseFailed?.();
        } catch {
          // A failing observer must not affect the retrieved classes.
        }
      }
    }
  }

  #assertSchoolPackPage(): void {
    const { origin, pathname } = this.#location;
    if (origin !== SMART_ORIGIN || !pathname.toLowerCase().startsWith(SCHOOLPACK_PATH_PREFIX)) {
      throw new SmartError(
        'SMART_PAGE_REQUIRED',
        'Abre la página principal de SchoolPack (donde aparece el botón Horario) y vuelve a intentarlo.',
      );
    }
  }

  /** `ready` when the schedule is open and its data loaded; `open` when still loading. */
  #inspectSchedule(sinceEpochMs: number, requireVisible: boolean): 'ready' | 'open' | 'closed' {
    const context = findScheduleContext(this.#document);
    const frame = this.#document.querySelector(SCHEDULE_FRAME_SELECTOR);
    const host = context?.host ?? frame;
    if (!host || (requireVisible && !isElementVisible(host))) return 'closed';

    const ready =
      context !== null &&
      context.document.readyState === 'complete' &&
      context.document.defaultView !== null &&
      this.#hasDataLoaded(context.document.defaultView, sinceEpochMs);
    return ready ? 'ready' : 'open';
  }

  async #ensureScheduleReady(
    session: { openedByExtension: boolean },
    options: RunOptions,
  ): Promise<void> {
    // Already open (manually or by an earlier run): never click again.
    const initial = this.#inspectSchedule(0, true);
    if (initial === 'ready') return;

    let sinceEpochMs = 0;
    if (initial === 'closed') {
      const button = this.#findScheduleButton();
      options.onStatus?.('INITIALIZING_SCHEDULE');
      sinceEpochMs = this.#now();
      session.openedByExtension = true;
      button.click();
    } else {
      options.onStatus?.('INITIALIZING_SCHEDULE');
    }

    try {
      await waitFor(
        (watch) => {
          attachWatches(watch, this.#document);
          return this.#inspectSchedule(sinceEpochMs, false) === 'ready' || undefined;
        },
        { timeoutMs: this.#timeoutMs, signal: options.signal },
      );
    } catch (error) {
      if (error instanceof WaitTimeoutError) {
        throw new SmartError(
          'SCHEDULE_INITIALIZATION_TIMEOUT',
          'El calendario de SMART no terminó de inicializarse a tiempo. Inténtalo de nuevo.',
        );
      }
      if (error instanceof WaitAbortedError) {
        throw new SmartError('UNKNOWN', 'La inicialización del calendario fue cancelada.');
      }
      throw error;
    }
  }

  #findScheduleButton(): HTMLElement {
    const button = this.#document.querySelector<HTMLElement>(SCHEDULE_BUTTON_SELECTOR);
    if (!button) {
      if (this.#document.querySelector('input[type="password"]')) {
        throw new SmartError(
          'AUTHENTICATION_REQUIRED',
          'SchoolPack pide iniciar sesión. Inicia sesión y vuelve a intentarlo.',
        );
      }
      throw new SmartError(
        'SCHEDULE_BUTTON_NOT_FOUND',
        'No se encontró el botón Horario en esta página de SchoolPack.',
      );
    }
    if (!isElementEnabled(button)) {
      throw new SmartError(
        'SCHEDULE_BUTTON_NOT_FOUND',
        'El botón Horario está deshabilitado en este momento. Inténtalo de nuevo en unos segundos.',
      );
    }
    return button;
  }

  /**
   * The close control of the modal that holds the schedule: the nearest ancestor of the
   * schedule that contains one, and only if that modal carries the expected title. The
   * rest of the page is never searched, so no other popup can be closed by mistake.
   */
  #findCloseButton(host: Element): HTMLElement | null {
    const selectors = [this.#closeSelector, this.#closeFallbackSelector].filter(
      (selector): selector is string => selector !== null,
    );
    for (let node = host.parentElement; node; node = node.parentElement) {
      if (node === this.#document.body || node === this.#document.documentElement) return null;
      for (const selector of selectors) {
        const candidate = node.querySelector<HTMLElement>(selector);
        if (!candidate) continue;
        const title = (node.textContent ?? '').replace(/\s+/g, ' ').toLowerCase();
        return title.includes(SCHEDULE_MODAL_TITLE.toLowerCase()) ? candidate : null;
      }
    }
    return null;
  }

  /** Best effort, using only the modal's own close control. Never throws; true when closed. */
  async #closeSchedule(): Promise<boolean> {
    try {
      const context = findScheduleContext(this.#document);
      const closeButton = context ? this.#findCloseButton(context.host) : null;
      if (!closeButton || !isElementEnabled(closeButton)) return false;
      closeButton.click();
      await waitFor(
        (watch) => {
          watch.observe(this.#document, { childList: true, subtree: true, attributes: true });
          const context = findScheduleContext(this.#document);
          // Closed means removed or hidden; the modal may be kept in the DOM.
          return context === null || !isElementVisible(context.host) || undefined;
        },
        { timeoutMs: this.#closeTimeoutMs },
      );
      return true;
    } catch {
      // The schedule simply stays open.
      return false;
    }
  }
}
