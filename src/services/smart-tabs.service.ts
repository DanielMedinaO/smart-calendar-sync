import {
  MESSAGE_FETCH_SMART_CLASSES,
  MESSAGE_GET_STUDENT_IDENTITY,
  isSmartClassesResponse,
  type FetchSmartClassesMessage,
  type GetStudentIdentityMessage,
  type SmartClassesResponse,
} from '../models/messages';
import type { SmartErrorCode } from '../models/smart-errors';
import { SMART_ORIGIN } from './smart-constants';

/**
 * Content script worst case: schedule initialization (15 s) + query (15 s) + closing the
 * schedule (3 s). Leave some margin for parsing.
 */
const TAB_RESPONSE_TIMEOUT_MS = 40_000;
const SMART_HOST = new URL(SMART_ORIGIN).hostname;
const SMART_URL_PATTERN = `${SMART_ORIGIN}/*`;
const CONTENT_SCRIPT_PATH_PREFIX = '/idiomas/';

export interface TabLike {
  id?: number;
  url?: string;
  active?: boolean;
}

/** Subset of `chrome.tabs` used here, so it can be faked in tests. */
export interface TabsApi {
  query(queryInfo: { url: string[] }): Promise<TabLike[]>;
  sendMessage(
    tabId: number,
    message: FetchSmartClassesMessage | GetStudentIdentityMessage,
    options: { frameId: number },
  ): Promise<unknown>;
}

/** True only for https pages on the exact SchoolPack host. */
export function isSmartTabUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === SMART_HOST && parsed.port === '';
  } catch {
    return false;
  }
}

/** Active tabs first, then tabs under the path where the content script is injected. */
export function prioritizeSmartTabs(tabs: readonly TabLike[]): number[] {
  const score = (tab: TabLike): number => {
    const path = new URL(tab.url ?? SMART_ORIGIN).pathname;
    return (tab.active ? 2 : 0) + (path.startsWith(CONTENT_SCRIPT_PATH_PREFIX) ? 1 : 0);
  };
  return tabs
    .map((tab, index) => ({ tab, index }))
    .filter(({ tab }) => typeof tab.id === 'number' && isSmartTabUrl(tab.url))
    .sort((a, b) => score(b.tab) - score(a.tab) || a.index - b.index)
    .map(({ tab }) => tab.id as number);
}

function hasContentScriptPage(tabs: readonly TabLike[]): boolean {
  return tabs.some(
    (tab) =>
      isSmartTabUrl(tab.url) && new URL(tab.url as string).pathname.startsWith(CONTENT_SCRIPT_PATH_PREFIX),
  );
}

function failure(
  errorCode: SmartErrorCode,
  errorMessage: string,
  now: () => Date,
): SmartClassesResponse {
  return { success: false, errorCode, errorMessage, fetchedAt: now().toISOString() };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Tab did not answer in time')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Asks the content script of the best SchoolPack tab for the classes. The first tab that
 * answers decides the result. Never rejects.
 */
export interface SchoolPackFetchResult {
  response: SmartClassesResponse;
  studentDocument: string | null;
  tabId: number | null;
}

export async function requestSmartClassesWithContext(
  tabs: TabsApi,
  now: () => Date = () => new Date(),
  queryRange?: { from: string; to: string },
): Promise<SchoolPackFetchResult> {
  const failed = (response: SmartClassesResponse): SchoolPackFetchResult => ({ response, studentDocument: null, tabId: null });
  let candidates: number[];
  let tabList: TabLike[];
  try {
    tabList = await tabs.query({ url: [SMART_URL_PATTERN] });
    candidates = prioritizeSmartTabs(tabList);
  } catch {
    return failed(failure('UNKNOWN', 'No fue posible buscar las pestañas de SchoolPack.', now));
  }

  if (candidates.length === 0) {
    return failed(failure('NO_SMART_TAB', 'Abre SchoolPack e inicia sesión antes de sincronizar.', now));
  }

  for (const tabId of candidates) {
    try {
      // frameId 0: only the main frame's content script is asked.
      const response = await withTimeout(
        tabs.sendMessage(tabId, { type: MESSAGE_FETCH_SMART_CLASSES, ...(queryRange ? { queryRange } : {}) }, { frameId: 0 }),
        TAB_RESPONSE_TIMEOUT_MS,
      );
      if (typeof response === 'object' && response !== null && 'response' in response &&
          isSmartClassesResponse(response.response) && 'studentDocument' in response &&
          (response.studentDocument === null ||
            (typeof response.studentDocument === 'string' && /^[A-Z0-9]{3,40}$/.test(response.studentDocument)))) {
        return { response: response.response, studentDocument: response.studentDocument, tabId };
      }
      if (isSmartClassesResponse(response)) return { response, studentDocument: null, tabId };
    } catch {
      // No receiver (script missing or orphaned after an update): try the next tab.
    }
  }

  // No content script runs outside /idiomas/: the user must open the SchoolPack main page.
  if (!hasContentScriptPage(tabList)) {
    return failed(failure(
      'SMART_PAGE_REQUIRED',
      'Abre la página principal de SchoolPack (donde aparece el botón Horario) y vuelve a intentarlo.',
      now,
    ));
  }

  return failed(failure(
    'CONTENT_SCRIPT_UNAVAILABLE',
    'La pestaña de SchoolPack no responde. Recárgala (F5) y vuelve a intentarlo.',
    now,
  ));
}

export async function requestSmartClassesFromTabs(tabs: TabsApi, now?: () => Date): Promise<SmartClassesResponse> {
  return (await requestSmartClassesWithContext(tabs, now)).response;
}

export async function requestStudentDocument(tabs: TabsApi, tabId: number): Promise<string | null> {
  const value = await withTimeout(
    tabs.sendMessage(tabId, { type: MESSAGE_GET_STUDENT_IDENTITY }, { frameId: 0 }), TAB_RESPONSE_TIMEOUT_MS,
  );
  if (typeof value !== 'object' || value === null || !('studentDocument' in value) ||
      typeof value.studentDocument !== 'string' || !/^[A-Z0-9]{3,40}$/.test(value.studentDocument)) return null;
  return value.studentDocument;
}
