// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SmartError } from '../src/models/smart-errors';
import {
  SCHEDULE_BUTTON_SELECTOR,
  SchoolPackInitializer,
  hasSchedulerDataLoaded,
  type SchoolPackInitializerOptions,
} from '../src/services/schoolpack-initializer.service';

const PAGE = { origin: 'https://schoolpack.smart.edu.co', pathname: '/idiomas/home.aspx' };
const RealObserver = MutationObserver;
let observers: { disconnected: boolean }[] = [];
const state: { dataLoaded: boolean; host: () => Element } = {
  dataLoaded: false,
  host: () => document.body,
};

function buttonHtml(attributes = ''): string {
  return `<input id="BUTTON2" name="BUTTON2" type="button" value="Horario" title="Horario" class="SpecialButtons" data-gx-evt="5" ${attributes} />`;
}

function makeContainer(): HTMLElement {
  const container = document.createElement('div');
  container.className = 'dhx_cal_container';
  return container;
}

/** Simulates the page: clicking "Horario" opens the calendar, then its data request completes. */
function wireButton(onClick: () => void = () => undefined): () => number {
  let clicks = 0;
  document.getElementById('BUTTON2')?.addEventListener('click', () => {
    clicks += 1;
    onClick();
    setTimeout(() => state.host().append(makeContainer()), 5);
    setTimeout(() => {
      state.dataLoaded = true;
      document.body.append(document.createElement('span'));
    }, 20);
  });
  return () => clicks;
}

function create(options: SchoolPackInitializerOptions = {}): SchoolPackInitializer {
  return new SchoolPackInitializer({
    document,
    location: PAGE,
    hasDataLoaded: () => state.dataLoaded,
    timeoutMs: 500,
    ...options,
  });
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return error instanceof SmartError ? error.code : 'NOT_SMART_ERROR';
  }
  return undefined;
}

