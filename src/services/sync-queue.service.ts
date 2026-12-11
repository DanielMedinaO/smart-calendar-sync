import { canonicalStorageValue, type StorageArea } from './storage.service';
import { STORAGE_KEY_SYNC_QUEUE } from '../models/storage.model';
import { getCurrentMonthRange, type DateRange } from '../utils/date';

export const SYNC_QUEUE_KEY = STORAGE_KEY_SYNC_QUEUE;
export const SYNC_QUEUE_ALARM = 'sync-queue';
export const SYNC_QUEUE_WATCHDOG_ALARM = 'sync-queue-watchdog';
const MAX_ATTEMPTS = 6;
const BASE_DELAY_MS = 60_000;
const MAX_DELAY_MS = 6 * 60 * 60_000;

export type SyncJobState = 'pending' | 'processing' | 'retry' | 'blocked' | 'failed';
export interface CancellationJob {
  eventId: string;
  startMs: number;
  context: string;
}

export function rangeForCancellations(cancellations: CancellationJob[], now = new Date()): DateRange {
  const current = getCurrentMonthRange(now);
  for (const item of cancellations) {
    const range = getCurrentMonthRange(new Date(item.startMs));
    if (range.from < current.from) current.from = range.from;
    if (range.to > current.to) current.to = range.to;
  }
  return current;
}

export function isCancellationJob(value: unknown): value is CancellationJob {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  return typeof item.eventId === 'string' && /^[a-f0-9]{64}$/.test(item.eventId) &&
    typeof item.startMs === 'number' && Number.isSafeInteger(item.startMs) && Number.isFinite(new Date(item.startMs).getTime()) &&
    typeof item.context === 'string' && /^[a-f0-9]{64}$/.test(item.context);
}
export interface SyncJob {
  id: string;
  context: string | null;
  state: SyncJobState;
  attempts: number;
  nextAttemptAt: number | null;
  errorCode: string | null;
  cancellations?: CancellationJob[];
}

export interface QueueOutcome<T> {
  value: T;
  disposition: 'success' | 'retry' | 'blocked' | 'failed';
  code?: string;
  retryAfterMs?: number;
  context?: string;
}

export interface QueueAlarm {
  create(name: string, info: { when: number }): Promise<void> | void;
  clear(name: string): Promise<boolean>;
}

function isJob(value: unknown): value is SyncJob {
  if (typeof value !== 'object' || value === null) return false;
  const job = value as Record<string, unknown>;
  return typeof job.id === 'string' && /^[a-f0-9-]{36}$/.test(job.id) &&
    (job.context === null || (typeof job.context === 'string' && /^[a-f0-9]{64}$/.test(job.context))) &&
    ['pending', 'processing', 'retry', 'blocked', 'failed'].includes(String(job.state)) &&
    typeof job.attempts === 'number' && Number.isSafeInteger(job.attempts) && job.attempts >= 0 &&
    (job.state === 'retry'
      ? typeof job.nextAttemptAt === 'number' && Number.isFinite(job.nextAttemptAt)
      : job.nextAttemptAt === null) &&
    (job.errorCode === null || (typeof job.errorCode === 'string' && /^[A-Z0-9_]{1,80}$/.test(job.errorCode))) &&
    (job.cancellations === undefined || (Array.isArray(job.cancellations) &&
      job.cancellations.length <= 128 && job.cancellations.every(isCancellationJob)));
}

/**
 * One service-worker-owned processor. Only opaque link contexts and fixed error codes
 * are persisted; confirmations and executable callbacks never survive a restart.
 */
export class SyncQueueService<T, A> {
  readonly #storage: StorageArea;
  readonly #alarm: QueueAlarm;
  readonly #execute: (job: SyncJob, action: A | undefined) => Promise<QueueOutcome<T>>;
  readonly #now: () => number;
  #serial: Promise<unknown> = Promise.resolve();
  #draining: Promise<void> | undefined;
  #actions = new Map<string, { value: A; priority: number }>();
  #results = new Map<string, T>();
  #waiting = new Map<string, number>();

  constructor(storage: StorageArea, alarm: QueueAlarm,
    execute: (job: SyncJob, action: A | undefined) => Promise<QueueOutcome<T>>,
    now: () => number = Date.now) {
    this.#storage = storage;
    this.#alarm = alarm;
    this.#execute = execute;
    this.#now = now;
  }

