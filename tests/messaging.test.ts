import { describe, expect, it } from 'vitest';
import {
  MESSAGE_GET_SMART_CLASSES,
  MESSAGE_PING,
  MESSAGE_PONG,
  isSmartClassesResponse,
  isSmartStatusMessage,
} from '../src/models/messages';
import { handleMessage } from '../src/services/messageHandler';
import { requestSmartClasses, sendPing, type MessageSender } from '../src/services/messaging';

describe('handleMessage', () => {
  it('answers PING with PONG', () => {
    expect(handleMessage({ type: MESSAGE_PING }, () => 42)).toEqual({
      type: MESSAGE_PONG,
      timestamp: 42,
    });
  });

  it('ignores unknown messages', () => {
    expect(handleMessage({ type: 'OTHER' })).toBeUndefined();
    expect(handleMessage(null)).toBeUndefined();
  });
});

describe('sendPing', () => {
  it('resolves with the PONG returned by the background', async () => {
    const runtime: MessageSender = {
      sendMessage: async (message) => handleMessage(message, () => 1),
    };
    await expect(sendPing(runtime)).resolves.toEqual({ type: MESSAGE_PONG, timestamp: 1 });
  });

  it('rejects when the response is not a PONG', async () => {
    const runtime: MessageSender = { sendMessage: async () => ({ type: 'NOPE' }) };
    await expect(sendPing(runtime)).rejects.toThrow();
  });

  it('rejects on timeout', async () => {
    const runtime: MessageSender = { sendMessage: () => new Promise(() => {}) };
    await expect(sendPing(runtime, 10)).rejects.toThrow('timed out');
  });
});

describe('requestSmartClasses', () => {
  const failure = {
    success: false,
    errorCode: 'NO_SMART_TAB',
    errorMessage: 'x',
    fetchedAt: '2026-12-05T15:00:00.000Z',
  };

  it('sends GET_SMART_CLASSES and returns the validated response', async () => {
    const sent: unknown[] = [];
    const runtime: MessageSender = {
      sendMessage: async (message) => {
        sent.push(message);
        return failure;
      },
    };
    await expect(requestSmartClasses(runtime)).resolves.toEqual(failure);
    expect(sent).toEqual([{ type: MESSAGE_GET_SMART_CLASSES }]);
  });

  it('rejects malformed responses and timeouts', async () => {
    const bad: MessageSender = { sendMessage: async () => ({ success: true }) };
    await expect(requestSmartClasses(bad)).rejects.toThrow();
    const silent: MessageSender = { sendMessage: () => new Promise(() => {}) };
    await expect(requestSmartClasses(silent, 10)).rejects.toThrow('timed out');
  });
});

describe('isSmartClassesResponse', () => {
  it('rejects unknown error codes and classes with the wrong shape', () => {
    expect(isSmartClassesResponse({ ...{ success: false, errorMessage: 'x', fetchedAt: 'y' }, errorCode: 'NOPE' })).toBe(false);
    expect(isSmartClassesResponse({ success: true, classes: [{}], fetchedAt: 'y', skippedCount: 0 })).toBe(false);
    expect(isSmartClassesResponse(null)).toBe(false);
  });
});

describe('isSmartStatusMessage', () => {
  it('accepts only known progress statuses', () => {
    expect(isSmartStatusMessage({ type: 'SMART_STATUS', status: 'INITIALIZING_SCHEDULE' })).toBe(true);
    expect(isSmartStatusMessage({ type: 'SMART_STATUS', status: 'SCHEDULE_READY' })).toBe(true);
    expect(isSmartStatusMessage({ type: 'SMART_STATUS', status: 'AUTHENTICATION_REQUIRED' })).toBe(false);
    expect(isSmartStatusMessage({ type: 'OTHER', status: 'SCHEDULE_READY' })).toBe(false);
  });
});
