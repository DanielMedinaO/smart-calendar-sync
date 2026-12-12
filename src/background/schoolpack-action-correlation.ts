import { logger } from '../utils/logger';
import type { SchoolPackAction, SchoolPackActionContext, SchoolPackActionIntentMessage } from '../models/messages';
import type { ObservedSchoolPackAction } from './schoolpack-action-detector';
import type { CancellationTarget } from './schoolpack-cancellation';

const WINDOW_MS = 30_000;
const MAX_SIGNALS = 128;

interface Signal {
  tabId: number;
  action: SchoolPackAction;
  timeStamp: number;
  fingerprint: string;
  documentToken: string;
  frameId: number;
  documentId?: string;
  cancellationTarget?: CancellationTarget;
}
interface UnverifiedRequest {
  id: string;
  tabId: number;
  action: SchoolPackAction;
  timeStamp: number;
  cancellationTarget?: CancellationTarget;
}

/**
 * Correlates only signals bound to the same authenticated top-level document.
 */
export class SchoolPackActionCorrelation {
  private readonly intents: Signal[] = [];
  private readonly requests: Signal[] = [];
  private readonly unverifiedRequests: UnverifiedRequest[] = [];
  private readonly contextForTab: (tabId: number) => Promise<SchoolPackActionContext | null>;
  private readonly now: () => number;
  private readonly onMatch: (tabId: number, context: SchoolPackActionContext, target?: CancellationTarget) => Promise<void>;
  private readonly onUnmatched: (tabId: number, context: SchoolPackActionContext) => Promise<void>;
  private readonly onUnverified: (tabId: number, action: SchoolPackAction, anchor?: SchoolPackActionContext, id?: string,
    target?: CancellationTarget) => Promise<void>;

  constructor(contextForTab: (tabId: number) => Promise<SchoolPackActionContext | null>, now: () => number = Date.now,
    onMatch: (tabId: number, context: SchoolPackActionContext, target?: CancellationTarget) => Promise<void> = async () => {},
    onUnmatched: (tabId: number, context: SchoolPackActionContext) => Promise<void> = async () => {},
    onUnverified: (tabId: number, action: SchoolPackAction, anchor?: SchoolPackActionContext, id?: string,
      target?: CancellationTarget) => Promise<void> = async () => {}) {
    this.contextForTab = contextForTab;
    this.now = now;
    this.onMatch = onMatch;
    this.onUnmatched = onUnmatched;
    this.onUnverified = onUnverified;
  }

  async intent(tabId: number, message: SchoolPackActionIntentMessage, frameId: number, documentId: string,
    anchor: SchoolPackActionContext): Promise<void> {
    await this.add(this.intents, this.requests, tabId, message.action, message.timeStamp, frameId, documentId, anchor);
  }

  async completed(event: ObservedSchoolPackAction): Promise<void> {
    if (event.action === 'REFRESH') return;
    await this.add(this.requests, this.intents, event.tabId,
      event.action === 'POSSIBLE_BOOKING' ? 'BOOKING' : 'CANCELLATION', event.timeStamp, event.frameId, event.documentId,
      undefined, event.cancellationTarget);
  }