  #transaction<R>(operation: () => Promise<R>): Promise<R> {
    const result = this.#serial.then(operation, operation);
    this.#serial = result.catch(() => undefined);
    return result;
  }

  async #read(): Promise<SyncJob[]> {
    const value = (await this.#storage.get(SYNC_QUEUE_KEY))[SYNC_QUEUE_KEY];
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every(isJob) ||
        new Set(value.map((job) => job.id)).size !== value.length) throw new Error('La cola de sincronización almacenada es inválida.');
    return value;
  }

  async #write(jobs: SyncJob[]): Promise<void> {
    await this.#storage.set({ [SYNC_QUEUE_KEY]: jobs });
    const saved = await this.#read();
    if (canonicalStorageValue(saved) !== canonicalStorageValue(jobs)) throw new Error('No se pudo verificar la cola de sincronización.');
  }

  async #schedule(jobs: SyncJob[]): Promise<void> {
    const times = jobs.flatMap((job) => job.state === 'pending' || job.state === 'processing'
      ? [this.#now() + BASE_DELAY_MS]
      : job.state === 'retry' && job.nextAttemptAt !== null ? [job.nextAttemptAt] : []);
    if (times.length) await this.#alarm.create(SYNC_QUEUE_ALARM, { when: Math.max(this.#now() + 1000, Math.min(...times)) });
    else await this.#alarm.clear(SYNC_QUEUE_ALARM);
  }

  async enqueue(context: string | null, action?: A, priority = 0, cancellations: CancellationJob[] = []): Promise<{ id: string; result: T | undefined }> {
    const id = await this.#transaction(async () => {
      const jobs = await this.#read();
      // Requests arriving while a job runs must produce one subsequent run.
      let job = jobs.find((item) => item.context === context && (item.state === 'pending' || item.state === 'retry'));
      if (!job) {
        job = { id: crypto.randomUUID(), context, state: 'pending', attempts: 0, nextAttemptAt: null, errorCode: null };
        jobs.push(job);
      } else if (job.state !== 'retry' || job.nextAttemptAt === null || job.nextAttemptAt <= this.#now()) {
        job.state = 'pending';
        job.nextAttemptAt = null;
        job.errorCode = null;
      }
      const retained = jobs.filter((item) => item.context === context && item.id !== job.id &&
        (item.state === 'blocked' || item.state === 'failed')).flatMap((item) => item.cancellations ?? []);
      const combined = [...(job.cancellations ?? []), ...retained, ...cancellations];
      if (combined.length) {
        job.cancellations = combined.filter((item, index) =>
          combined.findIndex((other) => other.eventId === item.eventId && other.context === item.context) === index);
        if (job.cancellations.length > 128) throw new Error('Demasiadas cancelaciones pendientes.');
      }
      // Superseded terminal entries are retained only until a new explicit request.
      const kept = jobs.filter((item) => item.id === job.id || item.context !== context ||
        (item.state !== 'blocked' && item.state !== 'failed'));
      await this.#write(kept);
      await this.#schedule(kept);
      if (action !== undefined && job.state === 'pending') {
        const existing = this.#actions.get(job.id);
        if (!existing || priority >= existing.priority) this.#actions.set(job.id, { value: action, priority });
      }
      this.#waiting.set(job.id, (this.#waiting.get(job.id) ?? 0) + 1);
      return job.id;
    });
    try {
      await this.process();
      // An enqueue can race the final empty scan of an already running drain.
      if (!this.#results.has(id)) await this.process();
      return { id, result: this.#results.get(id) };
    } finally {
      const count = (this.#waiting.get(id) ?? 1) - 1;
      if (count === 0) {
        this.#waiting.delete(id);
        this.#results.delete(id);
      } else this.#waiting.set(id, count);
    }
  }

  /** Reclaims interrupted jobs once at worker startup, not during an active run. */
  async recover(): Promise<void> {
    await this.#transaction(async () => {
      // Older versions incorrectly persisted empty schedules as permanent failures.
      const jobs = (await this.#read()).filter((job) =>
        job.state !== 'failed' || (job.errorCode !== 'NO_CLASSES' && job.errorCode !== 'NO_FUTURE_CLASSES'));
      for (const job of jobs) {
        if (job.state === 'processing') {
          job.state = job.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
          if (job.state === 'failed') job.errorCode = 'INTERRUPTED';
        }
      }
      await this.#write(jobs);
      await this.#schedule(jobs);
    });
  }

  process(): Promise<void> {
    if (this.#draining) return this.#draining;
    const running = this.#run();
    this.#draining = running;
    void running.finally(() => { if (this.#draining === running) this.#draining = undefined; }).catch(() => undefined);
    return running;
  }

  async wake(): Promise<void> {
    if (this.#draining) return this.#draining;
    await this.recover();
    await this.process();
  }

  get busy(): boolean { return this.#draining !== undefined; }

  async summary(context?: string | null): Promise<{ counts: Record<SyncJobState, number>; nextRetry: number | null; errorCode: string | null }> {
    return this.#transaction(async () => {
      const all = await this.#read();
      const jobs = context === undefined ? all : all.filter((job) => job.context === context);
      const counts: Record<SyncJobState, number> = { pending: 0, processing: 0, retry: 0, blocked: 0, failed: 0 };
      for (const job of jobs) counts[job.state]++;
      const retries = jobs.flatMap((job) => job.nextAttemptAt === null ? [] : [job.nextAttemptAt]);
      return { counts, nextRetry: retries.length ? Math.min(...retries) : null,
        errorCode: [...jobs].reverse().find((job) => job.errorCode)?.errorCode ?? null };
    });
  }

  async stateFor(context: string | null): Promise<SyncJobState | null> {
    return this.#transaction(async () => {
      const jobs = (await this.#read()).filter((job) => job.context === context);
      return (['processing', 'retry', 'pending', 'blocked', 'failed'] as const)
        .find((state) => jobs.some((job) => job.state === state)) ?? null;
    });
  }

  async cancelWaiting(): Promise<void> {
    await this.#transaction(async () => {
      const jobs = (await this.#read()).filter((job) => job.state === 'processing');
      const retained = new Set(jobs.map((job) => job.id));
      for (const id of this.#actions.keys()) if (!retained.has(id)) this.#actions.delete(id);
      await this.#write(jobs);
      await this.#schedule(jobs);
    });
  }

  async #run(): Promise<void> {
    while (true) {
      const job = await this.#transaction(async () => {
        const jobs = await this.#read();
        const next = jobs.find((item) => item.state === 'pending' ||
          (item.state === 'retry' && item.nextAttemptAt !== null && item.nextAttemptAt <= this.#now()));
        if (!next) {
          await this.#schedule(jobs);
          return undefined;
        }
        next.state = 'processing';
        next.nextAttemptAt = null;
        next.attempts++;
        await this.#write(jobs);
        await this.#schedule(jobs);
        return { ...next };
      });
      if (!job) return;
      const action = this.#actions.get(job.id)?.value;
      this.#actions.delete(job.id);
      let outcome: QueueOutcome<T>;
      try {
        outcome = await this.#execute(job, action);
      } catch (error) {
        await this.#transaction(async () => {
          const jobs = await this.#read();
          const current = jobs.find((item) => item.id === job.id);
          if (!current) throw new Error('El trabajo de sincronización desapareció durante su procesamiento.');
          current.state = 'failed';
          current.errorCode = 'UNEXPECTED_ERROR';
          await this.#write(jobs);
          await this.#schedule(jobs);
        });
        throw error;
      }
      if (this.#waiting.has(job.id)) this.#results.set(job.id, outcome.value);
      await this.#transaction(async () => {
        const jobs = await this.#read();
        const current = jobs.find((item) => item.id === job.id);
        if (!current) throw new Error('El trabajo de sincronización desapareció durante su procesamiento.');
        if (outcome.context !== undefined && current.context === null) current.context = outcome.context;
        if (outcome.disposition === 'success') {
          jobs.splice(jobs.indexOf(current), 1);
          for (let index = jobs.length - 1; index >= 0; index--) {
            const previous = jobs[index]!;
            if (previous.context === current.context && (previous.state === 'blocked' || previous.state === 'failed')) {
              jobs.splice(index, 1);
            }
          }
        } else {
          current.errorCode = outcome.code ?? 'SYNC_ERROR';
          if (outcome.disposition === 'retry' && current.attempts < MAX_ATTEMPTS) {
            current.state = 'retry';
            const delay = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (current.attempts - 1));
            current.nextAttemptAt = this.#now() + Math.max(delay, outcome.retryAfterMs ?? 0);
            for (const other of jobs) {
              if (other.id !== current.id && other.context === current.context &&
                  (other.state === 'pending' || other.state === 'retry')) {
                other.state = 'retry';
                other.nextAttemptAt = Math.max(other.nextAttemptAt ?? 0, current.nextAttemptAt);
                this.#actions.delete(other.id);
              }
            }
          } else {
            current.state = outcome.disposition === 'retry' ? 'failed' : outcome.disposition;
          }
        }
        await this.#write(jobs);
        await this.#schedule(jobs);
      });
    }
  }
}
