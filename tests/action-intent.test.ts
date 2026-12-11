// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createActionIntentListener } from '../src/content/action-intent';

const booking = '<input id="BUTTON1" value="Confirmar" data-gx-evt-control="BUTTON1">';
const cancellation = '<input id="BUTTON2" value="Cancelar" class="BtnEliminar" data-gx-evt-control="BUTTON2">';

beforeEach(() => document.body.replaceChildren());

describe('delegated SchoolPack action intent', () => {
  it.each([
    [booking, 'BOOKING'],
    [cancellation, 'CANCELLATION'],
  ])('recognizes the verified control', (html, action) => {
    const send = vi.fn();
    const listener = createActionIntentListener(send, () => 1000);
    document.body.innerHTML = html;
    listener({ isTrusted: true, target: document.body.firstElementChild });
    expect(send).toHaveBeenCalledWith({ type: 'SCHOOLPACK_ACTION_INTENT', action, timeStamp: 1000 });
  });

  it('ignores synthetic clicks, the Horario control and unrelated buttons', () => {
    const send = vi.fn();
    const listener = createActionIntentListener(send);
    document.addEventListener('click', listener, true);
    document.body.innerHTML = `${booking}<input id="BUTTON2" value="Horario" data-gx-evt-control="BUTTON2">`;
    document.querySelector<HTMLElement>('#BUTTON1')!.click();
    listener({ isTrusted: true, target: document.querySelector('#BUTTON2') });
    expect(send).not.toHaveBeenCalled();
    document.removeEventListener('click', listener, true);
  });

  it('recognizes a reconstructed control without installing a new listener', () => {
    const send = vi.fn();
    const listener = createActionIntentListener(send);
    document.body.innerHTML = booking;
    document.body.innerHTML = cancellation;
    listener({ isTrusted: true, target: document.body.firstElementChild });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0].action).toBe('CANCELLATION');
  });
});
