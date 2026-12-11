import { MESSAGE_SCHOOLPACK_ACTION_INTENT, type SchoolPackActionIntentMessage } from '../models/messages';

const BOOKING_SELECTOR = 'input#BUTTON1[value="Confirmar"][data-gx-evt-control="BUTTON1"]';
const CANCELLATION_SELECTOR = 'input#BUTTON2[value="Cancelar"].BtnEliminar[data-gx-evt-control="BUTTON2"]';

export function createActionIntentListener(
  send: (message: SchoolPackActionIntentMessage) => void,
  now: () => number = Date.now,
): (event: Pick<Event, 'isTrusted' | 'target'>) => void {
  return (event) => {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    const action = event.target.closest(BOOKING_SELECTOR) ? 'BOOKING'
      : event.target.closest(CANCELLATION_SELECTOR) ? 'CANCELLATION' : null;
    if (action) send({ type: MESSAGE_SCHOOLPACK_ACTION_INTENT, action, timeStamp: now() });
  };
}
