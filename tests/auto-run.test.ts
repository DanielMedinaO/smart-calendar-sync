// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createAutoRun, type AutoRunDeps } from '../src/content/auto-run';
import { createFetchHandler } from '../src/content/fetch-handler';
import type { SmartClassesResponse } from '../src/models/messages';
import { SchoolPackInitializer } from '../src/services/schoolpack-initializer.service';

const PAGE = { origin: 'https://schoolpack.smart.edu.co', pathname: '/idiomas/home.aspx' };
const BUTTON = '<input id="BUTTON2" type="button" value="Horario" />';
const ok: SmartClassesResponse = {
  success: true,
  classes: [],
  fetchedAt: '2026-12-05T15:00:00.000Z',
  skippedCount: 0,
};

function deps(overrides: Partial<AutoRunDeps> = {}): AutoRunDeps {
  return {
    document,
    location: PAGE,
    runFetch: vi.fn(async () => ok),
    requestStart: vi.fn(async () => true),
    report: vi.fn(async () => undefined),
    waitTimeoutMs: 200,
    ...overrides,
  };
}

beforeEach(() => {
  document.body.replaceChildren();
});

describe('automatic fetch', () => {
  it('runs without the popup and reports the result once the button exists', async () => {
    document.body.innerHTML = BUTTON;
    const d = deps();
    expect(await createAutoRun(d)()).toBe('completed');
    expect(d.requestStart).toHaveBeenCalledTimes(1);
    expect(d.runFetch).toHaveBeenCalledTimes(1);
    expect(d.report).toHaveBeenCalledWith(ok);
  });

  it('waits with a MutationObserver when the button appears later', async () => {
    const d = deps();
    const outcome = createAutoRun(d)();
    setTimeout(() => document.body.insertAdjacentHTML('beforeend', BUTTON), 20);
    expect(await outcome).toBe('completed');
  });

  it('runs at most once per page load, even if DOM changes keep happening', async () => {
    document.body.innerHTML = BUTTON;
    const d = deps();
    const run = createAutoRun(d);
    const first = run();
    document.body.append(document.createElement('div'));
    const second = run();
    await Promise.all([first, second, run()]);
    document.body.append(document.createElement('div'));
    await run();
    expect(d.runFetch).toHaveBeenCalledTimes(1);
    expect(d.requestStart).toHaveBeenCalledTimes(1);
  });

  it('does nothing on the login page or outside SchoolPack', async () => {
    document.body.innerHTML = `<input type="password" />${BUTTON}`;
    const login = deps();
    expect(await createAutoRun(login)()).toBe('not-applicable');
    expect(login.requestStart).not.toHaveBeenCalled();

    document.body.innerHTML = BUTTON;
    const other = deps({ location: { origin: 'https://example.com', pathname: '/idiomas/' } });
    expect(await createAutoRun(other)()).toBe('not-applicable');
  });

  it('gives up silently when the button never appears', async () => {
    const d = deps({ waitTimeoutMs: 30 });
    expect(await createAutoRun(d)()).toBe('not-applicable');
    expect(d.runFetch).not.toHaveBeenCalled();
  });

  it('does not fetch when another tab owns the fetch', async () => {
    document.body.innerHTML = BUTTON;
    const d = deps({ requestStart: vi.fn(async () => false) });
    expect(await createAutoRun(d)()).toBe('denied');
    expect(d.runFetch).not.toHaveBeenCalled();
  });

  it('reports failures (never as an empty list) and survives a failing report', async () => {
    document.body.innerHTML = BUTTON;
    const failure: SmartClassesResponse = {
      success: false,
      errorCode: 'SESSION_EXPIRED',
      errorMessage: 'expired',
      fetchedAt: ok.fetchedAt,
    };
    const d = deps({
      runFetch: async () => failure,
      report: vi.fn(async () => {
        throw new Error('worker restarting');
      }),
    });

    expect(await createAutoRun(d)()).toBe('failed');
    expect(d.report).toHaveBeenCalledWith(failure);
  });

  it('does not report success when the background cannot persist the result', async () => {
    document.body.innerHTML = BUTTON;
    const d = deps({ report: async () => { throw new Error('storage failed'); } });
    expect(await createAutoRun(d)()).toBe('failed');
  });
});

describe('automatic and manual fetch share one run', () => {
  it('queries only once when both happen at the same time', async () => {
    document.body.innerHTML = BUTTON;
    const fetchClasses = vi.fn(async () => ok);
    const initializer = new SchoolPackInitializer({
      document,
      location: PAGE,
      hasDataLoaded: () => true,
    });
    // Calendar already open and ready: no click needed.
    document.body.insertAdjacentHTML('beforeend', '<div class="dhx_cal_container"></div>');
    const handleFetch = createFetchHandler({ initializer, fetchClasses });

    await Promise.all([createAutoRun(deps({ runFetch: handleFetch }))(), handleFetch()]);

    expect(fetchClasses).toHaveBeenCalledTimes(1);
  });
});
