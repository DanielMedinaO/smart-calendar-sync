import { afterEach, describe, expect, it, vi } from 'vitest';
import { SchoolPackActionCorrelation } from '../src/background/schoolpack-action-correlation';
import type { SchoolPackActionIntentMessage } from '../src/models/messages';
import type { ObservedSchoolPackAction } from '../src/background/schoolpack-action-detector';

const intent = (action: SchoolPackActionIntentMessage['action'], timeStamp = 1000): SchoolPackActionIntentMessage =>
  ({ type: 'SCHOOLPACK_ACTION_INTENT', action, timeStamp });
const request = (action: ObservedSchoolPackAction['action'], timeStamp = 1100, tabId = 1): ObservedSchoolPackAction =>
  ({ action, timeStamp, tabId, frameId: 3 });
const context = (fingerprint: string) => ({ fingerprint, documentToken: 'document-a' });

afterEach(() => vi.restoreAllMocks());

describe('SchoolPack action correlation', () => {
  it.each([
    ['BOOKING', 'POSSIBLE_BOOKING'],
    ['CANCELLATION', 'CANCELLATION'],
  ] as const)('matches %s regardless of message delivery order', async (action, observed) => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    const correlation = new SchoolPackActionCorrelation(async () => context('fingerprint'), () => 1200);
    await correlation.completed(request(observed));
    await correlation.intent(1, intent(action), 2, 'iframe-document', context('fingerprint'));
    expect(log).toHaveBeenCalledWith(`[SchoolPackActionDetector] SCHOOLPACK_ACTION_DETECTED action=${action}`);
  });

  it('does not confirm a rejected cancellation, REFRESH, or a request before the click', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    const correlation = new SchoolPackActionCorrelation(async () => context('fingerprint'), () => 1200);
    await correlation.intent(1, intent('CANCELLATION'), 2, 'iframe-document', context('fingerprint'));
    await correlation.completed(request('REFRESH'));
    await correlation.completed(request('CANCELLATION', 900));
    expect(log).not.toHaveBeenCalled();
  });

  it.each([true, false])('passes the cancellation target through correlation (request first: %s)', async (requestFirst) => {
    const matched = vi.fn(async () => {});
    const correlation = new SchoolPackActionCorrelation(async () => context('student'), () => 1200, matched);
    const target = { level: 'inga1', classNumber: '78', startMs: 42 };
    const complete = () => correlation.completed({ ...request('CANCELLATION'), cancellationTarget: target });
    const click = () => correlation.intent(1, intent('CANCELLATION'), 2, 'iframe-document', context('student'));
    if (requestFirst) { await complete(); await click(); } else { await click(); await complete(); }
    expect(matched).toHaveBeenCalledWith(1, context('student'), target);
    expect(matched).toHaveBeenCalledOnce();
  });

  it('handles a verified cancellation request even if the click signal is unavailable', async () => {
    const matched = vi.fn(async () => {});
    const correlation = new SchoolPackActionCorrelation(async () => context('student'), () => 1200, matched);
    const target = { level: 'inga1', classNumber: '78', startMs: 42 };
    await correlation.completed({ ...request('CANCELLATION'), cancellationTarget: target });
    expect(matched).toHaveBeenCalledOnce();
    expect(matched).toHaveBeenCalledWith(1, context('student'), target);
  });

  it.each([true, false])('retains the cancellation target when context is unavailable (request first: %s)', async (requestFirst) => {
    let available = false;
    const pending = vi.fn(async (_tabId: number, _action: string, _anchor?: { fingerprint: string; documentToken: string }, _id?: string) => {});
    const correlation = new SchoolPackActionCorrelation(async () => available ? context('student') : null, () => 1200,
      async () => {}, async () => {}, pending);
    const target = { level: 'inga1', classNumber: '78', startMs: 42 };
    const complete = () => correlation.completed({ ...request('CANCELLATION'), cancellationTarget: target });
    const click = () => correlation.intent(1, intent('CANCELLATION'), 2, 'iframe-document', context('student'));
    if (requestFirst) {
      await complete();
      const id = pending.mock.calls[0]![3];
      available = true;
      await click();
      expect(pending).toHaveBeenLastCalledWith(1, 'CANCELLATION', context('student'), id, target);
    } else {
      await click();
      await complete();
      expect(pending).toHaveBeenLastCalledWith(1, 'CANCELLATION', context('student'), undefined, target);
    }
  });

  it('does not combine different tabs, students, or expired signals', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    let fingerprint: string | null = 'student-a';
    const correlation = new SchoolPackActionCorrelation(async () => fingerprint ? context(fingerprint) : null, () => 1200);
    await correlation.intent(1, intent('BOOKING'), 2, 'iframe-document', context('student-a'));
    await correlation.completed(request('POSSIBLE_BOOKING', 1100, 2));
    fingerprint = 'student-b';
    await correlation.completed(request('POSSIBLE_BOOKING'));
    fingerprint = null;
    await correlation.completed(request('POSSIBLE_BOOKING'));
    await correlation.intent(1, intent('BOOKING', -40_000), 2, 'iframe-document', context('student-a'));
    expect(log).not.toHaveBeenCalled();
  });

  it('does not correlate after replacement of the main document', async () => {
    const matched = vi.fn(async () => {});
    let documentToken = 'document-a';
    const correlation = new SchoolPackActionCorrelation(async () => ({ fingerprint: 'student', documentToken }), () => 1200, matched);
    await correlation.intent(1, intent('BOOKING'), 2, 'closed-iframe', context('student'));
    documentToken = 'document-b';
    await correlation.completed(request('POSSIBLE_BOOKING'));
    expect(matched).not.toHaveBeenCalled();
  });

  it('rejects an intent whose student changed before the background verified it', async () => {
    const matched = vi.fn(async () => {});
    const correlation = new SchoolPackActionCorrelation(async () => context('student-b'), () => 1200, matched);
    await correlation.completed(request('POSSIBLE_BOOKING'));
    await correlation.intent(1, intent('BOOKING'), 2, 'iframe-document', context('student-a'));
    expect(matched).not.toHaveBeenCalled();
  });

  it('retains a completed but unauthenticated action without treating it as confirmed', async () => {
    const matched = vi.fn(async () => {});
    const unverified = vi.fn(async () => {});
    const correlation = new SchoolPackActionCorrelation(async () => null, () => 1200, matched, async () => {}, unverified);
    await correlation.intent(1, intent('CANCELLATION'), 2, 'iframe-document', context('student'));
    expect(unverified).not.toHaveBeenCalled();
    await correlation.completed(request('CANCELLATION'));
    expect(unverified).toHaveBeenCalledWith(1, 'CANCELLATION', context('student'), undefined);
    expect(matched).not.toHaveBeenCalled();
  });

  it('retains the original authenticated anchor when the content script becomes unavailable', async () => {
    let available = true;
    const pending = vi.fn(async (_tabId: number, _action: string, _anchor?: { fingerprint: string; documentToken: string }, _id?: string) => {});
    const anchor = context('student');
    const correlation = new SchoolPackActionCorrelation(async () => available ? anchor : null, () => 1200,
      async () => {}, async () => {}, pending);
    await correlation.intent(1, intent('BOOKING'), 2, 'iframe-document', anchor);
    available = false;
    await correlation.completed(request('POSSIBLE_BOOKING'));
    expect(pending).toHaveBeenCalledWith(1, 'BOOKING', anchor, undefined);
  });

  it('associates an unidentified request when its anchored intent arrives later', async () => {
    let available = false;
    const pending = vi.fn(async (_tabId: number, _action: string, _anchor?: { fingerprint: string; documentToken: string }, _id?: string) => {});
    const anchor = context('student');
    const correlation = new SchoolPackActionCorrelation(async () => available ? anchor : null, () => 1200,
      async () => {}, async () => {}, pending);
    await correlation.completed(request('POSSIBLE_BOOKING'));
    const id = pending.mock.calls[0]![3];
    expect(id).toEqual(expect.any(String));
    available = true;
    await correlation.intent(1, intent('BOOKING'), 2, 'iframe-document', anchor);
    expect(pending).toHaveBeenLastCalledWith(1, 'BOOKING', anchor, id);
  });
});
