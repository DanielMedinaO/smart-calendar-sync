import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBackgroundHandler } from '../src/background/handlers';
import { GOOGLE_AUTH_STORAGE_KEY, GOOGLE_CALENDAR_SCOPE, GOOGLE_OPENID_SCOPE } from '../src/models/google-auth.model';
import { GoogleAuthService } from '../src/services/google-auth.service';
import { StorageService } from '../src/services/storage.service';
import { createFakeArea } from './fixtures/fake-storage';

function setup() {
  const area = createFakeArea();
  const identity = {
    getAuthToken: vi.fn(async (_details?: chrome.identity.TokenDetails): Promise<chrome.identity.GetAuthTokenResult> => ({
      token: 'private-token',
      grantedScopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE],
    })),
    removeCachedAuthToken: vi.fn(async (_details: chrome.identity.InvalidTokenDetails) => {}),
    clearAllCachedAuthTokens: vi.fn(async () => {}),
  };
  const service = () => new GoogleAuthService(identity, area);
  return { area, identity, service, auth: service() };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('GoogleAuthService', () => {
  it('connects interactively with only the required scope and stores no token', async () => {
    const { auth, area, identity } = setup();
    expect(await auth.connect()).toEqual({ connectionRequested: true, status: 'CONNECTED', message: null });
    expect(identity.getAuthToken).toHaveBeenCalledWith({ interactive: true, scopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE] });
    expect(JSON.stringify(area.data)).not.toContain('private-token');
  });

  it('reports cancellation separately and never stores the raw error', async () => {
    const { auth, area, identity } = setup();
    identity.getAuthToken.mockRejectedValueOnce(new Error('The user did not approve access private-token'));
    expect(await auth.connect()).toMatchObject({ status: 'AUTHORIZATION_DENIED' });
    expect(JSON.stringify(area.data)).not.toContain('private-token');
  });

  it('reports a missing or blank token and insufficient scopes', async () => {
    const { auth, identity } = setup();
    identity.getAuthToken.mockResolvedValueOnce({ token: ' ' });
    expect(await auth.connect()).toMatchObject({ status: 'ERROR' });
    identity.getAuthToken.mockResolvedValueOnce({ token: 'private-token', grantedScopes: [] });
    expect(await auth.connect()).toMatchObject({ status: 'INSUFFICIENT_SCOPES' });
    expect(identity.removeCachedAuthToken).not.toHaveBeenCalled();
  });

  it('accepts a token when Chrome omits the optional granted scopes', async () => {
    const { auth, identity } = setup();
    identity.getAuthToken.mockResolvedValueOnce({ token: 'private-token' });
    expect(await auth.connect()).toMatchObject({ status: 'CONNECTED' });
    expect(identity.removeCachedAuthToken).not.toHaveBeenCalled();
  });

  it('checks status and obtains tokens non-interactively after connecting', async () => {
    const { auth, identity } = setup();
    await auth.connect();
    expect(await auth.getConnectionStatus()).toMatchObject({ status: 'CONNECTED' });
    expect(await auth.getAccessToken()).toBe('private-token');
    expect(identity.getAuthToken).toHaveBeenLastCalledWith({ interactive: false, scopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE] });
    identity.getAuthToken.mockRejectedValueOnce(new Error('OAuth2 not granted or revoked'));
    expect(await auth.getConnectionStatus()).toMatchObject({ status: 'AUTHORIZATION_REQUIRED' });
  });

  it('uses the token silently renewed by Chrome after expiration', async () => {
    const { auth, identity } = setup();
    await auth.connect();
    identity.getAuthToken.mockResolvedValueOnce({ token: 'renewed-token', grantedScopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE] });
    expect(await auth.getAccessToken()).toBe('renewed-token');
    expect(identity.getAuthToken.mock.calls.at(-1)?.[0]?.interactive).toBe(false);
    expect(identity.removeCachedAuthToken).not.toHaveBeenCalled();
    expect(identity.clearAllCachedAuthTokens).not.toHaveBeenCalled();
  });

  it('invalidates only the rejected token without requiring interactive authorization', async () => {
    const { auth, identity, area } = setup();
    await auth.connect();
    await auth.invalidateToken('private-token');
    expect(identity.removeCachedAuthToken).toHaveBeenCalledWith({ token: 'private-token' });
    expect(area.data[GOOGLE_AUTH_STORAGE_KEY]).toMatchObject({ status: 'CONNECTED' });
  });

  it('disconnects locally and prevents silent token requests after restart', async () => {
    const { auth, identity, service } = setup();
    await auth.connect();
    await auth.disconnect();
    expect(identity.clearAllCachedAuthTokens).toHaveBeenCalledOnce();
    identity.getAuthToken.mockClear();
    expect(await service().getConnectionStatus()).toMatchObject({ status: 'DISCONNECTED', connectionRequested: false });
    await expect(service().getAccessToken()).rejects.toMatchObject({ status: 'DISCONNECTED' });
    expect(identity.getAuthToken).not.toHaveBeenCalled();
  });

  it('rechecks persisted connection intent after a worker restart, including interrupted authorization', async () => {
    const { auth, identity, service, area } = setup();
    await auth.connect();
    identity.getAuthToken.mockClear();
    expect(await service().getConnectionStatus()).toMatchObject({ status: 'CONNECTED' });
    expect(identity.getAuthToken).toHaveBeenCalledWith({ interactive: false, scopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE] });
    area.data[GOOGLE_AUTH_STORAGE_KEY] = { connectionRequested: true, status: 'CONNECTING', message: null };
    identity.getAuthToken.mockRejectedValueOnce(new Error('interaction required'));
    expect(await service().getConnectionStatus()).toMatchObject({ status: 'AUTHORIZATION_REQUIRED' });
  });

  it('recovers silently from the legacy persistent 401 block after restart', async () => {
    const { area, identity, service } = setup();
    area.data[GOOGLE_AUTH_STORAGE_KEY] = {
      connectionRequested: true, status: 'AUTHORIZATION_REQUIRED',
      message: 'Google Calendar requiere una nueva autorización.', calendarAuthorizationRejected: true,
    };
    const state = await service().getConnectionStatus();
    expect(state).toEqual({ connectionRequested: true, status: 'CONNECTED', message: null });
    expect(area.data[GOOGLE_AUTH_STORAGE_KEY]).toEqual(state);
    expect(identity.getAuthToken).toHaveBeenCalledOnce();
    expect(identity.getAuthToken.mock.calls[0]?.[0]?.interactive).toBe(false);
    expect(identity.clearAllCachedAuthTokens).not.toHaveBeenCalled();
  });

  it('does not use a token request that completed after the token was invalidated', async () => {
    const { auth, identity } = setup();
    await auth.connect();
    let resolve!: (value: chrome.identity.GetAuthTokenResult) => void;
    identity.getAuthToken.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    identity.getAuthToken.mockResolvedValueOnce({ token: 'fresh-token', grantedScopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE] });
    const pending = auth.getAccessToken();
    await vi.waitFor(() => expect(identity.getAuthToken).toHaveBeenCalledTimes(2));
    await auth.invalidateToken('private-token');
    resolve({ token: 'private-token', grantedScopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE] });
    expect(await pending).toBe('fresh-token');
    expect(identity.removeCachedAuthToken).toHaveBeenCalledTimes(1);
    expect(identity.clearAllCachedAuthTokens).not.toHaveBeenCalled();
  });

  it('surfaces a failed cache invalidation to concurrent requests and permits a later retry', async () => {
    const { auth, identity } = setup();
    await auth.connect();
    let reject!: (error: Error) => void;
    identity.removeCachedAuthToken.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    const invalidation = auth.invalidateToken('private-token');
    const token = auth.getAccessToken();
    const failures = Promise.all([
      expect(invalidation).rejects.toMatchObject({ status: 'ERROR', reason: 'CACHE_INVALIDATION_FAILED' }),
      expect(token).rejects.toMatchObject({ status: 'ERROR', reason: 'CACHE_INVALIDATION_FAILED' }),
    ]);
    await vi.waitFor(() => expect(identity.removeCachedAuthToken).toHaveBeenCalledOnce());
    reject(new Error('cache failure'));
    await failures;
    expect(identity.getAuthToken).toHaveBeenCalledTimes(1);
    expect(await auth.getAccessToken()).toBe('private-token');
  });

  it.each([403, 429, 503])('does not treat UserInfo HTTP %i as expired authorization', async (status) => {
    const { auth, identity } = setup();
    await auth.connect();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status })));
    await expect(auth.getIdentityContext()).rejects.toMatchObject({ status: 'ERROR', reason: `USERINFO_HTTP_${status}` });
    expect(identity.removeCachedAuthToken).not.toHaveBeenCalled();
    expect(identity.clearAllCachedAuthTokens).not.toHaveBeenCalled();
  });

  it('invalidates an expired UserInfo token and validates the silently recovered token', async () => {
    const { auth, identity } = setup();
    await auth.connect();
    let token = 'expired-token';
    identity.getAuthToken.mockImplementation(async () => ({
      token, grantedScopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE],
    }));
    identity.removeCachedAuthToken.mockImplementation(async () => { token = 'fresh-token'; });
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      new Headers(init?.headers).get('Authorization') === 'Bearer expired-token'
        ? new Response('{}', { status: 401 })
        : new Response(JSON.stringify({ sub: 'account' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await auth.getIdentityContext()).toEqual({ token: 'fresh-token', sub: 'account' });
    expect(identity.removeCachedAuthToken).toHaveBeenCalledWith({ token: 'expired-token' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(identity.clearAllCachedAuthTokens).not.toHaveBeenCalled();
  });

  it('does not persist a reconnection block after two rejected UserInfo tokens', async () => {
    const { auth, identity, area } = setup();
    await auth.connect();
    const fetchMock = vi.fn(async () => new Response('{}', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(auth.getIdentityContext()).rejects.toMatchObject({ status: 'ERROR', reason: 'USERINFO_HTTP_401' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(identity.removeCachedAuthToken).toHaveBeenCalledTimes(2);
    expect(await auth.getConnectionStatus()).toMatchObject({ status: 'CONNECTED' });
    expect(area.data[GOOGLE_AUTH_STORAGE_KEY]).not.toHaveProperty('calendarAuthorizationRejected');
    expect(identity.getAuthToken.mock.calls.filter(([details]) => details?.interactive)).toHaveLength(1);
  });

  it('does not invalidate tokens on a UserInfo network failure or log sensitive error text', async () => {
    const { auth, identity } = setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await auth.connect();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network private-token cookie-secret'); }));
    await expect(auth.getIdentityContext()).rejects.toMatchObject({ status: 'ERROR', reason: 'NETWORK_ERROR' });
    expect(identity.removeCachedAuthToken).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private-token');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('cookie-secret');
    expect(JSON.stringify(warn.mock.calls)).toContain('NETWORK_ERROR');
    expect(JSON.stringify(warn.mock.calls)).toContain('USERINFO_FAILED');
  });

  it('requires user action only when Chrome Identity cannot get a token silently, then recovers', async () => {
    const { auth, identity } = setup();
    await auth.connect();
    identity.getAuthToken.mockRejectedValueOnce(new Error('OAuth2 not granted or revoked'));
    expect(await auth.getConnectionStatus()).toMatchObject({ status: 'AUTHORIZATION_REQUIRED' });
    expect(await auth.getConnectionStatus()).toMatchObject({ status: 'CONNECTED' });
    expect(identity.getAuthToken.mock.calls.filter(([details]) => details?.interactive)).toHaveLength(1);
    expect(identity.removeCachedAuthToken).not.toHaveBeenCalled();
  });

  it.each([
    ['HTTP 403: required permission missing', 'ACCESS_DENIED'],
    ['HTTP 429: retry required', 'RATE_LIMIT'],
    ['network connection failed', 'NETWORK_ERROR'],
  ])('does not classify a token request error as expired authorization: %s', async (message, reason) => {
    const { auth, identity } = setup();
    await auth.connect();
    identity.getAuthToken.mockRejectedValueOnce(new Error(message));
    await expect(auth.getAccessToken()).rejects.toMatchObject({ status: 'ERROR', reason });
    expect(identity.removeCachedAuthToken).not.toHaveBeenCalled();
    expect(identity.clearAllCachedAuthTokens).not.toHaveBeenCalled();
  });

  it('surfaces configuration, test-user and network errors without logging raw details', async () => {
    const { auth, identity } = setup();
    identity.getAuthToken.mockRejectedValueOnce(new Error('invalid_client'));
    expect(await auth.connect()).toMatchObject({ status: 'ERROR', message: expect.stringContaining('Client ID') });
    identity.getAuthToken.mockRejectedValueOnce(new Error('access_denied'));
    expect(await auth.connect()).toMatchObject({ status: 'AUTHORIZATION_DENIED', message: expect.stringContaining('prueba') });
    identity.getAuthToken.mockRejectedValueOnce(new Error('network error'));
    expect(await auth.connect()).toMatchObject({ status: 'ERROR', message: expect.stringContaining('conexión') });
    identity.getAuthToken.mockRejectedValueOnce(new Error('unexpected identity failure'));
    expect(await auth.getConnectionStatus()).toMatchObject({ status: 'ERROR', message: expect.stringContaining('comprobar') });
  });

  it('keeps intent disconnected if cache clearing fails', async () => {
    const { auth, identity, service } = setup();
    await auth.connect();
    identity.clearAllCachedAuthTokens.mockRejectedValueOnce(new Error('cache failure'));
    expect(await auth.disconnect()).toMatchObject({ status: 'ERROR', connectionRequested: false });
    identity.getAuthToken.mockClear();
    expect(await service().getConnectionStatus()).toMatchObject({ status: 'ERROR', connectionRequested: false });
    expect(identity.getAuthToken).not.toHaveBeenCalled();
  });

  it('does not reconnect if disconnected while the authorization prompt is open', async () => {
    const { auth, identity, area } = setup();
    let resolve!: (result: chrome.identity.GetAuthTokenResult) => void;
    identity.getAuthToken.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const connecting = auth.connect();
    await vi.waitFor(() => expect(identity.getAuthToken).toHaveBeenCalled());
    await auth.disconnect();
    resolve({ token: 'private-token', grantedScopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE] });
    expect(await connecting).toMatchObject({ status: 'DISCONNECTED' });
    expect(identity.clearAllCachedAuthTokens).toHaveBeenCalledTimes(1);
    expect(identity.removeCachedAuthToken).toHaveBeenCalledWith({ token: 'private-token' });
    expect(area.data[GOOGLE_AUTH_STORAGE_KEY]).toMatchObject({ status: 'DISCONNECTED', connectionRequested: false });
  });

  it('does not open a prompt if disconnected before the connection starts', async () => {
    const { auth, identity } = setup();
    const connecting = auth.connect();
    await auth.disconnect();
    expect(await connecting).toMatchObject({ status: 'DISCONNECTED' });
    expect(identity.getAuthToken).not.toHaveBeenCalled();
  });

  it('discards a non-interactive token that arrives after disconnect', async () => {
    const { auth, identity } = setup();
    await auth.connect();
    let resolve!: (result: chrome.identity.GetAuthTokenResult) => void;
    identity.getAuthToken.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const token = auth.getAccessToken();
    await vi.waitFor(() => expect(identity.getAuthToken).toHaveBeenCalledTimes(2));
    await auth.disconnect();
    resolve({ token: 'private-token', grantedScopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE] });
    await expect(token).rejects.toMatchObject({ status: 'DISCONNECTED' });
    expect(identity.removeCachedAuthToken).toHaveBeenCalledWith({ token: 'private-token' });
  });
});

describe('Google authorization messaging', () => {
  it('accepts only the popup and persists completion even if its response is ignored', async () => {
    const { auth, identity, area } = setup();
    let resolve!: (result: chrome.identity.GetAuthTokenResult) => void;
    identity.getAuthToken.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const handle = createBackgroundHandler({
      storage: new StorageService(area),
      googleAuth: auth,
      tabs: { query: async () => [], sendMessage: async () => undefined },
      extensionId: 'ext',
      extensionBaseUrl: 'chrome-extension://ext/',
    });
    const popup = { id: 'ext', url: 'chrome-extension://ext/index.html' };
    for (const type of ['CONNECT_GOOGLE', 'DISCONNECT_GOOGLE', 'GET_GOOGLE_AUTH_STATUS']) {
      expect(handle({ type }, { ...popup, tab: { id: 1 } })).toBeUndefined();
      expect(handle({ type }, { id: 'ext', url: 'chrome-extension://ext/other.html' })).toBeUndefined();
      expect(handle({ type }, { ...popup, id: 'other' })).toBeUndefined();
    }
    const ignoredResponse = handle({ type: 'CONNECT_GOOGLE' }, popup);
    await vi.waitFor(() => expect(identity.getAuthToken).toHaveBeenCalled());
    expect(await handle({ type: 'GET_GOOGLE_AUTH_STATUS' }, popup)).toMatchObject({ status: 'CONNECTING' });
    resolve({ token: 'private-token', grantedScopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE] });
    await ignoredResponse;
    expect(area.data[GOOGLE_AUTH_STORAGE_KEY]).toMatchObject({ status: 'CONNECTED' });
    expect(JSON.stringify(area.data)).not.toContain('private-token');
  });
});
