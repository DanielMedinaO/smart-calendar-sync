import { describe, expect, it, vi } from 'vitest';
import type { SmartClassesResponse } from '../src/models/messages';
import {
  isSmartTabUrl,
  prioritizeSmartTabs,
  requestSmartClassesFromTabs,
  type TabsApi,
} from '../src/services/smart-tabs.service';

const ok: SmartClassesResponse = {
  success: true,
  classes: [],
  fetchedAt: '2026-12-05T15:00:00.000Z',
  skippedCount: 0,
};
const now = () => new Date('2026-12-05T15:00:00Z');

function api(tabs: { id: number; url: string; active?: boolean }[], send: TabsApi['sendMessage']): TabsApi {
  return { query: async () => tabs, sendMessage: send };
}

describe('isSmartTabUrl', () => {
  it('accepts only https on the exact SchoolPack host', () => {
    expect(isSmartTabUrl('https://schoolpack.smart.edu.co/idiomas/home.aspx')).toBe(true);
    expect(isSmartTabUrl('http://schoolpack.smart.edu.co/idiomas/')).toBe(false);
    expect(isSmartTabUrl('https://schoolpack.smart.edu.co.evil.com/idiomas/')).toBe(false);
    expect(isSmartTabUrl('https://evil.com/?https://schoolpack.smart.edu.co/')).toBe(false);
    expect(isSmartTabUrl(undefined)).toBe(false);
  });
});

describe('prioritizeSmartTabs', () => {
  it('puts active tabs first, then tabs under /idiomas/, ignoring foreign tabs', () => {
    const order = prioritizeSmartTabs([
      { id: 1, url: 'https://schoolpack.smart.edu.co/other' },
      { id: 2, url: 'https://schoolpack.smart.edu.co/idiomas/a' },
      { id: 3, url: 'https://schoolpack.smart.edu.co/idiomas/b', active: true },
      { id: 4, url: 'https://example.com/' },
    ]);
    expect(order).toEqual([3, 2, 1]);
  });
});

describe('requestSmartClassesFromTabs', () => {
  it('reports NO_SMART_TAB when none is open', async () => {
    const response = await requestSmartClassesFromTabs(api([], vi.fn()), now);
    expect(response).toMatchObject({ success: false, errorCode: 'NO_SMART_TAB' });
  });

  it('asks the main frame of the best tab', async () => {
    const send = vi.fn(async () => ok);
    const response = await requestSmartClassesFromTabs(
      api([{ id: 7, url: 'https://schoolpack.smart.edu.co/idiomas/', active: true }], send),
      now,
    );
    expect(response).toEqual(ok);
    expect(send).toHaveBeenCalledWith(7, { type: 'FETCH_SMART_CLASSES' }, { frameId: 0 });
  });

  it('falls through to another tab when the first has no content script', async () => {
    const send = vi.fn(async (tabId: number) => {
      if (tabId === 1) throw new Error('Could not establish connection. Receiving end does not exist.');
      return ok;
    });
    const response = await requestSmartClassesFromTabs(
      api(
        [
          { id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/', active: true },
          { id: 2, url: 'https://schoolpack.smart.edu.co/idiomas/x' },
        ],
        send,
      ),
      now,
    );
    expect(response.success).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('asks for a reload when no tab has a live content script', async () => {
    const send = vi.fn(async () => {
      throw new Error('Receiving end does not exist.');
    });
    const response = await requestSmartClassesFromTabs(
      api([{ id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/' }], send),
      now,
    );
    expect(response).toMatchObject({ success: false, errorCode: 'CONTENT_SCRIPT_UNAVAILABLE' });
  });

  it('asks for the main page when no SchoolPack tab can host the content script', async () => {
    const send = vi.fn(async () => {
      throw new Error('Receiving end does not exist.');
    });
    const response = await requestSmartClassesFromTabs(
      api([{ id: 1, url: 'https://schoolpack.smart.edu.co/login.aspx' }], send),
      now,
    );
    expect(response).toMatchObject({ success: false, errorCode: 'SMART_PAGE_REQUIRED' });
  });

  it('ignores malformed answers from a tab', async () => {
    const send = vi.fn(async () => ({ success: 'maybe' }));
    const response = await requestSmartClassesFromTabs(
      api([{ id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/' }], send),
      now,
    );
    expect(response).toMatchObject({ success: false, errorCode: 'CONTENT_SCRIPT_UNAVAILABLE' });
  });

  it('returns the typed failure reported by the content script', async () => {
    const failure: SmartClassesResponse = {
      success: false,
      errorCode: 'SESSION_EXPIRED',
      errorMessage: 'x',
      fetchedAt: ok.fetchedAt,
    };
    const response = await requestSmartClassesFromTabs(
      api([{ id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/' }], async () => failure),
      now,
    );
    expect(response).toEqual(failure);
  });
});
