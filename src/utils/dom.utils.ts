/** True when the element can be interacted with (not disabled, directly or via fieldset). */
export function isElementEnabled(element: Element): boolean {
  if (element.getAttribute('aria-disabled') === 'true') return false;
  return !element.matches(':disabled');
}

/** False for elements hidden by CSS (display/visibility). Assumes visible when unsupported. */
export function isElementVisible(element: Element): boolean {
  const checkable = element as Element & { checkVisibility?: () => boolean };
  return typeof checkable.checkVisibility === 'function' ? checkable.checkVisibility() : true;
}

/** The document of a same-origin iframe, or `null` when it is not (yet) accessible. */
export function getFrameDocument(frame: HTMLIFrameElement): Document | null {
  try {
    return frame.contentDocument;
  } catch {
    return null;
  }
}

export class WaitTimeoutError extends Error {
  constructor() {
    super('Timed out waiting for condition');
    this.name = 'WaitTimeoutError';
  }
}

export class WaitAbortedError extends Error {
  constructor() {
    super('Wait aborted');
    this.name = 'WaitAbortedError';
  }
}

/**
 * Sources that re-trigger the condition check. Every registration is idempotent and is
 * released automatically when the wait ends (success, timeout, abort or error).
 */
export interface Watch {
  observe(target: Node, init: MutationObserverInit): void;
  listen(target: EventTarget, type: string): void;
  /** Custom source (e.g. a PerformanceObserver). `key` makes the registration idempotent. */
  subscribe(key: object, setup: (notify: () => void) => () => void): void;
}

export interface WaitOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

/**
 * Resolves with the first non-empty value returned by `check`. `check` runs immediately and
 * again whenever a registered source fires, so there is no fixed-delay polling. It may
 * register new sources on each run (e.g. a newly appeared iframe).
 * Rejects with `WaitTimeoutError` / `WaitAbortedError`, or with whatever `check` throws.
 */
export function waitFor<T>(
  check: (watch: Watch) => T | null | undefined | false,
  { timeoutMs, signal }: WaitOptions,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new WaitAbortedError());
      return;
    }

    let settled = false;
    const cleanups: (() => void)[] = [];
    const observed = new Set<Node>();
    const listened = new Map<EventTarget, Set<string>>();
    const keys = new WeakSet<object>();

    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      for (const cleanup of cleanups.splice(0).reverse()) {
        try {
          cleanup();
        } catch {
          // A failing cleanup must not leave the others registered.
        }
      }
      settle();
    };

    const evaluate = (): void => {
      if (settled) return;
      try {
        const value = check(watch);
        if (value !== null && value !== undefined && value !== false) {
          finish(() => resolve(value));
        }
      } catch (error) {
        finish(() => reject(error));
      }
    };

    const watch: Watch = {
      observe(target, init) {
        if (settled || observed.has(target)) return;
        observed.add(target);
        const observer = new MutationObserver(evaluate);
        observer.observe(target, init);
        cleanups.push(() => observer.disconnect());
      },
      listen(target, type) {
        if (settled) return;
        const types = listened.get(target) ?? new Set<string>();
        if (types.has(type)) return;
        types.add(type);
        listened.set(target, types);
        target.addEventListener(type, evaluate);
        cleanups.push(() => target.removeEventListener(type, evaluate));
      },
      subscribe(key, setup) {
        if (settled || keys.has(key)) return;
        keys.add(key);
        cleanups.push(setup(evaluate));
      },
    };

    const onAbort = (): void => finish(() => reject(new WaitAbortedError()));
    const timer = setTimeout(() => finish(() => reject(new WaitTimeoutError())), timeoutMs);
    signal?.addEventListener('abort', onAbort);

    evaluate();
  });
}
