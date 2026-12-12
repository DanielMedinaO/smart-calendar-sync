import { logger } from '../utils/logger';
import { SMART_ORIGIN } from '../services/smart-constants';
import { isSmartTabUrl } from '../services/smart-tabs.service';
import { inspectCancellationTarget, type CancellationTarget } from './schoolpack-cancellation';

type Action = 'POSSIBLE_BOOKING' | 'CANCELLATION' | 'REFRESH';
type Classification = Action | 'UNKNOWN';

export interface ObservedSchoolPackAction {
  action: Action;
  tabId: number;
  frameId: number;
  documentId?: string;
  timeStamp: number;
  cancellationTarget?: CancellationTarget;
}

const ENDPOINT = `${SMART_ORIGIN}/idiomas/wv0613.aspx`;
const FILTER = { urls: [`${ENDPOINT}*`] };
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_GXSTATE_LENGTH = 256 * 1024;
const TTL_MS = 60_000;
const MAX_PENDING = 256;

export function classifySchoolPackEvent(event: string): Classification {
  switch (event) {
    case 'ERFR.0008': return 'POSSIBLE_BOOKING';
    case "E'ELIMINAR'.": return 'CANCELLATION';
    case 'ERFR.': return 'REFRESH';
    default: return 'UNKNOWN';
  }
}

function rawGxState(raw: chrome.webRequest.UploadData[]): string | undefined {
  let length = 0;
  for (const part of raw) {
    if (!part.bytes || part.file) return undefined;
    length += part.bytes.byteLength;
    if (length > MAX_BODY_BYTES) return undefined;
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of raw) {
    const chunk = new Uint8Array(part.bytes!);
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  if (!text) return undefined;
  const component = /^(?:[a-zA-Z0-9*_.~-]|\+|%[0-9a-fA-F]{2})*$/;
  for (const pair of text.split('&')) {
    const separator = pair.indexOf('=');
    if (separator <= 0) return undefined;
    const key = pair.slice(0, separator);
    const value = pair.slice(separator + 1);
    if (!component.test(key) || !component.test(value)) return undefined;
    try {
      decodeURIComponent(key.replace(/\+/g, ' '));
      decodeURIComponent(value.replace(/\+/g, ' '));
    } catch {
      return undefined;
    }
  }
  const values = new URLSearchParams(text).getAll('GXState');
  return values.length === 1 ? values[0] : undefined;
}

function boundedFormData(formData: NonNullable<chrome.webRequest.OnBeforeRequestDetails['requestBody']>['formData']): boolean {
  if (!formData) return false;
  let size = 0;
  for (const [key, values] of Object.entries(formData)) {
    size += key.length;
    for (const value of values) {
      size += (typeof value === 'string' ? value.length : value.byteLength) + 1;
      if (size > MAX_BODY_BYTES) return false;
    }
    if (size > MAX_BODY_BYTES) return false;
  }
  return true;
}

function extractGxState(body: chrome.webRequest.OnBeforeRequestDetails['requestBody']): Record<string, unknown> | undefined {
  if (!body || body.error) return undefined;
  if (body.formData && !boundedFormData(body.formData)) return undefined;
  const values = body.formData?.GXState;
  const gxState = body.formData
    ? (values?.length === 1 ? values[0] : undefined)
    : body.raw ? rawGxState(body.raw) : undefined;
  if (typeof gxState !== 'string' || !gxState || gxState.length > MAX_GXSTATE_LENGTH) return undefined;
  try {
    const parsed: unknown = JSON.parse(gxState);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) ||
        !('_EventName' in parsed) || typeof parsed._EventName !== 'string') return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export function extractSchoolPackEvent(body: chrome.webRequest.OnBeforeRequestDetails['requestBody']): string | undefined {
  const event = extractGxState(body)?._EventName;
  return typeof event === 'string' ? event : undefined;
}

function isEndpoint(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.origin === SMART_ORIGIN && parsed.pathname === '/idiomas/wv0613.aspx';
  } catch {
    return false;
  }
}

type End = { kind: 'completed'; statusCode: number; timeStamp: number } | { kind: 'error' };
interface Pending {
  tabId: number;
  frameId: number;
  documentId?: string;
  action: Action;
  timeStamp: number;
  cancellationTarget?: CancellationTarget;
  cancellationTargetCode?: string;
  valid: boolean | undefined;
  end?: End;
  timer: ReturnType<typeof setTimeout>;
}

export class SchoolPackActionDetector {
  private readonly pending = new Map<string, Pending>();
  private readonly webRequest: typeof chrome.webRequest;
  private readonly tabs: Pick<typeof chrome.tabs, 'get'>;
  private readonly onCompleted?: (action: ObservedSchoolPackAction) => void;

