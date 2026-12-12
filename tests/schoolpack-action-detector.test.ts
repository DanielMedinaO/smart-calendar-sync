import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifySchoolPackEvent,
  extractSchoolPackEvent,
  SchoolPackActionDetector,
} from '../src/background/schoolpack-action-detector';

const endpoint = 'https://schoolpack.smart.edu.co/idiomas/wv0613.aspx';
const form = (event: string) => ({
  formData: { GXState: [JSON.stringify({ _EventName: event, privateField: 'synthetic-secret' })] },
});
const base = {
  requestId: '1', tabId: 7, frameId: 0, parentFrameId: -1,
  method: 'POST', url: `${endpoint}?session=synthetic-secret`, timeStamp: 1000,
  type: 'xmlhttprequest' as const,
};
const beforeDetails = (overrides: Partial<chrome.webRequest.OnBeforeRequestDetails> = {}): chrome.webRequest.OnBeforeRequestDetails => ({
  ...base, requestBody: form('ERFR.0008'), ...overrides,
});
const responseBase = { ...base, documentLifecycle: 'active' as const, frameType: 'outermost_frame' as const, fromCache: false };
const completedDetails = (overrides: Partial<chrome.webRequest.OnCompletedDetails> = {}): chrome.webRequest.OnCompletedDetails => ({
  ...responseBase, statusCode: 200, statusLine: 'HTTP/1.1 200 OK', timeStamp: 1123, ...overrides,
});
const errorDetails = (overrides: Partial<chrome.webRequest.OnErrorOccurredDetails> = {}): chrome.webRequest.OnErrorOccurredDetails => ({
  ...responseBase, error: 'synthetic-secret', ...overrides,
});

