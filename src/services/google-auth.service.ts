import {
  DISCONNECTED_GOOGLE_AUTH,
  GOOGLE_AUTH_STORAGE_KEY,
  GOOGLE_CALENDAR_SCOPE,
  GOOGLE_OPENID_SCOPE,
  isGoogleAuthState,
  type GoogleAuthState,
  type GoogleAuthStatus,
} from '../models/google-auth.model';
import type { StorageArea } from './storage.service';
import { logger } from '../utils/logger';

interface IdentityApi {
  getAuthToken(details: chrome.identity.TokenDetails): Promise<chrome.identity.GetAuthTokenResult>;
  removeCachedAuthToken(details: chrome.identity.InvalidTokenDetails): Promise<void>;
  clearAllCachedAuthTokens(): Promise<void>;
}

export class GoogleAuthError extends Error {
  readonly status: GoogleAuthStatus;
  readonly reason: string;

  constructor(status: GoogleAuthStatus, message: string, reason = 'UNEXPECTED') {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

function describeError(error: unknown, interactive: boolean): GoogleAuthError {
  if (error instanceof GoogleAuthError) return error;
  const text = error instanceof Error ? error.message.toLowerCase() : '';
  if (/network|connection|offline|internet|timed? ?out/.test(text)) {
    return new GoogleAuthError('ERROR', 'No se pudo conectar con Google. Comprueba tu conexión e inténtalo de nuevo.', 'NETWORK_ERROR');
  }
  if (/client|bad client|invalid_client|extension id|not registered|redirect_uri/.test(text)) {
    return new GoogleAuthError('ERROR', 'La configuración de Google no es válida. Comprueba el Client ID y el ID de la extensión.', 'CLIENT_CONFIGURATION');
  }
  if (/429|rate.?limit|quota/.test(text)) {
    return new GoogleAuthError('ERROR', 'Google limita temporalmente las solicitudes. Vuelve a intentarlo.', 'RATE_LIMIT');
  }
  if (/403/.test(text)) {
    return new GoogleAuthError('ERROR', 'Google denegó la solicitud de acceso. Comprueba los permisos y vuelve a intentarlo.', 'ACCESS_DENIED');
  }
  if (/sign.?in|signed in|login|interaction.{0,30}required|no grant|not granted|no account|invalid_grant|revoked/.test(text)) {
    return new GoogleAuthError('AUTHORIZATION_REQUIRED', 'Inicia sesión en Chrome y vuelve a conectar tu cuenta de Google.', 'INTERACTION_REQUIRED');
  }
  if (/access_denied|not authorized|not a test user|403|verification|cancel|denied|rejected|did not approve|user refused/.test(text)) {
    return interactive
      ? new GoogleAuthError('AUTHORIZATION_DENIED', 'Google denegó o canceló el acceso. Comprueba la autorización y vuelve a intentarlo.', 'CONSENT_DENIED')
      : new GoogleAuthError('ERROR', 'Google denegó la solicitud de acceso. Comprueba los permisos y vuelve a intentarlo.', 'ACCESS_DENIED');
  }
  return new GoogleAuthError('ERROR', interactive
    ? 'No se pudo completar la autorización de Google. Comprueba la sesión y la configuración de la aplicación.'
    : 'No se pudo comprobar la autorización de Google. Vuelve a intentarlo.', 'TOKEN_REQUEST_ERROR');
}

export class GoogleAuthService {
  readonly #identity: IdentityApi;
  readonly #storage: StorageArea;
  #queue: Promise<unknown> = Promise.resolve();
  #generation = 0;
  #connecting: Promise<GoogleAuthState> | undefined;
  #disconnecting: Promise<GoogleAuthState> | undefined;
  #tokenEpoch = 0;
  #invalidation: Promise<void> = Promise.resolve();
  #tokenRequest: { generation: number; epoch: number; promise: Promise<string> } | undefined;

  constructor(identity: IdentityApi, storage: StorageArea) {
    this.#identity = identity;
    this.#storage = storage;
  }

  #serial<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(task, task);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  async #read(): Promise<GoogleAuthState> {
    const stored = await this.#storage.get(GOOGLE_AUTH_STORAGE_KEY);
    const state = stored[GOOGLE_AUTH_STORAGE_KEY];
    if (state === undefined) return { ...DISCONNECTED_GOOGLE_AUTH };
    if (!isGoogleAuthState(state)) throw new Error('Invalid stored Google authorization state');
    return state;
  }

  async #write(state: GoogleAuthState): Promise<GoogleAuthState> {
    await this.#storage.set({ [GOOGLE_AUTH_STORAGE_KEY]: state });
    return state;
  }

