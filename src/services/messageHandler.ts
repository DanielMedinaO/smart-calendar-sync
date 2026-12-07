import { MESSAGE_PONG, isPingMessage, type PongMessage } from '../models/messages';

/** Pure message handler: returns a response for known messages, `undefined` otherwise. */
export function handleMessage(
  message: unknown,
  now: () => number = Date.now,
): PongMessage | undefined {
  if (isPingMessage(message)) {
    return { type: MESSAGE_PONG, timestamp: now() };
  }
  return undefined;
}
