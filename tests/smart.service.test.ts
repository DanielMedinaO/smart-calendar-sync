// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { SmartError } from '../src/models/smart-errors';
import {
  buildSchedulerUrl,
  fetchSmartClasses,
  fetchSmartClassesResponse,
} from '../src/services/smart.service';
import {
  CHALLENGE_HTML,
  EMPTY_XML,
  LOGIN_HTML,
  MALFORMED_XML,
  SINGLE_CLASS_XML,
  eventXml,
  wrap,
} from './fixtures/smart-xml';

const NOW = new Date('2026-12-05T10:00:00-05:00');
const now = () => NOW;

function respond(body: string, init: ResponseInit = {}): typeof fetch {
  return vi.fn(async () => new Response(body, { status: 200, ...init })) as unknown as typeof fetch;
}

async function errorCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return error instanceof SmartError ? error.code : 'NOT_SMART_ERROR';
  }
  return undefined;
}

describe('buildSchedulerUrl', () => {
  it('builds the query with URLSearchParams from a dynamic range', () => {
    const url = new URL(buildSchedulerUrl({ from: '2026-12-01', to: '2027-01-01' }));
    expect(url.origin + url.pathname).toBe(
      'https://schoolpack.smart.edu.co/idiomas/aschedulerrequesthandler.aspx',
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      timeshift: '300',
      callback: 'PRO688A',
      from: '2026-12-01',
      to: '2027-01-01',
    });
  });
});

describe('fetchSmartClasses', () => {
  it('requests the current month with same-origin credentials and returns the classes', async () => {
    const fetchFn = respond(SINGLE_CLASS_XML);
    const result = await fetchSmartClasses({ fetchFn, now });

    const [url, init] = vi.mocked(fetchFn).mock.calls[0] as [string, RequestInit];
    expect(new URL(url).searchParams.get('from')).toBe('2026-12-01');
    expect(new URL(url).searchParams.get('to')).toBe('2027-01-01');
    expect(init.credentials).toBe('same-origin');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(result.success).toBe(true);
    expect(result.classes).toHaveLength(1);
    expect(result.fetchedAt).toBe(NOW.toISOString());
    expect(result.queryRange).toEqual({ from: '2026-12-01', to: '2027-01-01' });
    expect(result.cancellationEvidence).toBe(true);
  });

  it('rolls the range over from December to January', async () => {
    const fetchFn = respond(EMPTY_XML);
    await fetchSmartClasses({ fetchFn, now: () => new Date('2026-12-31T20:00:00-05:00') });
    const [url] = vi.mocked(fetchFn).mock.calls[0] as [string];
    expect(new URL(url).searchParams.get('to')).toBe('2027-01-01');

    await fetchSmartClasses({ fetchFn, now: () => new Date('2027-01-01T00:30:00-05:00') });
    const [next] = vi.mocked(fetchFn).mock.calls[1] as [string];
    expect(new URL(next).searchParams.get('from')).toBe('2027-01-01');
    expect(new URL(next).searchParams.get('to')).toBe('2027-02-01');
  });

  it('discards events outside the requested range', async () => {
    const xml = wrap(
      eventXml({ id: 'before', start: '2026-11-30T18:00:00', end: '2026-11-30T19:30:00' }),
      eventXml({ id: 'inside', start: '2026-12-07T18:00:00', end: '2026-12-07T19:30:00' }),
      eventXml({ id: 'after', start: '2027-01-05T18:00:00', end: '2027-01-05T19:30:00' }),
    );
    const result = await fetchSmartClasses({ fetchFn: respond(xml), now });
    expect(result.classes.map((c) => c.id)).toEqual(['inside']);
  });

  it('accepts a valid empty document as an empty list', async () => {
    const result = await fetchSmartClasses({ fetchFn: respond(EMPTY_XML), now });
    expect(result.classes).toEqual([]);
  });

  it('reports the login HTML as an expired session', async () => {
    expect(await errorCode(fetchSmartClasses({ fetchFn: respond(LOGIN_HTML), now }))).toBe(
      'SESSION_EXPIRED',
    );
  });

  it('reports a Cloudflare challenge page', async () => {
    expect(await errorCode(fetchSmartClasses({ fetchFn: respond(CHALLENGE_HTML), now }))).toBe(
      'SECURITY_CHALLENGE',
    );
    const blocked = respond(CHALLENGE_HTML, { status: 403 });
    expect(await errorCode(fetchSmartClasses({ fetchFn: blocked, now }))).toBe('SECURITY_CHALLENGE');
    const mitigated = respond('', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
    expect(await errorCode(fetchSmartClasses({ fetchFn: mitigated, now }))).toBe('SECURITY_CHALLENGE');
  });

  it('rejects malformed and empty bodies', async () => {
    expect(await errorCode(fetchSmartClasses({ fetchFn: respond(MALFORMED_XML), now }))).toBe('INVALID_XML');
    expect(await errorCode(fetchSmartClasses({ fetchFn: respond('  '), now }))).toBe('INVALID_XML');
  });

  it('maps HTTP errors', async () => {
    expect(await errorCode(fetchSmartClasses({ fetchFn: respond('', { status: 500 }), now }))).toBe(
      'HTTP_ERROR',
    );
    expect(await errorCode(fetchSmartClasses({ fetchFn: respond('', { status: 401 }), now }))).toBe(
      'SESSION_EXPIRED',
    );
  });

  it('flags redirects', async () => {
    const redirected = vi.fn(async () => {
      const response = new Response(SINGLE_CLASS_XML, { status: 200 });
      Object.defineProperty(response, 'redirected', { value: true });
      return response;
    }) as unknown as typeof fetch;
    expect(await errorCode(fetchSmartClasses({ fetchFn: redirected, now }))).toBe('UNEXPECTED_REDIRECT');

    const elsewhere = vi.fn(async () => {
      const response = new Response(SINGLE_CLASS_XML, { status: 200 });
      Object.defineProperty(response, 'url', { value: 'https://schoolpack.smart.edu.co/idiomas/login.aspx' });
      return response;
    }) as unknown as typeof fetch;
    expect(await errorCode(fetchSmartClasses({ fetchFn: elsewhere, now }))).toBe('UNEXPECTED_REDIRECT');
  });

  it('maps connection failures to NETWORK_ERROR', async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    expect(await errorCode(fetchSmartClasses({ fetchFn, now }))).toBe('NETWORK_ERROR');
  });

  it('aborts after the timeout and reports TIMEOUT', async () => {
    const fetchFn = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    ) as unknown as typeof fetch;
    expect(await errorCode(fetchSmartClasses({ fetchFn, now, timeoutMs: 10 }))).toBe('TIMEOUT');
  });
});

describe('fetchSmartClassesResponse', () => {
  it('turns failures into a typed response instead of throwing', async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    const response = await fetchSmartClassesResponse({ fetchFn, now });
    expect(response).toMatchObject({ success: false, errorCode: 'NETWORK_ERROR', fetchedAt: NOW.toISOString() });
  });

  it('returns the success payload', async () => {
    const response = await fetchSmartClassesResponse({ fetchFn: respond(SINGLE_CLASS_XML), now });
    expect(response.success).toBe(true);
  });
});