beforeEach(() => {
  observers = [];
  state.dataLoaded = false;
  state.host = () => document.body;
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

describe('button detection', () => {
  it('finds the Horario button with the identified selector', () => {
    document.body.innerHTML = buttonHtml();
    expect(document.querySelector(SCHEDULE_BUTTON_SELECTOR)?.id).toBe('BUTTON2');
    document.body.innerHTML = '<input id="BUTTON2" type="button" value="Otro" />';
    expect(document.querySelector(SCHEDULE_BUTTON_SELECTOR)).toBeNull();
  });

  it('fails with SCHEDULE_BUTTON_NOT_FOUND when there is no button, without running the task', async () => {
    const task = vi.fn(async () => 'x');
    expect(await codeOf(create().run(task))).toBe('SCHEDULE_BUTTON_NOT_FOUND');
    expect(task).not.toHaveBeenCalled();
  });

  it('fails when the button is disabled and does not click it', async () => {
    document.body.innerHTML = buttonHtml('disabled');
    const clicks = wireButton();
    expect(await codeOf(create().run(async () => 'x'))).toBe('SCHEDULE_BUTTON_NOT_FOUND');
    expect(clicks()).toBe(0);
  });

  it('reports AUTHENTICATION_REQUIRED when the page shows a login form', async () => {
    document.body.innerHTML = '<input type="password" />';
    expect(await codeOf(create().run(async () => 'x'))).toBe('AUTHENTICATION_REQUIRED');
  });

  it('reports SMART_PAGE_REQUIRED outside the SchoolPack application', async () => {
    document.body.innerHTML = buttonHtml();
    const task = vi.fn(async () => 'x');
    const elsewhere = create({ location: { origin: PAGE.origin, pathname: '/other/page.aspx' } });
    expect(await codeOf(elsewhere.run(task))).toBe('SMART_PAGE_REQUIRED');
    const foreign = create({ location: { origin: 'https://example.com', pathname: '/idiomas/' } });
    expect(await codeOf(foreign.run(task))).toBe('SMART_PAGE_REQUIRED');
    expect(task).not.toHaveBeenCalled();
  });
});

describe('initialization', () => {
  it('clicks once, waits for the calendar data, runs the task and reports progress', async () => {
    document.body.innerHTML = buttonHtml();
    const clicks = wireButton();
    const statuses: string[] = [];
    const task = vi.fn(async () => {
      expect(state.dataLoaded).toBe(true);
      return 'classes';
    });

    const result = await create().run(task, { onStatus: (s) => statuses.push(s) });

    expect(result).toBe('classes');
    expect(clicks()).toBe(1);
    expect(task).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual(['INITIALIZING_SCHEDULE', 'SCHEDULE_READY']);
  });

  it('does not treat the modal appearing as ready until the data signal arrives', async () => {
    document.body.innerHTML = buttonHtml();
    wireButton();
    const task = vi.fn(async () => 'x');
    // Data never loads: the container shows up but the run must time out.
    const initializer = create({ timeoutMs: 60, hasDataLoaded: () => false });
    expect(await codeOf(initializer.run(task))).toBe('SCHEDULE_INITIALIZATION_TIMEOUT');
    expect(task).not.toHaveBeenCalled();
  });

  it('does not click when the calendar is already open and ready', async () => {
    document.body.innerHTML = buttonHtml();
    document.body.append(makeContainer());
    state.dataLoaded = true;
    const clicks = wireButton();
    const statuses: string[] = [];

    await create().run(async () => 'x', { onStatus: (s) => statuses.push(s) });

    expect(clicks()).toBe(0);
    expect(statuses).toEqual(['SCHEDULE_READY']);
  });

  it('waits without clicking when the user opened the calendar and it is still loading', async () => {
    document.body.innerHTML = buttonHtml();
    document.body.append(makeContainer());
    const clicks = wireButton();
    setTimeout(() => {
      state.dataLoaded = true;
      document.body.append(document.createElement('span'));
    }, 15);

    await create().run(async () => 'x');
    expect(clicks()).toBe(0);
  });

  it('detects a calendar rendered inside a same-origin iframe once it loads', async () => {
    document.body.innerHTML = buttonHtml();
    const frame = document.createElement('iframe');
    let frameReady = false;
    document.getElementById('BUTTON2')?.addEventListener('click', () => {
      setTimeout(() => {
        document.body.append(frame);
        frame.contentDocument?.body.append(makeContainer());
        state.dataLoaded = true;
        frameReady = true;
        frame.dispatchEvent(new Event('load'));
      }, 5);
    });

    await expect(create().run(async () => 'ok')).resolves.toBe('ok');
    expect(frameReady).toBe(true);
  });

  it('times out with SCHEDULE_INITIALIZATION_TIMEOUT and disconnects every observer', async () => {
    document.body.innerHTML = buttonHtml();
    wireButton();
    const initializer = create({ timeoutMs: 40, hasDataLoaded: () => false });
    expect(await codeOf(initializer.run(async () => 'x'))).toBe('SCHEDULE_INITIALIZATION_TIMEOUT');
    expect(observers.length).toBeGreaterThan(0);
    expect(observers.every((o) => o.disconnected)).toBe(true);
  });

  it('disconnects observers after a successful run', async () => {
    document.body.innerHTML = buttonHtml();
    wireButton();
    await create().run(async () => 'x');
    expect(observers.length).toBeGreaterThan(0);
    expect(observers.every((o) => o.disconnected)).toBe(true);
  });

  it('cancels the wait when aborted and cleans up', async () => {
    document.body.innerHTML = buttonHtml();
    wireButton();
    const controller = new AbortController();
    const promise = create({ hasDataLoaded: () => false }).run(async () => 'x', {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 10);
    expect(await codeOf(promise)).toBe('UNKNOWN');
    expect(observers.every((o) => o.disconnected)).toBe(true);
  });

  it('does not reuse state between runs: a closed calendar is initialized again', async () => {
    document.body.innerHTML = buttonHtml();
    const clicks = wireButton();
    const initializer = create();
    await initializer.run(async () => 1);

    // Simulates navigation/reload: the calendar is gone and its data signal too.
    document.querySelector('.dhx_cal_container')?.remove();
    state.dataLoaded = false;
    await initializer.run(async () => 2);
    expect(clicks()).toBe(2);
  });
});

describe('single flight', () => {
  it('shares one initialization between concurrent requests', async () => {
    document.body.innerHTML = buttonHtml();
    const clicks = wireButton();
    const task = vi.fn(async () => 'shared');
    const initializer = create();

    const results = await Promise.all([initializer.run(task), initializer.run(task), initializer.run(task)]);

    expect(results).toEqual(['shared', 'shared', 'shared']);
    expect(clicks()).toBe(1);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('allows a new run after the previous one failed', async () => {
    const initializer = create({ timeoutMs: 30 });
    expect(await codeOf(initializer.run(async () => 'x'))).toBe('SCHEDULE_BUTTON_NOT_FOUND');
    document.body.innerHTML = buttonHtml();
    wireButton();
    await expect(initializer.run(async () => 'ok')).resolves.toBe('ok');
  });
});

describe('restoring the visual state', () => {
  const TITLE = 'Calendario Ocupaciones Estudiante';

  /** Popup like GeneXus renders it: header with title and close span, then the body. */
  function popup(closeId = 'gxp0_cls', title = TITLE): { closes: () => number; modal: HTMLElement } {
    const modal = document.createElement('div');
    modal.innerHTML = `<div><span>${title}</span><span class="PopupHeaderButton gx-popup-close" id="${closeId}"></span></div><div class="body"></div>`;
    let closes = 0;
    modal.querySelector('.gx-popup-close')?.addEventListener('click', () => {
      closes += 1;
      document.querySelector('.dhx_cal_container')?.remove();
    });
    document.body.append(modal);
    return { closes: () => closes, modal };
  }

  function setup(closeId?: string, title?: string): { closes: () => number; modal: HTMLElement } {
    document.body.innerHTML = buttonHtml();
    const p = popup(closeId, title);
    state.host = () => p.modal.querySelector('.body') ?? document.body;
    wireButton();
    return p;
  }

  it('closes, with its own close control, a calendar the extension opened', async () => {
    const { closes } = setup();
    await create().run(async () => 'x');
    expect(closes()).toBe(1);
    expect(document.querySelector('.dhx_cal_container')).toBeNull();
  });

  it('falls back to .gx-popup-close inside the same modal when the id changes', async () => {
    const { closes } = setup('gxp1_cls');
    await create().run(async () => 'x');
    expect(closes()).toBe(1);
  });

  it('never clicks a close control of another popup or of a modal with another title', async () => {
    const other = setup('gxp0_cls', 'Otro modal');
    const onCloseFailed = vi.fn();
    await create().run(async () => 'x', { onCloseFailed });
    expect(other.closes()).toBe(0);
    expect(onCloseFailed).toHaveBeenCalledTimes(1);
  });

  it('closes the calendar even when the task fails', async () => {
    const { closes } = setup();
    await expect(
      create().run(async () => {
        throw new Error('query failed');
      }),
    ).rejects.toThrow('query failed');
    expect(closes()).toBe(1);
  });

  it('keeps the task result and reports when the close control is missing', async () => {
    document.body.innerHTML = buttonHtml();
    wireButton();
    const onCloseFailed = vi.fn();

    const result = await create({ closeTimeoutMs: 50 }).run(async () => 'classes', { onCloseFailed });

    expect(result).toBe('classes');
    expect(onCloseFailed).toHaveBeenCalledTimes(1);
  });

  it('keeps the task result when the close click does not close the calendar', async () => {
    const { modal } = setup();
    modal.querySelector('.gx-popup-close')?.replaceWith(modal.querySelector('.gx-popup-close')!.cloneNode(true));
    const onCloseFailed = vi.fn();
    const result = await create({ closeTimeoutMs: 50 }).run(async () => 'classes', { onCloseFailed });
    expect(result).toBe('classes');
    expect(onCloseFailed).toHaveBeenCalledTimes(1);
  });

  it('leaves a calendar the user opened manually untouched', async () => {
    document.body.innerHTML = buttonHtml();
    const { closes, modal } = popup();
    modal.querySelector('.body')?.append(makeContainer());
    state.dataLoaded = true;
    const onCloseFailed = vi.fn();

    await create().run(async () => 'x', { onCloseFailed });

    expect(closes()).toBe(0);
    expect(onCloseFailed).not.toHaveBeenCalled();
    expect(document.querySelector('.dhx_cal_container')).not.toBeNull();
  });

  it('does not close when closing is disabled', async () => {
    const { closes } = setup();
    await create({ closeSelector: null, closeFallbackSelector: null }).run(async () => 'x');
    expect(closes()).toBe(0);
  });
});

describe('hasSchedulerDataLoaded', () => {
  const win = (entries: { name: string; startTime: number; responseEnd: number }[]): Window =>
    ({
      performance: { timeOrigin: 1_000_000, getEntriesByType: () => entries },
    }) as unknown as Window;

  it('requires a completed request to the scheduler handler that started after the click', () => {
    const done = { name: 'https://x/idiomas/aschedulerrequesthandler.aspx?a=1', startTime: 500, responseEnd: 900 };
    expect(hasSchedulerDataLoaded(win([done]), 0)).toBe(true);
    expect(hasSchedulerDataLoaded(win([done]), 1_000_000 + 700)).toBe(false);
    expect(hasSchedulerDataLoaded(win([{ ...done, responseEnd: 0 }]), 0)).toBe(false);
    expect(hasSchedulerDataLoaded(win([{ ...done, name: 'https://x/other.aspx' }]), 0)).toBe(false);
  });

  it('is false when Resource Timing is unavailable', () => {
    expect(hasSchedulerDataLoaded({} as Window, 0)).toBe(false);
  });
});
