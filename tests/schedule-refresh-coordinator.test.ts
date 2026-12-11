import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScheduleRefreshCoordinator } from '../src/background/schedule-refresh-coordinator';
import { createFakeArea } from './fixtures/fake-storage';

const context = { fingerprint: 'a'.repeat(64), documentToken: '11111111-1111-4111-8111-111111111111' };

function setup(refresh: ConstructorParameters<typeof ScheduleRefreshCoordinator>[2]) {
  const area = createFakeArea();
  vi.stubGlobal('chrome', { alarms: { create: vi.fn(async () => {}), clear: vi.fn(async () => true) } });
  const create = () => new ScheduleRefreshCoordinator(area, chrome.alarms, refresh);
  return { area, create, coordinator: create() };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('schedule refresh coordinator', () => {
  it('debounces consecutive invalidations and retains only opaque context', async () => {
    const refresh = vi.fn(async () => 'success' as const);
    const { coordinator, area } = setup(refresh);
    await coordinator.invalidate(1, context);
    await vi.advanceTimersByTimeAsync(500);
    await coordinator.invalidate(1, context);
    await vi.advanceTimersByTimeAsync(999);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledOnce();
    expect(area.data.schoolpackScheduleInvalidations).toEqual([]);
  });

  it('retains a new action received during a recovery', async () => {
    let release: (() => void) | undefined;
    const refresh = vi.fn()
      .mockImplementationOnce(() => new Promise<'success'>((resolve) => { release = () => resolve('success'); }))
      .mockResolvedValue('success');
    const { coordinator } = setup(refresh);
    await coordinator.invalidate(1, context);
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(1);
    await coordinator.invalidate(1, context);
    release!();
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('recovers persisted pending work after the service worker restarts', async () => {
    const refresh = vi.fn(async () => 'success' as const);
    const { coordinator, create } = setup(refresh);
    await coordinator.invalidate(1, context);
    vi.clearAllTimers();
    await create().recover();
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('keeps blocked work pending until a compatible context is ready', async () => {
    const refresh = vi.fn().mockResolvedValueOnce('blocked').mockResolvedValue('success');
    const { coordinator } = setup(refresh);
    await coordinator.invalidate(1, context);
    await vi.advanceTimersByTimeAsync(1000);
    await coordinator.ready(1, { ...context, fingerprint: 'b'.repeat(64) });
    await vi.advanceTimersByTimeAsync(5000);
    expect(refresh).toHaveBeenCalledTimes(1);
    await coordinator.ready(1, context);
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('does not lose a readiness signal arriving during a blocked recovery', async () => {
    let release: (() => void) | undefined;
    const refresh = vi.fn()
      .mockImplementationOnce(() => new Promise<'blocked'>((resolve) => { release = () => resolve('blocked'); }))
      .mockResolvedValue('success');
    const { coordinator } = setup(refresh);
    await coordinator.invalidate(1, context);
    await vi.advanceTimersByTimeAsync(1000);
    await coordinator.ready(1, context);
    release!();
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('retries once at a known fetch-lease expiry', async () => {
    const refresh = vi.fn().mockResolvedValueOnce({ retryAt: 160_000 }).mockResolvedValue('success');
    const { coordinator } = setup(refresh);
    await coordinator.invalidate(1, context);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('only wakes a queue-blocked recovery when the queue becomes idle', async () => {
    const refresh = vi.fn().mockResolvedValueOnce('busy').mockResolvedValue('success');
    const { coordinator } = setup(refresh);
    await coordinator.invalidate(1, context);
    await vi.advanceTimersByTimeAsync(1000);
    await coordinator.ready(1, context, 'queue');
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('does not retry a failed recovery just because the queue changes', async () => {
    const refresh = vi.fn().mockResolvedValueOnce('failed').mockResolvedValue('success');
    const { coordinator } = setup(refresh);
    await coordinator.invalidate(1, context);
    await vi.advanceTimersByTimeAsync(1000);
    await coordinator.ready(1, context, 'queue');
    await vi.advanceTimersByTimeAsync(5000);
    expect(refresh).toHaveBeenCalledTimes(1);
    await coordinator.ready(1, context);
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('removes pending invalidations when local data is cleared', async () => {
    const refresh = vi.fn(async () => 'success' as const);
    const { coordinator, area } = setup(refresh);
    await coordinator.invalidate(1, context);
    await coordinator.holdUnverified(1, 'BOOKING', crypto.randomUUID());
    await coordinator.clear();
    await vi.advanceTimersByTimeAsync(5000);
    expect(area.data.schoolpackScheduleInvalidations).toBeUndefined();
    expect(area.data.schoolpackUnverifiedInvalidations).toBeUndefined();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('retains unidentified observations without assigning them to another student', async () => {
    const refresh = vi.fn(async () => 'success' as const);
    const { coordinator, area, create } = setup(refresh);
    await coordinator.holdUnverified(1, 'CANCELLATION', crypto.randomUUID());
    await create().recover();
    await coordinator.ready(1, context);
    await vi.advanceTimersByTimeAsync(5000);
    expect(area.data.schoolpackUnverifiedInvalidations).toMatchObject([{ tabId: 1, action: 'CANCELLATION' }]);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('keeps an unverified request bound to its original main document', async () => {
    const refresh = vi.fn().mockResolvedValueOnce('blocked').mockResolvedValue('success');
    const { coordinator } = setup(refresh);
    await coordinator.invalidate(1, context, true);
    await vi.advanceTimersByTimeAsync(1000);
    await coordinator.ready(1, { ...context, documentToken: '22222222-2222-4222-8222-222222222222' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(refresh).toHaveBeenCalledTimes(1);
    await coordinator.ready(1, context);
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('limits ambiguous signals from a recovery to one verification and retains the remainder', async () => {
    let coordinator: ScheduleRefreshCoordinator;
    const refresh = vi.fn(async () => {
      await coordinator.ambiguous(1, context);
      return 'success' as const;
    });
    ({ coordinator } = setup(refresh));
    await coordinator.invalidate(1, context);
    await vi.advanceTimersByTimeAsync(5000);
    expect(refresh).toHaveBeenCalledTimes(2);
    await coordinator.ready(1, context);
    await vi.advanceTimersByTimeAsync(5000);
    expect(refresh).toHaveBeenCalledTimes(2);
    await coordinator.invalidate(1, context);
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(3);
  });
});
