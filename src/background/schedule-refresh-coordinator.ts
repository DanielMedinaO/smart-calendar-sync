import { logger } from '../utils/logger';
import type { SchoolPackAction, SchoolPackActionContext } from '../models/messages';
import { canonicalStorageValue, type StorageArea } from '../services/storage.service';
import { isCancellationJob, type CancellationJob } from '../services/sync-queue.service';

const KEY = 'schoolpackScheduleInvalidations';
const UNVERIFIED_KEY = 'schoolpackUnverifiedInvalidations';
export const SCHEDULE_REFRESH_ALARM = 'schoolpack-schedule-refresh';
const DEBOUNCE_MS = 1000;

export interface ScheduleInvalidation extends SchoolPackActionContext {
  tabId: number;
  revision: string;
  dueAt: number;
  waiting: boolean;
  verification: 0 | 1;
  ambiguous: boolean;
  signal: number;
  queueSignal: number;
  waitReason: 'none' | 'busy' | 'blocked' | 'failed';
  requiresOriginalDocument: boolean;
  cancellations?: CancellationJob[];
}

type RefreshResult = 'success' | 'busy' | 'blocked' | 'failed' | { retryAt: number };

function isInvalidation(value: unknown): value is ScheduleInvalidation {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  return Number.isInteger(item.tabId) && typeof item.tabId === 'number' && item.tabId >= 0 &&
    typeof item.documentToken === 'string' && /^[a-f0-9-]{36}$/.test(item.documentToken) &&
    typeof item.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(item.fingerprint) &&
    typeof item.revision === 'string' && /^[a-f0-9-]{36}$/.test(item.revision) &&
    typeof item.dueAt === 'number' && Number.isFinite(item.dueAt) && typeof item.waiting === 'boolean' &&
    (item.verification === 0 || item.verification === 1) && typeof item.ambiguous === 'boolean' &&
    typeof item.signal === 'number' && Number.isSafeInteger(item.signal) && item.signal >= 0 &&
    typeof item.queueSignal === 'number' && Number.isSafeInteger(item.queueSignal) && item.queueSignal >= 0 &&
    (item.waitReason === 'none' || item.waitReason === 'busy' || item.waitReason === 'blocked' || item.waitReason === 'failed') &&
    typeof item.requiresOriginalDocument === 'boolean' &&
    (item.cancellations === undefined || (Array.isArray(item.cancellations) &&
      item.cancellations.length <= 128 && item.cancellations.every(isCancellationJob)));
}

export class ScheduleRefreshCoordinator {
  private readonly storage: StorageArea;
  private readonly alarms: Pick<typeof chrome.alarms, 'create' | 'clear'>;
  private readonly refresh: (entry: ScheduleInvalidation, isCurrent: () => Promise<boolean>) => Promise<RefreshResult>;
  private serial: Promise<unknown> = Promise.resolve();
  private running = false;
  private active: ScheduleInvalidation | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(storage: StorageArea, alarms: Pick<typeof chrome.alarms, 'create' | 'clear'>,
    refresh: (entry: ScheduleInvalidation, isCurrent: () => Promise<boolean>) => Promise<RefreshResult>) {
    this.storage = storage;
    this.alarms = alarms;
    this.refresh = refresh;
  }

  private transaction<T>(work: () => Promise<T>): Promise<T> {
    const result = this.serial.then(work, work);
    this.serial = result.catch(() => undefined);
    return result;
  }

