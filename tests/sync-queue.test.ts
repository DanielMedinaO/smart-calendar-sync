import { describe, expect, it, vi } from 'vitest';
import { rangeForCancellations, SYNC_QUEUE_ALARM, SYNC_QUEUE_KEY, SyncQueueService, type QueueOutcome, type SyncJob } from '../src/services/sync-queue.service';
import { createFakeArea } from './fixtures/fake-storage';

const context = 'a'.repeat(64);

function setup(now = 1_000_000) {
  const area = createFakeArea();
  const alarm = { create: vi.fn(async () => {}), clear: vi.fn(async () => true) };
  let time = now;
  return { area, alarm, now: () => time, advance: (amount: number) => { time += amount; } };
}

describe('persistent sync queue', () => {
  it('preserves cancellation targets across worker restarts and covers their month', async () => {
    const env = setup();
    const target = { eventId: 'b'.repeat(64), context, startMs: Date.parse('2027-02-20T12:00:00Z') };
    const queue = new SyncQueueService(env.area, env.alarm,
      async () => ({ value: 'later', disposition: 'retry' as const, code: 'NETWORK' }), env.now);
    await queue.enqueue(context, undefined, 0, [target]);
    const restarted = new SyncQueueService(env.area, env.alarm,
      async (job) => ({ value: job.cancellations, disposition: 'success' as const }), env.now);
    expect(env.area.data[SYNC_QUEUE_KEY]).toMatchObject([{ cancellations: [target], state: 'retry' }]);
    expect(rangeForCancellations([target], new Date('2026-12-07T12:00:00Z')))
      .toEqual({ from: '2026-12-01', to: '2027-03-01' });
    env.advance(60_000);
    await restarted.wake();
    expect(env.area.data[SYNC_QUEUE_KEY]).toEqual([]);
  });
  it('reports aggregate diagnostics without job IDs or contexts', async () => {
    const env = setup();
    await env.area.set({ [SYNC_QUEUE_KEY]: [
      { id: crypto.randomUUID(), context, state: 'retry', attempts: 1, nextAttemptAt: 1234, errorCode: 'NETWORK' },
      { id: crypto.randomUUID(), context: null, state: 'blocked', attempts: 1, nextAttemptAt: null, errorCode: 'NO_SMART_TAB' },
    ] });
    const queue = new SyncQueueService(env.area, env.alarm, vi.fn(), env.now);
    const summary = await queue.summary();
    expect(summary).toEqual({ counts: { pending: 0, processing: 0, retry: 1, blocked: 1, failed: 0 },
      nextRetry: 1234, errorCode: 'NO_SMART_TAB' });
    expect(JSON.stringify(summary)).not.toContain(context);
    expect(await queue.summary(null)).toMatchObject({ counts: { blocked: 1, retry: 0 }, errorCode: 'NO_SMART_TAB' });
    expect(await queue.summary(context)).toMatchObject({ counts: { blocked: 0, retry: 1 }, errorCode: 'NETWORK' });
  });
  it('persists and recovers an interrupted job in a new processor', async () => {
    const env = setup();
    const execute = vi.fn(async () => ({ value: 'done', disposition: 'success' as const }));
    const job: SyncJob = { id: crypto.randomUUID(), context, state: 'processing', attempts: 1, nextAttemptAt: null, errorCode: null };
    await env.area.set({ [SYNC_QUEUE_KEY]: [job] });
    const queue = new SyncQueueService(env.area, env.alarm, execute, env.now);
    await queue.recover();
    expect(env.area.data[SYNC_QUEUE_KEY]).toMatchObject([{ state: 'pending', attempts: 1 }]);
    expect(env.alarm.create).toHaveBeenCalledWith(SYNC_QUEUE_ALARM, { when: env.now() + 60_000 });
    await queue.process();
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ context, attempts: 2 }), undefined);
    expect(env.area.data[SYNC_QUEUE_KEY]).toEqual([]);
  });

  it('removes obsolete empty-schedule failures during recovery without discarding other jobs', async () => {
    const env = setup();
    const job = (errorCode: string, state: 'failed' | 'blocked' = 'failed'): SyncJob =>
      ({ id: crypto.randomUUID(), context, state, attempts: 1, nextAttemptAt: null, errorCode });
    const blocked = job('ACCOUNT_LINK_REQUIRED', 'blocked');
    const invalid = job('INCOMPLETE_CLASSES');
    const network = job('NETWORK');
    await env.area.set({ [SYNC_QUEUE_KEY]: [job('NO_CLASSES'), job('NO_FUTURE_CLASSES'), blocked, invalid, network] });
    const queue = new SyncQueueService(env.area, env.alarm, vi.fn(), env.now);
    await queue.recover();
    expect(env.area.data[SYNC_QUEUE_KEY]).toEqual([blocked, invalid, network]);
    await queue.recover();
    expect(env.area.data[SYNC_QUEUE_KEY]).toEqual([blocked, invalid, network]);
  });

  it('persists exponential backoff and honors Retry-After even when another request arrives', async () => {
    const env = setup();
    const execute = vi.fn()
      .mockResolvedValueOnce({ value: 'limited', disposition: 'retry', code: 'RATE_LIMIT', retryAfterMs: 180_000 })
      .mockResolvedValueOnce({ value: 'limited', disposition: 'retry', code: 'RATE_LIMIT' })
      .mockResolvedValueOnce({ value: 'done', disposition: 'success' });
    const queue = new SyncQueueService<string, boolean>(env.area, env.alarm, execute, env.now);
    expect((await queue.enqueue(context)).result).toBe('limited');
    expect(env.area.data[SYNC_QUEUE_KEY]).toMatchObject([{ state: 'retry', nextAttemptAt: env.now() + 180_000 }]);
    expect((await queue.enqueue(context, true)).result).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(1);
    env.advance(180_000);
    const restarted = new SyncQueueService<string, boolean>(env.area, env.alarm, execute, env.now);
    await restarted.wake();
    expect(env.area.data[SYNC_QUEUE_KEY]).toMatchObject([{ state: 'retry', attempts: 2, nextAttemptAt: env.now() + 120_000 }]);
    env.advance(120_000);
    await restarted.wake();
    expect(env.area.data[SYNC_QUEUE_KEY]).toEqual([]);
  });

  it('consolidates concurrent requests into one subsequent run without mixing contexts', async () => {
    const env = setup();
    let finish: ((value: { value: string; disposition: 'success' }) => void) | undefined;
    const execute = vi.fn<(job: SyncJob, action: boolean | undefined) => Promise<QueueOutcome<string>>>()
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue({ value: 'done', disposition: 'success' });
    const queue = new SyncQueueService<string, boolean>(env.area, env.alarm, execute, env.now);
    const first = queue.enqueue(context);
    await vi.waitFor(() => expect(finish).toBeDefined());
    const second = queue.enqueue(context);
    const third = queue.enqueue(context);
    const other = queue.enqueue('b'.repeat(64));
    await vi.waitFor(() => expect((env.area.data[SYNC_QUEUE_KEY] as SyncJob[]).length).toBe(3));
    finish!({ value: 'first', disposition: 'success' });
    await Promise.all([first, second, third, other]);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute.mock.calls.map(([job]) => job.context)).toEqual([context, context, 'b'.repeat(64)]);
  });

  it('does not let a concurrent request bypass a rate-limit delay', async () => {
    const env = setup();
    let finish: ((value: QueueOutcome<string>) => void) | undefined;
    const execute = vi.fn<(job: SyncJob, action: boolean | undefined) => Promise<QueueOutcome<string>>>()
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue({ value: 'done', disposition: 'success' });
    const queue = new SyncQueueService<string, boolean>(env.area, env.alarm, execute, env.now);
    const first = queue.enqueue(context);
    await vi.waitFor(() => expect(finish).toBeDefined());
    const second = queue.enqueue(context, true, 1);
    await vi.waitFor(() => expect((env.area.data[SYNC_QUEUE_KEY] as SyncJob[]).length).toBe(2));
    finish!({ value: 'limited', disposition: 'retry', code: 'RATE_LIMIT', retryAfterMs: 180_000 });
    await Promise.all([first, second]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(env.area.data[SYNC_QUEUE_KEY]).toMatchObject([
      { state: 'retry', nextAttemptAt: env.now() + 180_000 },
      { state: 'retry', nextAttemptAt: env.now() + 180_000 },
    ]);
    env.advance(180_000);
    await queue.wake();
    expect(execute.mock.calls[2]?.[1]).toBeUndefined();
  });

  it('rejects corrupt persisted queue data rather than silently discarding it', async () => {
    const env = setup();
    await env.area.set({ [SYNC_QUEUE_KEY]: [{ state: 'processing' }] });
    const queue = new SyncQueueService(env.area, env.alarm, vi.fn(), env.now);
    await expect(queue.recover()).rejects.toThrow('cola de sincronización almacenada es inválida');
  });

  it('stops retrying after six attempts and keeps a failed job', async () => {
    const env = setup();
    const execute = vi.fn(async () => ({ value: 'failed', disposition: 'retry' as const, code: 'NETWORK' }));
    const queue = new SyncQueueService(env.area, env.alarm, execute, env.now);
    await queue.enqueue(context);
    for (let attempt = 1; attempt < 6; attempt++) {
      env.advance(60_000 * 2 ** (attempt - 1));
      await queue.wake();
    }
    expect(execute).toHaveBeenCalledTimes(6);
    expect(env.area.data[SYNC_QUEUE_KEY]).toMatchObject([{ state: 'failed', attempts: 6, errorCode: 'NETWORK' }]);
    expect(env.alarm.clear).toHaveBeenCalledWith(SYNC_QUEUE_ALARM);
  });

  it('records an unexpected processor error without endlessly replaying it', async () => {
    const env = setup();
    const execute = vi.fn(async () => { throw new Error('storage unavailable'); });
    const queue = new SyncQueueService(env.area, env.alarm, execute, env.now);
    await expect(queue.enqueue(context)).rejects.toThrow('storage unavailable');
    expect(env.area.data[SYNC_QUEUE_KEY]).toMatchObject([{ state: 'failed', errorCode: 'UNEXPECTED_ERROR' }]);
    await queue.wake();
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