  async #token(interactive: boolean): Promise<string> {
    logger.info(`TOKEN_REQUEST_STARTED modo=${interactive ? 'interactive' : 'noninteractive'}`);
    try {
      const result = await this.#identity.getAuthToken({ interactive, scopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE] });
      if (typeof result.token !== 'string' || result.token.trim().length === 0) {
        throw new GoogleAuthError('ERROR', 'Google no proporcionó un token válido. Vuelve a intentarlo.', 'EMPTY_TOKEN');
      }
      if (result.grantedScopes !== undefined &&
          ![GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE].every((scope) => result.grantedScopes?.includes(scope))) {
        throw new GoogleAuthError('INSUFFICIENT_SCOPES', 'No se concedió el permiso de Google Calendar requerido. Vuelve a conectar y acepta el permiso.', 'SCOPE_MISSING');
      }
      if (result.grantedScopes === undefined) logger.warn('TOKEN_AVAILABLE motivo=SCOPES_UNREPORTED');
      else logger.info('TOKEN_AVAILABLE motivo=SCOPES_VERIFIED');
      return result.token;
    } catch (error) {
      const described = describeError(error, interactive);
      logger.warn(`TOKEN_REQUEST_FAILED codigo=${described.status} motivo=${described.reason}`);
      if (described.status === 'AUTHORIZATION_REQUIRED') logger.warn(`AUTHORIZATION_REQUIRED motivo=${described.reason}`);
      if (described.status === 'INSUFFICIENT_SCOPES') logger.warn(`INSUFFICIENT_SCOPES motivo=${described.reason}`);
      if (described.reason === 'NETWORK_ERROR') logger.warn('NETWORK_ERROR origen=IDENTITY motivo=TOKEN_REQUEST');
      throw described;
    }
  }

  async #finish(generation: number, error?: GoogleAuthError, epoch?: number): Promise<GoogleAuthState> {
    return this.#serial(async () => {
      const state = await this.#read();
      if (generation !== this.#generation || !state.connectionRequested ||
          (epoch !== undefined && epoch !== this.#tokenEpoch)) return state;
      if (state.calendarAuthorizationRejected === undefined &&
          state.status === (error?.status ?? 'CONNECTED') && state.message === (error?.message ?? null)) return state;
      return this.#write({
        connectionRequested: true,
        status: error?.status ?? 'CONNECTED',
        message: error?.message ?? null,
      });
    });
  }

  connect(): Promise<GoogleAuthState> {
    if (this.#connecting) return this.#connecting;
    const generation = ++this.#generation;
    const run = async (): Promise<GoogleAuthState> => {
      if (this.#disconnecting) await this.#disconnecting;
      if (generation !== this.#generation) return this.#serial(() => this.#read());
      await this.#serial(() => this.#write({ connectionRequested: true, status: 'CONNECTING', message: null }));
      if (generation !== this.#generation) return this.#serial(() => this.#read());
      let token: string;
      try {
        token = await this.#token(true);
      } catch (error) {
        return this.#finish(generation, describeError(error, true));
      }
      if (generation !== this.#generation) {
        const state = await this.#serial(() => this.#read());
        if (!state.connectionRequested) await this.#identity.removeCachedAuthToken({ token });
      }
      return this.#finish(generation);
    };
    const pending = run();
    this.#connecting = pending;
    void pending.finally(() => {
      if (this.#connecting === pending) this.#connecting = undefined;
    }).catch(() => undefined);
    return pending;
  }

  async getAccessToken(): Promise<string> {
    const generation = this.#generation;
    for (let attempt = 0; attempt < 3; attempt++) {
      const barrier = this.#invalidation;
      try {
        await barrier;
      } catch (error) {
        if (error instanceof GoogleAuthError) await this.#finish(generation, error);
        throw error;
      }
      const state = await this.#serial(() => this.#read());
      if (!state.connectionRequested || generation !== this.#generation) {
        throw new GoogleAuthError('DISCONNECTED', 'La conexión de Google cambió. Vuelve a intentarlo.', 'CONNECTION_CHANGED');
      }
      if (this.#connecting) throw new GoogleAuthError('CONNECTING', 'La autorización de Google está en curso.', 'CONNECTING');
      if (barrier !== this.#invalidation) continue;
      const epoch = this.#tokenEpoch;
      if (!this.#tokenRequest || this.#tokenRequest.generation !== generation || this.#tokenRequest.epoch !== epoch) {
        const promise = this.#token(false);
        const request = { generation, epoch, promise };
        this.#tokenRequest = request;
        void promise.finally(() => {
          if (this.#tokenRequest === request) this.#tokenRequest = undefined;
        }).catch(() => undefined);
      }
      let token: string;
      try {
        token = await this.#tokenRequest.promise;
      } catch (error) {
        if (epoch !== this.#tokenEpoch && generation === this.#generation) continue;
        const authError = describeError(error, false);
        await this.#finish(generation, authError, epoch);
        if (epoch !== this.#tokenEpoch && generation === this.#generation) continue;
        throw authError;
      }
      if (epoch !== this.#tokenEpoch && generation === this.#generation) continue;
      const current = await this.#finish(generation, undefined, epoch);
      if (generation !== this.#generation || !current.connectionRequested) {
        if (!current.connectionRequested) await this.#identity.removeCachedAuthToken({ token });
        throw new GoogleAuthError('DISCONNECTED', 'La conexión de Google cambió. Vuelve a intentarlo.', 'CONNECTION_CHANGED');
      }
      if (epoch !== this.#tokenEpoch) continue;
      return token;
    }
    throw new GoogleAuthError('ERROR', 'No se pudo estabilizar la autorización de Google. Vuelve a intentarlo.', 'TOKEN_RACE');
  }

  /** The returned token and subject belong together and must stay in the background. */
  async getIdentityContext(): Promise<{ token: string; sub: string }> {
    let recovering = false;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const generation = this.#generation;
        const token = await this.getAccessToken();
        let response: Response;
        try {
          response = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
            headers: { Authorization: `Bearer ${token}` },
            redirect: 'error',
            signal: AbortSignal.timeout(15_000),
          });
        } catch {
          logger.warn('NETWORK_ERROR origen=USERINFO motivo=REQUEST_FAILED');
          logger.warn('USERINFO_FAILED codigo=NETWORK motivo=REQUEST_FAILED');
          throw new GoogleAuthError('ERROR', 'No se pudo verificar la identidad de Google. Comprueba tu conexión.', 'NETWORK_ERROR');
        }
        if (response.status === 401) {
          logger.warn(`USERINFO_FAILED codigo=HTTP_401 motivo=${attempt === 0 ? 'TOKEN_REJECTED' : 'RETRY_REJECTED'}`);
          recovering = true;
          await this.invalidateToken(token);
          if (attempt === 0) continue;
          throw new GoogleAuthError('ERROR', 'Google no pudo verificar la identidad después de renovar el token. Vuelve a intentarlo.', 'USERINFO_HTTP_401');
        }
        if (!response.ok) {
          logger.warn(`USERINFO_FAILED codigo=HTTP_${response.status} motivo=HTTP_ERROR`);
          throw new GoogleAuthError('ERROR', 'No se pudo verificar la identidad de Google. Vuelve a intentarlo.', `USERINFO_HTTP_${response.status}`);
        }
        let value: unknown;
        try { value = await response.json(); } catch {
          logger.warn('USERINFO_FAILED codigo=INVALID_RESPONSE motivo=INVALID_JSON');
          throw new GoogleAuthError('ERROR', 'Google no proporcionó una identidad válida. Vuelve a intentarlo.', 'USERINFO_INVALID_JSON');
        }
        if (typeof value !== 'object' || value === null || !('sub' in value) ||
            typeof value.sub !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(value.sub)) {
          logger.warn('USERINFO_FAILED codigo=INVALID_RESPONSE motivo=INVALID_SUBJECT');
          throw new GoogleAuthError('ERROR', 'Google no proporcionó una identidad válida. Vuelve a intentarlo.', 'USERINFO_INVALID_SUBJECT');
        }
        const state = await this.#serial(() => this.#read());
        if (generation !== this.#generation || !state.connectionRequested) {
          if (!state.connectionRequested) await this.#identity.removeCachedAuthToken({ token });
          throw new GoogleAuthError('DISCONNECTED', 'La cuenta de Google está desconectada.', 'CONNECTION_CHANGED');
        }
        if (recovering) logger.info('TOKEN_RECOVERY_SUCCEEDED origen=USERINFO motivo=IDENTITY_VERIFIED');
        return { token, sub: value.sub };
      }
      throw new GoogleAuthError('ERROR', 'No se pudo verificar la identidad de Google. Vuelve a intentarlo.', 'USERINFO_RETRY_EXHAUSTED');
    } catch (error) {
      if (recovering) logger.warn(`TOKEN_RECOVERY_FAILED origen=USERINFO codigo=${error instanceof GoogleAuthError ? error.status : 'ERROR'} motivo=${error instanceof GoogleAuthError ? error.reason : 'UNEXPECTED'}`);
      throw error;
    }
  }

  async getConnectionStatus(): Promise<GoogleAuthState> {
    if (this.#disconnecting) return this.#disconnecting;
    if (this.#connecting) {
      return { connectionRequested: true, status: 'CONNECTING', message: null };
    }
    const state = await this.#serial(() => this.#read());
    if (!state.connectionRequested) return state;
    try {
      await this.getAccessToken();
    } catch (error) {
      if (!(error instanceof GoogleAuthError)) throw error;
    }
    return this.#serial(() => this.#read());
  }

  async invalidateToken(token: string): Promise<void> {
    if (!token.trim()) throw new GoogleAuthError('ERROR', 'No se puede invalidar un token vacío.', 'EMPTY_TOKEN');
    this.#tokenEpoch++;
    const operation = this.#invalidation.then(async () => {
      try {
        await this.#identity.removeCachedAuthToken({ token });
        logger.info('TOKEN_INVALIDATED codigo=HTTP_401 motivo=TOKEN_REJECTED');
      } catch {
        logger.error('TOKEN_RECOVERY_FAILED codigo=ERROR motivo=CACHE_INVALIDATION_FAILED');
        throw new GoogleAuthError('ERROR', 'No se pudo actualizar el token de Google. Vuelve a intentarlo.', 'CACHE_INVALIDATION_FAILED');
      }
    });
    this.#invalidation = operation;
    try {
      await operation;
    } finally {
      if (this.#invalidation === operation) this.#invalidation = Promise.resolve();
    }
  }

  disconnect(): Promise<GoogleAuthState> {
    if (this.#disconnecting) return this.#disconnecting;
    this.#generation += 1;
    const pending = (async () => {
      const state = await this.#serial(() => this.#write({ ...DISCONNECTED_GOOGLE_AUTH }));
      try {
        await this.#identity.clearAllCachedAuthTokens();
      } catch {
        return this.#serial(() => this.#write({
          connectionRequested: false,
          status: 'ERROR',
          message: 'Se desactivó la conexión local, pero no se pudo limpiar la caché de Google. Vuelve a intentarlo.',
        }));
      }
      return state;
    })();
    this.#disconnecting = pending;
    void pending.finally(() => {
      if (this.#disconnecting === pending) this.#disconnecting = undefined;
    }).catch(() => undefined);
    return pending;
  }
}
