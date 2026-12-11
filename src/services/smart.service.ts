import type { SmartClassesResponse, SmartClassesSuccess } from '../models/messages';
import { SmartError } from '../models/smart-errors';
import { getCurrentMonthRange, isWithinRange, parseSmartDateTime, type DateRange } from '../utils/date';
import { SMART_SCHEDULER_URL } from './smart-constants';
import { isCancellationEvidence, parseSmartClasses } from '../utils/xml-parser';

export const REQUEST_TIMEOUT_MS = 15_000;
const TIMESHIFT = '300';
const CALLBACK = 'PRO688A';
const MAX_RESPONSE_CHARS = 5_000_000;

const HTML_PATTERN = /^\s*(?:<!doctype\s+html|<html[\s>])/i;
const LOGIN_PATTERN =
  /type\s*=\s*["']?password|iniciar\s+sesi|inicio\s+de\s+sesi|ingresar|contrase(?:ñ|n)a|\blog\s?in\b|\bsign\s?in\b/i;
const CHALLENGE_PATTERN =
  /just a moment|cf-chl|challenge-platform|attention required|cf-browser-verification|enable javascript and cookies/i;

export interface SmartFetchOptions {
  fetchFn?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
  range?: DateRange;
}

/** Builds the scheduler URL. The base is a constant; nothing external can change it. */
export function buildSchedulerUrl(range: DateRange): string {
  const params = new URLSearchParams({
    timeshift: TIMESHIFT,
    callback: CALLBACK,
    from: range.from,
    to: range.to,
  });
  return `${SMART_SCHEDULER_URL}?${params.toString()}`;
}

function normalizedPath(url: string): string {
  const parsed = new URL(url);
  return `${parsed.origin}${parsed.pathname}`.toLowerCase();
}

function assertNoUnexpectedRedirect(response: Response): void {
  const opaque = response.type === 'opaqueredirect' || response.type === 'opaque' || response.type === 'error';
  const moved = response.redirected || (response.url !== '' && normalizedPath(response.url) !== SMART_SCHEDULER_URL.toLowerCase());
  if (opaque || moved) {
    throw new SmartError(
      'UNEXPECTED_REDIRECT',
      'SMART redirigió la consulta a otra página. Es posible que la sesión haya expirado.',
    );
  }
}

function securityError(): SmartError {
  return new SmartError(
    'SECURITY_CHALLENGE',
    'SMART respondió con una verificación de seguridad. Abre SchoolPack, complétala y vuelve a intentarlo.',
  );
}

function classifyHttpFailure(response: Response, body: string): SmartError {
  if (response.status === 401) {
    return new SmartError('SESSION_EXPIRED', 'La sesión de SMART expiró. Inicia sesión nuevamente.');
  }
  if (response.headers.get('cf-mitigated') !== null || CHALLENGE_PATTERN.test(body)) {
    return securityError();
  }
  return new SmartError('HTTP_ERROR', `SMART respondió con el código HTTP ${response.status}.`);
}

/** Decides why an HTML page came back instead of the scheduler XML. */
function classifyHtml(body: string): SmartError {
  if (CHALLENGE_PATTERN.test(body)) return securityError();
  if (LOGIN_PATTERN.test(body)) {
    return new SmartError('SESSION_EXPIRED', 'La sesión de SMART expiró. Inicia sesión nuevamente.');
  }
  return new SmartError('UNEXPECTED_STRUCTURE', 'SMART devolvió una página en lugar de las clases.');
}

async function requestBody(url: string, fetchFn: typeof fetch, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    let response: Response;
    try {
      response = await fetchFn(url, {
        method: 'GET',
        credentials: 'same-origin',
        redirect: 'follow',
        cache: 'no-store',
        signal: controller.signal,
      });
    } catch (error) {
      throw toTransportError(error, timedOut);
    }

    assertNoUnexpectedRedirect(response);

    let body: string;
    try {
      body = await response.text();
    } catch (error) {
      throw toTransportError(error, timedOut);
    }

    if (!response.ok) throw classifyHttpFailure(response, body);
    if (response.headers.get('cf-mitigated') !== null) throw securityError();
    return body;
  } finally {
    clearTimeout(timer);
  }
}

function toTransportError(error: unknown, timedOut: boolean): SmartError {
  if (error instanceof SmartError) return error;
  if (timedOut) {
    return new SmartError('TIMEOUT', 'SMART tardó demasiado en responder. Inténtalo de nuevo.');
  }
  return new SmartError('NETWORK_ERROR', 'No fue posible conectar con SMART. Revisa tu conexión.');
}

/**
 * Queries the scheduler for the current month (America/Bogota). Must run in the SchoolPack
 * page (content script) so the browser attaches the user's session. Throws `SmartError`.
 */
export async function fetchSmartClasses(options: SmartFetchOptions = {}): Promise<SmartClassesSuccess> {
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

  const range = options.range ?? getCurrentMonthRange(now());
  const body = await requestBody(buildSchedulerUrl(range), fetchFn, timeoutMs);

  const text = body.replace(/^\uFEFF/, '');
  if (text.trim() === '') {
    throw new SmartError('INVALID_XML', 'SMART devolvió una respuesta vacía.');
  }
  if (text.length > MAX_RESPONSE_CHARS) {
    throw new SmartError('UNEXPECTED_STRUCTURE', 'La respuesta de SMART es demasiado grande.');
  }
  if (HTML_PATTERN.test(text)) throw classifyHtml(text);

  const { classes, skippedCount } = parseSmartClasses(text);
  // The server may return events outside the requested range; keep only those inside it.
  const inRange = classes.filter((smartClass) => {
    const start = parseSmartDateTime(smartClass.startTime);
    return start !== null && isWithinRange(start.epochMs, range);
  });

  return { success: true, classes: inRange, fetchedAt: now().toISOString(), skippedCount, queryRange: range,
    cancellationEvidence: skippedCount === 0 && isCancellationEvidence(text) };
}

/** Like `fetchSmartClasses` but never throws: failures become a typed response. */
export async function fetchSmartClassesResponse(
  options: SmartFetchOptions = {},
): Promise<SmartClassesResponse> {
  const now = options.now ?? (() => new Date());
  try {
    return await fetchSmartClasses(options);
  } catch (error) {
    const fetchedAt = now().toISOString();
    if (error instanceof SmartError) {
      return { success: false, errorCode: error.code, errorMessage: error.message, fetchedAt };
    }
    return {
      success: false,
      errorCode: 'UNKNOWN',
      errorMessage: 'Ocurrió un error inesperado al consultar SMART.',
      fetchedAt,
    };
  }
}