function setup(
  getTab = vi.fn(async (_id: number) => ({ url: 'https://schoolpack.smart.edu.co/idiomas/home.aspx' })),
  onCompleted?: ConstructorParameters<typeof SchoolPackActionDetector>[2],
) {
  const before = vi.fn((_: (details: chrome.webRequest.OnBeforeRequestDetails) => chrome.webRequest.BlockingResponse | undefined, _filter: chrome.webRequest.RequestFilter, _extra: string[]) => {});
  const completed = vi.fn((_: (details: chrome.webRequest.OnCompletedDetails) => void, _filter: chrome.webRequest.RequestFilter) => {});
  const error = vi.fn((_: (details: chrome.webRequest.OnErrorOccurredDetails) => void, _filter: chrome.webRequest.RequestFilter) => {});
  vi.stubGlobal('chrome', {
    webRequest: { onBeforeRequest: { addListener: before }, onCompleted: { addListener: completed }, onErrorOccurred: { addListener: error } },
    tabs: { get: getTab },
  });
  new SchoolPackActionDetector(chrome.webRequest, chrome.tabs, onCompleted).register();
  return {
    before: before.mock.calls[0]![0],
    completed: completed.mock.calls[0]![0],
    error: error.mock.calls[0]![0],
    registrations: { before, completed, error },
    getTab,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('SchoolPack event extraction', () => {
  it.each([
    ['ERFR.0008', 'POSSIBLE_BOOKING'],
    ["E'ELIMINAR'.", 'CANCELLATION'],
    ['ERFR.', 'REFRESH'],
    ['EUNKNOWN.', 'UNKNOWN'],
  ])('classifies %s as %s', (event, expected) => {
    expect(classifySchoolPackEvent(event)).toBe(expected);
  });

  it('extracts only the event from form data and bounded URL encoded raw chunks', () => {
    expect(extractSchoolPackEvent(form("E'ELIMINAR'."))).toBe("E'ELIMINAR'.");
    const raw = new TextEncoder().encode(new URLSearchParams({ GXState: JSON.stringify({ _EventName: 'ERFR.' }), BUTTON1: 'x' }).toString());
    expect(extractSchoolPackEvent({ raw: [{ bytes: raw.slice(0, 12).buffer }, { bytes: raw.slice(12).buffer }] })).toBe('ERFR.');
  });

  it('ignores malformed, missing, ambiguous or oversized bodies', () => {
    expect(extractSchoolPackEvent(undefined)).toBeUndefined();
    expect(extractSchoolPackEvent({ formData: { BUTTON1: ['x'] } })).toBeUndefined();
    expect(extractSchoolPackEvent({ formData: { GXState: ['{'] } })).toBeUndefined();
    expect(extractSchoolPackEvent({ formData: { GXState: ['{}', '{}'] } })).toBeUndefined();
    expect(extractSchoolPackEvent({ formData: { GXState: [new ArrayBuffer(1)] } })).toBeUndefined();
    expect(extractSchoolPackEvent({ formData: { GXState: ['x'.repeat(256 * 1024 + 1)] } })).toBeUndefined();
    expect(extractSchoolPackEvent({ formData: { ...form('ERFR.').formData, other: ['x'.repeat(1024 * 1024)] } })).toBeUndefined();
    expect(extractSchoolPackEvent({ error: 'bad', ...form('ERFR.') })).toBeUndefined();
    expect(extractSchoolPackEvent({ raw: [{ bytes: new Uint8Array(1024 * 1024 + 1).buffer }] })).toBeUndefined();
    expect(extractSchoolPackEvent({ raw: [{ file: '/private/file' }] })).toBeUndefined();
    expect(extractSchoolPackEvent({ raw: [{ bytes: new TextEncoder().encode('GXState=%ZZ').buffer }] })).toBeUndefined();
    expect(extractSchoolPackEvent({ raw: [{ bytes: new TextEncoder().encode('GXState=%FF').buffer }] })).toBeUndefined();
    expect(extractSchoolPackEvent({ raw: [{ bytes: new TextEncoder().encode('GXState=x&GXState=y').buffer }] })).toBeUndefined();
  });
});

describe('SchoolPackActionDetector', () => {
  it('registers passive endpoint-scoped listeners', () => {
    const { registrations } = setup();
    const filter = { urls: [`${endpoint}*`] };
    expect(registrations.before).toHaveBeenCalledWith(expect.any(Function), filter, ['requestBody']);
    expect(registrations.completed).toHaveBeenCalledWith(expect.any(Function), filter);
    expect(registrations.error).toHaveBeenCalledWith(expect.any(Function), filter);
  });

  it('ignores other endpoints, methods, unknown events and invalid tabs', async () => {
    const api = setup();
    for (const details of [
      beforeDetails({ method: 'GET' }),
      beforeDetails({ url: `${endpoint}.other` }),
      beforeDetails({ url: 'https://schoolpack.smart.edu.co.evil.example/idiomas/wv0613.aspx' }),
      beforeDetails({ url: 'http://schoolpack.smart.edu.co/idiomas/wv0613.aspx' }),
      beforeDetails({ tabId: -1 }),
      beforeDetails({ requestBody: form('unknown') }),
      beforeDetails({ requestBody: { formData: {} } }),
      beforeDetails({ requestBody: { formData: { GXState: ['{'] } } }),
    ]) api.before(details);
    expect(api.getTab).not.toHaveBeenCalled();
    api.getTab.mockResolvedValueOnce({ url: 'https://example.com/' });
    api.before(beforeDetails());
    await Promise.resolve();
    api.completed(completedDetails());
    expect(console.info).not.toHaveBeenCalled();
  });

  it('correlates concurrent requests, HTTP success and errors without leaking data', async () => {
    const api = setup();
    api.before(beforeDetails());
    api.before(beforeDetails({ requestId: '2', requestBody: form("E'ELIMINAR'."), timeStamp: 1010 }));
    await Promise.resolve();
    api.completed(completedDetails({ requestId: '2', statusCode: 500, timeStamp: 1060 }));
    api.completed(completedDetails());
    api.completed(completedDetails());
    api.completed(completedDetails({ requestId: 'missing' }));
    expect(vi.mocked(console.info).mock.calls).toEqual([
      ['[SmartSync] [SchoolPackActionDetector] POSSIBLE_BOOKING observed'],
      ['[SmartSync] [SchoolPackActionDetector] CANCELLATION observed'],
      ['[SmartSync] [SchoolPackActionDetector] Request completed status=500 durationMs=50'],
      ['[SmartSync] [SchoolPackActionDetector] Request completed status=200 durationMs=123'],
    ]);
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain('synthetic-secret');
  });

  it('handles completion or network error before asynchronous tab validation', async () => {
    const api = setup();
    api.before(beforeDetails({ requestBody: form('ERFR.') }));
    api.completed(completedDetails());
    api.before(beforeDetails({ requestId: '2' }));
    api.error(errorDetails({ requestId: '2' }));
    api.completed(completedDetails({ requestId: '2' }));
    await Promise.resolve();
    expect(vi.mocked(console.info).mock.calls).toEqual([
      ['[SmartSync] [SchoolPackActionDetector] REFRESH observed'],
      ['[SmartSync] [SchoolPackActionDetector] Request completed status=200 durationMs=123'],
      ['[SmartSync] [SchoolPackActionDetector] POSSIBLE_BOOKING observed'],
      ['[SmartSync] [SchoolPackActionDetector] Request failed'],
    ]);
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain('synthetic-secret');
  });

  it('emits completed observations only after validation, not on a network error', async () => {
    const observed = vi.fn();
    const api = setup(undefined, observed);
    api.before(beforeDetails());
    api.completed(completedDetails());
    api.before(beforeDetails({ requestId: '2' }));
    api.error(errorDetails({ requestId: '2' }));
    await Promise.resolve();
    expect(observed).toHaveBeenCalledOnce();
    expect(observed).toHaveBeenCalledWith({ action: 'POSSIBLE_BOOKING', tabId: 7, frameId: 0, timeStamp: 1123 });
  });

  it('extracts the selected cancellation row without logging its fields', async () => {
    const observed = vi.fn();
    const api = setup(undefined, observed);
    const state = { _EventName: "E'ELIMINAR'.", vTPECODASI: '78', AV13TPecodAsi: '78',
      GRID1_ROW: '0003', TPECODASI_0003: '78', TPECODMOD_0003: 'INGA1',
      TPEORDASI_0003: '78,00', TPEFECCLA_0003: '20/12/26 07:00' };
    api.before(beforeDetails({ requestBody: { formData: { GXState: [JSON.stringify(state)] } } }));
    api.completed(completedDetails());
    await Promise.resolve();
    expect(observed).toHaveBeenCalledWith(expect.objectContaining({
      action: 'CANCELLATION',
      cancellationTarget: { level: 'inga1', startMs: Date.parse('2026-12-20T12:00:00Z') },
    }));
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain('INGA1');
  });

  it('reports an unusable cancellation target without logging the request data', async () => {
    const api = setup();
    api.before(beforeDetails({ requestBody: form("E'ELIMINAR'.") }));
    api.completed(completedDetails());
    await Promise.resolve();
    expect(console.warn).toHaveBeenCalledWith('[SmartSync] [SchoolPackActionDetector] CANCELLATION_TARGET codigo=ROW_INVALID');
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('synthetic-secret');
  });

  it('does not emit a cancellation when the request fails with an HTTP error', async () => {
    const observed = vi.fn();
    const api = setup(undefined, observed);
    api.before(beforeDetails({ requestBody: form("E'ELIMINAR'.") }));
    api.completed(completedDetails({ statusCode: 500 }));
    await Promise.resolve();
    expect(observed).not.toHaveBeenCalled();
  });

  it('expires and bounds pending correlations, including after worker restart', async () => {
    const api = setup();
    api.before(beforeDetails({ requestId: 'expired' }));
    await Promise.resolve();
    vi.advanceTimersByTime(60_000);
    api.completed(completedDetails({ requestId: 'expired' }));
    expect(console.info).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 257; i++) api.before(beforeDetails({ requestId: String(i) }));
    await Promise.resolve();
    api.completed(completedDetails({ requestId: '0' }));
    expect(console.info).toHaveBeenCalledTimes(257);
    const restarted = setup();
    restarted.completed(completedDetails({ requestId: '1' }));
    expect(console.info).toHaveBeenCalledTimes(257);
    api.completed(completedDetails({ requestId: '1' }));
    expect(console.info).toHaveBeenCalledTimes(258);
  });

  it('cleans up a failed tab lookup without exposing its error', async () => {
    const api = setup();
    api.getTab.mockRejectedValueOnce(new Error('synthetic-secret'));
    api.before(beforeDetails());
    await Promise.resolve();
    api.completed(completedDetails());
    expect(console.warn).toHaveBeenCalledWith('[SmartSync] [SchoolPackActionDetector] Unable to validate tab');
    expect(console.info).not.toHaveBeenCalled();
  });
});
