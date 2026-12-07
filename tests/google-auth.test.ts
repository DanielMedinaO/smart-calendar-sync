import { describe, expect, it, vi } from 'vitest';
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
    expect(await auth.connect()).toMatchObject({ status: 'AUTHORIZATION_REQUIRED' });
    identity.getAuthToken.mockResolvedValueOnce({ token: 'private-token', grantedScopes: [] });
    expect(await auth.connect()).toMatchObject({ status: 'INSUFFICIENT_SCOPES' });
    expect(identity.removeCachedAuthToken).toHaveBeenCalledWith({ token: 'private-token' });
  });

  it('rejects a token when Chrome does not report granted scopes', async () => {
    const { auth, identity } = setup();
    identity.getAuthToken.mockResolvedValueOnce({ token: 'private-token' });
    expect(await auth.connect()).toMatchObject({ status: 'INSUFFICIENT_SCOPES' });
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

  it('invalidates an individual token and marks authorization for rechecking', async () => {
    const { auth, identity, area } = setup();
    await auth.connect();
    await auth.invalidateToken('private-token');
    expect(identity.removeCachedAuthToken).toHaveBeenCalledWith({ token: 'private-token' });
    expect(area.data[GOOGLE_AUTH_STORAGE_KEY]).toMatchObject({ status: 'AUTHORIZATION_REQUIRED' });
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
    expect(identity.clearAllCachedAuthTokens).toHaveBeenCalledTimes(2);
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