  private async read(): Promise<ScheduleInvalidation[]> {
    const value = (await this.storage.get(KEY))[KEY];
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every(isInvalidation)) throw new Error('Invalid schedule invalidations');
    return value;
  }

  private async write(entries: ScheduleInvalidation[]): Promise<void> {
    await this.storage.set({ [KEY]: entries });
    const saved = await this.read();
    if (canonicalStorageValue(saved) !== canonicalStorageValue(entries)) throw new Error('Schedule invalidations not persisted');
  }

  async invalidate(tabId: number, context: SchoolPackActionContext, requiresOriginalDocument = false,
    cancellation?: CancellationJob): Promise<void> {
    await this.transaction(async () => {
      const entries = await this.read();
      const existing = entries.findIndex((entry) => entry.tabId === tabId && entry.fingerprint === context.fingerprint);
      if (existing < 0 && entries.length >= 128) throw new Error('Too many schedule invalidations');
      const entry: ScheduleInvalidation = { tabId, fingerprint: context.fingerprint, documentToken: context.documentToken,
        revision: crypto.randomUUID(), dueAt: Date.now() + DEBOUNCE_MS,
        waiting: false, verification: 0, ambiguous: false, signal: 0, queueSignal: 0,
        waitReason: 'none', requiresOriginalDocument };
      const cancellations = [...(existing >= 0 ? entries[existing]!.cancellations ?? [] : []), ...(cancellation ? [cancellation] : [])];
      if (cancellations.length) {
        entry.cancellations = cancellations.filter((item, index) =>
          cancellations.findIndex((other) => other.eventId === item.eventId && other.context === item.context) === index);
        if (entry.cancellations.length > 128) throw new Error('Too many pending cancellations');
      }
      if (existing < 0) entries.push(entry);
      else entries[existing] = entry;
      await this.write(entries);
      logger.info('[SchoolPackActionDetector] SCHOOLPACK_SCHEDULE_INVALIDATED');
      await this.schedule(entries);
    });
  }

  async ambiguous(tabId: number, context: SchoolPackActionContext): Promise<void> {
    const active = this.active;
    if (!active || active.tabId !== tabId || active.fingerprint !== context.fingerprint ||
        active.documentToken !== context.documentToken) return;
    await this.transaction(async () => {
      const entries = await this.read();
      const entry = entries.find((item) => item.tabId === tabId && item.revision === active.revision);
      if (!entry) return;
      entry.ambiguous = true;
      await this.write(entries);
      logger.info('[SchoolPackActionDetector] SCHOOLPACK_SCHEDULE_INVALIDATED');
    });
  }

  async holdUnverified(tabId: number, action: SchoolPackAction, id: string): Promise<void> {
    await this.transaction(async () => {
      const value = (await this.storage.get(UNVERIFIED_KEY))[UNVERIFIED_KEY];
      if (value !== undefined && !Array.isArray(value)) throw new Error('Invalid unverified invalidations');
      const entries: unknown[] = value ? [...value] : [];
      if (entries.length >= 128) throw new Error('Too many unverified invalidations');
      entries.push({ id, tabId, action, detectedAt: Date.now() });
      await this.storage.set({ [UNVERIFIED_KEY]: entries });
      if (canonicalStorageValue((await this.storage.get(UNVERIFIED_KEY))[UNVERIFIED_KEY]) !== canonicalStorageValue(entries)) {
        throw new Error('Unverified invalidation not persisted');
      }
      logger.warn('[SchoolPackActionDetector] SCHOOLPACK_SCHEDULE_INVALIDATED codigo=IDENTITY_UNAVAILABLE');
    });
  }

  async resolveUnverified(id: string): Promise<void> {
    await this.transaction(async () => {
      const value = (await this.storage.get(UNVERIFIED_KEY))[UNVERIFIED_KEY];
      if (!Array.isArray(value)) throw new Error('Invalid unverified invalidations');
      const entries: unknown[] = value.filter((item: unknown) =>
        typeof item !== 'object' || item === null || !('id' in item) || item.id !== id);
      await this.storage.set({ [UNVERIFIED_KEY]: entries });
      if (canonicalStorageValue((await this.storage.get(UNVERIFIED_KEY))[UNVERIFIED_KEY]) !== canonicalStorageValue(entries)) {
        throw new Error('Unverified invalidation not resolved');
      }
    });
  }

  async ready(tabId: number, context: SchoolPackActionContext, source: 'context' | 'queue' = 'context'): Promise<void> {
    await this.transaction(async () => {
      const entries = await this.read();
      let changed = false;
      for (const entry of entries) {
        if (entry.fingerprint !== context.fingerprint ||
            (entry.requiresOriginalDocument && (entry.tabId !== tabId || entry.documentToken !== context.documentToken)) ||
            (entry.waiting && entry.ambiguous && entry.verification === 1 &&
              entry.documentToken === context.documentToken)) continue;
        if ((entry.waiting && (source === 'context' || entry.waitReason === 'busy')) ||
            this.active?.revision === entry.revision) {
          if (entry.tabId === tabId) entry.documentToken = context.documentToken;
          if (source === 'queue') entry.queueSignal++;
          else entry.signal++;
          entry.waiting = false;
          entry.waitReason = 'none';
          entry.dueAt = Date.now() + DEBOUNCE_MS;
          changed = true;
        }
      }
      if (changed) {
        await this.write(entries);
        await this.schedule(entries);
      }
    });
  }

  async pendingTabs(): Promise<number[]> {
    return this.transaction(async () => [...new Set((await this.read()).map((entry) => entry.tabId))]);
  }

  async safeForDeletion(fingerprint: string, revision?: string): Promise<boolean> {
    return this.transaction(async () => {
      const unverified = (await this.storage.get(UNVERIFIED_KEY))[UNVERIFIED_KEY];
      if (unverified !== undefined && (!Array.isArray(unverified) || unverified.length > 0)) return false;
      return (await this.read()).filter((entry) => entry.fingerprint === fingerprint)
        .every((entry) => entry.revision === revision && !entry.ambiguous);
    });
  }

  get busy(): boolean {
    return this.running;
  }

  async clear(): Promise<void> {
    await this.transaction(async () => {
      if (this.timer !== undefined) clearTimeout(this.timer);
      this.timer = undefined;
      await this.storage.remove([KEY, UNVERIFIED_KEY]);
      await this.alarms.clear(SCHEDULE_REFRESH_ALARM);
    });
  }

  async recover(): Promise<void> {
    await this.transaction(async () => this.schedule(await this.read()));
  }

  private async schedule(entries: ScheduleInvalidation[]): Promise<void> {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    const due = entries.filter((entry) => !entry.waiting).map((entry) => entry.dueAt);
    if (!due.length) {
      await this.alarms.clear(SCHEDULE_REFRESH_ALARM);
      return;
    }
    const next = Math.min(...due);
    await this.alarms.create(SCHEDULE_REFRESH_ALARM, { when: Math.max(Date.now() + 1000, next) });
    this.timer = setTimeout(() => {
      void this.process().catch(() => logger.error('[SchoolPackActionDetector] SCHEDULE_REFRESH codigo=COORDINATOR_FAILED'));
    }, Math.max(0, next - Date.now()));
  }

  async process(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const entry = await this.transaction(async () => (await this.read()).find((item) => !item.waiting && item.dueAt <= Date.now()));
      if (!entry) {
        await this.recover();
        return;
      }
      const isCurrent = () => this.transaction(async () =>
        (await this.read()).some((item) => item.tabId === entry.tabId && item.revision === entry.revision));
      const initialSignal = entry.signal;
      const initialQueueSignal = entry.queueSignal;
      this.active = entry;
      let result: RefreshResult;
      try {
        result = await this.refresh(entry, isCurrent);
      } catch {
        logger.error('[SchoolPackActionDetector] SCHEDULE_REFRESH codigo=UNEXPECTED_ERROR');
        result = 'failed';
      }
      await this.transaction(async () => {
        const entries = await this.read();
        const index = entries.findIndex((item) => item.tabId === entry.tabId && item.revision === entry.revision);
        if (index >= 0) {
          if (result === 'success' && entries[index]!.ambiguous) {
            const pending = entries[index]!;
            if (pending.verification === 0) {
              pending.verification = 1;
              pending.ambiguous = false;
              pending.revision = crypto.randomUUID();
              pending.dueAt = Date.now() + DEBOUNCE_MS;
            } else {
              pending.waiting = true;
              pending.waitReason = 'blocked';
              logger.warn('[SchoolPackActionDetector] SCHEDULE_REFRESH codigo=AMBIGUOUS_PENDING');
            }
          } else if (result === 'success') entries.splice(index, 1);
          else if (typeof result === 'object') {
            entries[index]!.waiting = false;
            entries[index]!.waitReason = 'none';
            entries[index]!.dueAt = Math.max(Date.now() + 1000, result.retryAt);
          }
          else if (entries[index]!.signal > initialSignal ||
              (result === 'busy' && entries[index]!.queueSignal > initialQueueSignal)) {
            entries[index]!.waiting = false;
            entries[index]!.waitReason = 'none';
            entries[index]!.dueAt = Date.now() + DEBOUNCE_MS;
          } else {
            entries[index]!.waiting = true;
            entries[index]!.waitReason = result;
          }
          await this.write(entries);
        }
        await this.schedule(entries);
      });
    } finally {
      this.running = false;
      this.active = undefined;
    }
  }
}
