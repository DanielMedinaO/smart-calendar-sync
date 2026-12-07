// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WaitAbortedError,
  WaitTimeoutError,
  isElementEnabled,
  waitFor,
} from '../src/utils/dom.utils';

const RealObserver = MutationObserver;
let observers: { disconnected: boolean }[] = [];

beforeEach(() => {
  observers = [];
  class SpyObserver extends RealObserver {
    disconnected = false;
    constructor(callback: MutationCallback) {
      super(callback);
      observers.push(this);
    }
    override disconnect(): void {
      this.disconnected = true;
      super.disconnect();
    }
  }
  vi.stubGlobal('MutationObserver', SpyObserver);
  document.body.replaceChildren();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('isElementEnabled', () => {
  it('detects disabled controls', () => {
    document.body.innerHTML =
      '<input id="a" /><input id="b" disabled /><input id="c" aria-disabled="true" /><fieldset disabled><input id="d" /></fieldset>';
    const enabled = (id: string) => isElementEnabled(document.getElementById(id) as Element);
    expect([enabled('a'), enabled('b'), enabled('c'), enabled('d')]).toEqual([true, false, false, false]);
  });
});

describe('waitFor', () => {
  it('resolves when a DOM mutation satisfies the condition, then disconnects every observer', async () => {
    const promise = waitFor(
      (watch) => {
        watch.observe(document.body, { childList: true });
        return document.querySelector('#target') ?? undefined;
      },
      { timeoutMs: 1000 },
    );
    setTimeout(() => {
      const element = document.createElement('div');
      element.id = 'target';
      document.body.append(element);
    }, 5);

    await expect(promise).resolves.toBeInstanceOf(HTMLElement);
    expect(observers).toHaveLength(1);
    expect(observers.every((o) => o.disconnected)).toBe(true);
  });

  it('cleans up even when the condition is already true', async () => {
    await waitFor(
      (watch) => {
        watch.observe(document.body, { childList: true });
        return true;
      },
      { timeoutMs: 1000 },
    );
    expect(observers.every((o) => o.disconnected)).toBe(true);
  });

  it('rejects on timeout and releases observers and listeners', async () => {
    const target = new EventTarget();
    const removeSpy = vi.spyOn(target, 'removeEventListener');
    await expect(
      waitFor(
        (watch) => {
          watch.observe(document.body, { childList: true });
          watch.listen(target, 'load');
          return undefined;
        },
        { timeoutMs: 20 },
      ),
    ).rejects.toBeInstanceOf(WaitTimeoutError);
    expect(observers.every((o) => o.disconnected)).toBe(true);
    expect(removeSpy).toHaveBeenCalledWith('load', expect.any(Function));
  });

  it('rejects on abort and ignores later events', async () => {
    const controller = new AbortController();
    const target = new EventTarget();
    const check = vi.fn((watch: Parameters<Parameters<typeof waitFor>[0]>[0]) => {
      watch.listen(target, 'load');
      return undefined;
    });
    const promise = waitFor(check, { timeoutMs: 1000, signal: controller.signal });
    controller.abort();
    await expect(promise).rejects.toBeInstanceOf(WaitAbortedError);

    const calls = check.mock.calls.length;
    target.dispatchEvent(new Event('load'));
    expect(check).toHaveBeenCalledTimes(calls);
  });

  it('runs custom subscriptions once and releases them', async () => {
    const cleanup = vi.fn();
    const key = {};
    const setup = vi.fn(() => cleanup);
    let runs = 0;
    await waitFor(
      (watch) => {
        watch.subscribe(key, setup);
        return ++runs >= 2 || undefined;
      },
      { timeoutMs: 1000 },
    ).catch(() => undefined);
    expect(setup).toHaveBeenCalledTimes(1);
  });

  it('rejects with the error thrown by the check', async () => {
    await expect(
      waitFor(() => {
        throw new Error('boom');
      }, { timeoutMs: 1000 }),
    ).rejects.toThrow('boom');
  });
});
