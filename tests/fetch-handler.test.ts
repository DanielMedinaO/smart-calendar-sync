import { describe, expect, it, vi } from 'vitest';
import { createFetchHandler } from '../src/content/fetch-handler';
import type { SmartClassesResponse } from '../src/models/messages';
import { SmartError } from '../src/models/smart-errors';

const NOW = new Date('2026-12-05T15:00:00Z');
const emptySuccess: SmartClassesResponse = {
  success: true,
  classes: [],
  fetchedAt: NOW.toISOString(),
  skippedCount: 0,
};

describe('createFetchHandler', () => {
  it('reports an initialization failure as an error and never queries SMART', async () => {
    const fetchClasses = vi.fn(async () => emptySuccess);
    const handler = createFetchHandler({
      initializer: {
        run: async () => {
          throw new SmartError('SCHEDULE_INITIALIZATION_TIMEOUT', 'timeout');
        },
      },
      fetchClasses,
      now: () => NOW,
    });

    expect(await handler()).toEqual({
      success: false,
      errorCode: 'SCHEDULE_INITIALIZATION_TIMEOUT',
      errorMessage: 'timeout',
      fetchedAt: NOW.toISOString(),
    });
    expect(fetchClasses).not.toHaveBeenCalled();
  });

  it('returns a genuine empty list only when initialization and query both succeeded', async () => {
    const handler = createFetchHandler({
      initializer: { run: (task) => task() },
      fetchClasses: async () => emptySuccess,
    });
    expect(await handler()).toEqual(emptySuccess);
  });

  it('keeps query failures (e.g. expired session) as typed errors', async () => {
    const failure: SmartClassesResponse = {
      success: false,
      errorCode: 'SESSION_EXPIRED',
      errorMessage: 'x',
      fetchedAt: NOW.toISOString(),
    };
    const handler = createFetchHandler({
      initializer: { run: (task) => task() },
      fetchClasses: async () => failure,
    });
    expect(await handler()).toEqual(failure);
  });

  it('turns unexpected errors into UNKNOWN and forwards progress notifications', async () => {
    const notify = vi.fn();
    const handler = createFetchHandler({
      initializer: {
        run: async (_task, options) => {
          options?.onStatus?.('INITIALIZING_SCHEDULE');
          throw new Error('boom');
        },
      },
      fetchClasses: async () => emptySuccess,
      notify,
      now: () => NOW,
    });
    expect(await handler()).toMatchObject({ success: false, errorCode: 'UNKNOWN' });
    expect(notify).toHaveBeenCalledWith('INITIALIZING_SCHEDULE');
  });
});