  private async add(
    own: Signal[], opposite: Signal[], tabId: number, action: SchoolPackAction, timeStamp: number,
    frameId: number, documentId?: string, anchor?: SchoolPackActionContext, target?: CancellationTarget,
  ): Promise<void> {
    if (Math.abs(this.now() - timeStamp) > WINDOW_MS) return;
    let context = await this.contextForTab(tabId);
    if (context) {
      for (const signals of [this.intents, this.requests]) {
        for (let index = signals.length - 1; index >= 0; index--) {
          const signal = signals[index]!;
          if (signal.tabId === tabId && (signal.fingerprint !== context.fingerprint ||
              signal.documentToken !== context.documentToken)) signals.splice(index, 1);
        }
      }
    }
    if (!context) {
      if (own === this.intents && anchor) context = anchor;
      else {
        if (own === this.requests) {
          this.prune(this.intents);
          const index = this.intents.findIndex((intent) => intent.tabId === tabId && intent.action === action &&
            timeStamp >= intent.timeStamp && timeStamp - intent.timeStamp <= WINDOW_MS);
          const matched = index < 0 ? undefined : this.intents[index];
          const id = matched ? undefined : crypto.randomUUID();
          if (id) {
            this.unverifiedRequests.push({ id, tabId, action, timeStamp, ...(target ? { cancellationTarget: target } : {}) });
            if (this.unverifiedRequests.length > MAX_SIGNALS) this.unverifiedRequests.shift();
          }
          if (matched) logger.info(`[SchoolPackActionDetector] SCHOOLPACK_ACTION_DETECTED action=${action}`);
          const anchor = matched ? { documentToken: matched.documentToken, fingerprint: matched.fingerprint } : undefined;
          if (target) await this.onUnverified(tabId, action, anchor, id, target);
          else await this.onUnverified(tabId, action, anchor, id);
          if (matched) this.intents.splice(index, 1);
        }
        return;
      }
    }
    if (anchor && (context.fingerprint !== anchor.fingerprint || context.documentToken !== anchor.documentToken)) return;
    if (Math.abs(this.now() - timeStamp) > WINDOW_MS) return;
    this.prune(this.intents);
    this.prune(this.requests);
    for (let index = this.unverifiedRequests.length - 1; index >= 0; index--) {
      if (this.unverifiedRequests[index]!.timeStamp < this.now() - WINDOW_MS) this.unverifiedRequests.splice(index, 1);
    }
    if (own === this.intents) {
      const index = this.unverifiedRequests.findIndex((request) => request.tabId === tabId && request.action === action &&
        request.timeStamp >= timeStamp && request.timeStamp - timeStamp <= WINDOW_MS);
      if (index >= 0) {
        const request = this.unverifiedRequests[index]!;
        logger.info(`[SchoolPackActionDetector] SCHOOLPACK_ACTION_DETECTED action=${action}`);
        if (request.cancellationTarget) await this.onUnverified(tabId, action, context, request.id, request.cancellationTarget);
        else await this.onUnverified(tabId, action, context, request.id);
        this.unverifiedRequests.splice(index, 1);
        return;
      }
    }
    if (own === this.requests && action === 'CANCELLATION' && target) {
      const index = this.intents.findIndex((intent) => intent.tabId === tabId && intent.action === action &&
        intent.fingerprint === context.fingerprint && intent.documentToken === context.documentToken &&
        timeStamp >= intent.timeStamp && timeStamp - intent.timeStamp <= WINDOW_MS);
      if (index >= 0) this.intents.splice(index, 1);
      logger.info('[SchoolPackActionDetector] CANCELLATION_CORRELATION codigo=REQUEST_VERIFIED');
      await this.onMatch(tabId, context, target);
      return;
    }
    const signal: Signal = { tabId, action, timeStamp, frameId, ...(documentId ? { documentId } : {}),
      fingerprint: context.fingerprint, documentToken: context.documentToken, ...(target ? { cancellationTarget: target } : {}) };
    const match = opposite.findIndex((other) => {
      if (other.tabId !== tabId || other.action !== action || other.fingerprint !== context.fingerprint ||
          other.documentToken !== context.documentToken) return false;
      const intent = own === this.intents ? signal : other;
      const request = own === this.requests ? signal : other;
      return request.timeStamp >= intent.timeStamp && request.timeStamp - intent.timeStamp <= WINDOW_MS;
    });
    if (match >= 0) {
      const request = own === this.requests ? signal : opposite[match]!;
      opposite.splice(match, 1);
      logger.info(`[SchoolPackActionDetector] SCHOOLPACK_ACTION_DETECTED action=${action}`);
      await this.onMatch(tabId, context, request.cancellationTarget);
      return;
    }
    own.push(signal);
    if (own.length > MAX_SIGNALS) own.shift();
    if (own === this.requests && action === 'BOOKING') await this.onUnmatched(tabId, context);
  }

  private prune(signals: Signal[]): void {
    const cutoff = this.now() - WINDOW_MS;
    for (let index = signals.length - 1; index >= 0; index--) {
      if (signals[index]!.timeStamp < cutoff) signals.splice(index, 1);
    }
  }
}
