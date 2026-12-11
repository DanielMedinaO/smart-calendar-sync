// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hasBlockingFrame, isActionContextReady, refreshFromAction } from '../src/content/action-refresh-context';

const response = { success: true as const, classes: [], fetchedAt: '2026-12-11T00:00:00Z', skippedCount: 0 };
const fingerprint = vi.fn(async () => 'a'.repeat(64));
const fetchClasses = vi.fn(async () => response);

beforeEach(() => {
  document.body.innerHTML = '<span id="span_W0030vPERNUMDOC" class="ReadonlyAttribute">STUDENT123</span>' +
    '<input id="BUTTON2" value="Horario">';
  fingerprint.mockClear();
  fetchClasses.mockClear();
});

describe('action refresh context', () => {
  it('waits for user frames to close without interacting with them', async () => {
    document.body.insertAdjacentHTML('beforeend', '<iframe src="https://schoolpack.smart.edu.co/idiomas/wv0613.aspx"></iframe>');
    expect(hasBlockingFrame(document)).toBe(true);
    expect(await refreshFromAction(document, 'a'.repeat(64), 'doc', () => 'doc', fingerprint, fetchClasses)).toBeNull();
    expect(fetchClasses).not.toHaveBeenCalled();
    document.querySelector('iframe')!.remove();
    expect(await refreshFromAction(document, 'a'.repeat(64), 'doc', () => 'doc', fingerprint, fetchClasses))
      .toEqual({ response, fingerprint: 'a'.repeat(64), documentToken: 'doc' });
  });

  it('ignores hidden and about:blank frames', () => {
    document.body.insertAdjacentHTML('beforeend',
      '<iframe></iframe><iframe src="about:blank"></iframe><div style="display:none"><iframe src="https://schoolpack.smart.edu.co/idiomas/wv0614a.aspx"></iframe></div>');
    expect(hasBlockingFrame(document)).toBe(false);
  });

  it('waits until the authenticated schedule button is available and enabled', async () => {
    const button = document.querySelector<HTMLInputElement>('#BUTTON2')!;
    button.disabled = true;
    expect(isActionContextReady(document)).toBe(false);
    expect(await refreshFromAction(document, 'a'.repeat(64), 'doc', () => 'doc', fingerprint, fetchClasses)).toBeNull();
    button.disabled = false;
    expect(isActionContextReady(document)).toBe(true);
    button.remove();
    expect(isActionContextReady(document)).toBe(false);
    expect(fetchClasses).not.toHaveBeenCalled();
  });

  it('discards the result if the student or main document changes during retrieval', async () => {
    const changed = vi.fn(async () => {
      document.querySelector('#span_W0030vPERNUMDOC')!.textContent = 'OTHER123';
      return response;
    });

    expect(await refreshFromAction(document, 'a'.repeat(64), 'doc', () => 'doc', fingerprint, changed)).toBeNull();
    document.querySelector('#span_W0030vPERNUMDOC')!.textContent = 'STUDENT123';
    let token = 'doc';
    const navigated = vi.fn(async () => { token = 'new-doc'; return response; });
    expect(await refreshFromAction(document, 'a'.repeat(64), 'doc', () => token, fingerprint, navigated)).toBeNull();
  });

  it('propagates an expired session as a failure rather than an empty snapshot', async () => {
    const expired = { success: false as const, errorCode: 'SESSION_EXPIRED' as const,
      errorMessage: 'Session expired', fetchedAt: '2026-12-11T00:00:00Z' };
    expect(await refreshFromAction(document, 'a'.repeat(64), 'doc', () => 'doc', fingerprint, async () => expired))
      .toMatchObject({ response: { success: false, errorCode: 'SESSION_EXPIRED' } });
  });
});
