import { describe, expect, it } from 'vitest';
import { AccountLinkingService } from '../src/services/account-linking.service';
import { createFakeArea } from './fixtures/fake-storage';

describe('account destination authorization', () => {
  it('uses a stable installation-specific HMAC and persists only the fingerprint', async () => {
    const area = createFakeArea();
    const service = new AccountLinkingService(area);
    const fingerprint = await service.fingerprint('FAKE12345');
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(await service.fingerprint('FAKE12345')).toBe(fingerprint);
    expect(await service.fingerprint('FAKE67890')).not.toBe(fingerprint);
    expect(await new AccountLinkingService(createFakeArea()).fingerprint('FAKE12345')).not.toBe(fingerprint);
    await service.authorize({ googleSub: 'google-a', studentFingerprint: fingerprint });
    const restarted = new AccountLinkingService(area);
    expect(await restarted.fingerprint('FAKE12345')).toBe(fingerprint);
    expect(await restarted.matches({ googleSub: 'google-a', studentFingerprint: fingerprint })).toBe(true);
    expect(await restarted.matches({ googleSub: 'google-b', studentFingerprint: fingerprint })).toBe(false);
    expect(JSON.stringify(area.data)).not.toContain('FAKE12345');
    await restarted.unlink();
    expect(await service.get()).toBeNull();
  });

  it('rejects invalid input and corrupted stored authorization or key', async () => {
    const area = createFakeArea();
    const service = new AccountLinkingService(area);
    await expect(service.fingerprint('')).rejects.toThrow();
    area.data.authorizedSyncDestination = { googleSub: 'google-a', studentFingerprint: 'bad' };
    await expect(service.get()).rejects.toThrow();
    area.data.schoolpackHmacKey = 'bad';
    await expect(service.fingerprint('FAKE12345')).rejects.toThrow();
  });

  it('treats a link from an earlier version without fingerprint as unauthorized without deleting it', async () => {
    const area = createFakeArea();
    area.data.authorizedSyncDestination = { googleSub: 'google-a' };
    const service = new AccountLinkingService(area);
    expect(await service.get()).toBeNull();
    expect(area.data.authorizedSyncDestination).toEqual({ googleSub: 'google-a' });
  });

  it('keeps an opaque context across restarts but rotates it on relinking', async () => {
    const area = createFakeArea();
    const service = new AccountLinkingService(area);
    const destination = { googleSub: 'google-a', studentFingerprint: 'a'.repeat(64) };
    await service.authorize(destination);
    const first = await service.context(destination, true);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(await new AccountLinkingService(area).context(destination, false)).toBe(first);
    expect(await service.context({ ...destination, googleSub: 'google-b' }, true)).toBeNull();
    await service.unlink();
    await service.authorize(destination);
    expect(await service.context(destination, true)).not.toBe(first);
  });
});