  constructor(
    webRequest: typeof chrome.webRequest,
    tabs: Pick<typeof chrome.tabs, 'get'>,
    onCompleted?: (action: ObservedSchoolPackAction) => void,
  ) {
    this.webRequest = webRequest;
    this.tabs = tabs;
    this.onCompleted = onCompleted;
  }

  register(): void {
    this.webRequest.onBeforeRequest.addListener((details) => {
      this.before(details);
      return undefined;
    }, FILTER, ['requestBody']);
    this.webRequest.onCompleted.addListener((details) => this.completed(details), FILTER);
    this.webRequest.onErrorOccurred.addListener((details) => this.error(details), FILTER);
  }

  private remove(requestId: string): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(requestId);
  }

  private before(details: chrome.webRequest.OnBeforeRequestDetails): void {
    if (details.method !== 'POST' || !Number.isInteger(details.tabId) || details.tabId < 0 || !isEndpoint(details.url)) return;
    const state = extractGxState(details.requestBody);
    const event = state?._EventName;
    if (typeof event !== 'string' || !event) {
      logger.warn('[SchoolPackActionDetector] SCHOOLPACK_REQUEST codigo=GXSTATE_UNREADABLE');
      return;
    }
    const action = classifySchoolPackEvent(event);
    if (action === 'UNKNOWN') {
      logger.warn('[SchoolPackActionDetector] SCHOOLPACK_REQUEST codigo=EVENT_UNRECOGNIZED');
      return;
    }

    const { requestId, tabId, frameId, documentId, timeStamp } = details;
    const inspection = action === 'CANCELLATION' && state ? inspectCancellationTarget(state) : undefined;
    const target = inspection?.target;
    this.remove(requestId);
    if (this.pending.size >= MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (oldest !== undefined) this.remove(oldest);
    }
    const entry: Pending = {
      tabId,
      frameId,
      ...(documentId ? { documentId } : {}),
      action,
      timeStamp,
      ...(target ? { cancellationTarget: target } : {}),
      ...(inspection && !target ? { cancellationTargetCode: inspection.code } : {}),
      valid: undefined,
      timer: this.expiryTimer(requestId),
    };
    this.pending.set(requestId, entry);
    this.validateTab(requestId, tabId, entry);
  }

  private expiryTimer(requestId: string): ReturnType<typeof setTimeout> {
    return setTimeout(() => this.remove(requestId), TTL_MS);
  }

  private validateTab(requestId: string, tabId: number, entry: Pending): void {
    void this.tabs.get(tabId).then((tab) => {
      if (this.pending.get(requestId) !== entry) return;
      entry.valid = isSmartTabUrl(tab.url);
      if (!entry.valid) {
        this.remove(requestId);
        return;
      }
      logger.info(`[SchoolPackActionDetector] ${entry.action} observed`);
      if (entry.cancellationTargetCode) {
        logger.warn(`[SchoolPackActionDetector] CANCELLATION_TARGET codigo=${entry.cancellationTargetCode}`);
      }
      this.finish(requestId, entry);
    }, () => {
      if (this.pending.get(requestId) !== entry) return;
      this.remove(requestId);
      logger.warn('[SchoolPackActionDetector] Unable to validate tab');
    });
  }

  private completed(details: chrome.webRequest.OnCompletedDetails): void {
    const entry = this.pending.get(details.requestId);
    if (!entry || entry.end) return;
    entry.end = { kind: 'completed', statusCode: details.statusCode, timeStamp: details.timeStamp };
    this.finish(details.requestId, entry);
  }

  private error(details: chrome.webRequest.OnErrorOccurredDetails): void {
    const entry = this.pending.get(details.requestId);
    if (!entry || entry.end) return;
    entry.end = { kind: 'error' };
    this.finish(details.requestId, entry);
  }

  private finish(requestId: string, entry: Pending): void {
    if (!entry.valid || !entry.end) return;
    if (entry.end.kind === 'completed') {
      const duration = Math.max(0, entry.end.timeStamp - entry.timeStamp);
      logger.info(`[SchoolPackActionDetector] Request completed status=${entry.end.statusCode} durationMs=${duration}`);
      if (entry.action !== 'CANCELLATION' || (entry.end.statusCode >= 200 && entry.end.statusCode < 300)) {
        this.onCompleted?.({ action: entry.action, tabId: entry.tabId, frameId: entry.frameId,
          ...(entry.documentId ? { documentId: entry.documentId } : {}), timeStamp: entry.end.timeStamp,
          ...(entry.cancellationTarget ? { cancellationTarget: entry.cancellationTarget } : {}) });
      }
    } else {
      logger.info('[SchoolPackActionDetector] Request failed');
    }
    this.remove(requestId);
  }
}
