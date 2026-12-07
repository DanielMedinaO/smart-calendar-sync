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

interface IdentityApi {
  getAuthToken(details: chrome.identity.TokenDetails): Promise<chrome.identity.GetAuthTokenResult>;
  removeCachedAuthToken(details: chrome.identity.InvalidTokenDetails): Promise<void>;
  clearAllCachedAuthTokens(): Promise<void>;
}

export class GoogleAuthError extends Error {
  readonly status: GoogleAuthStatus;

  constructor(status: GoogleAuthStatus, message: string) {
    super(message);
    this.status = status;
  }
}

function describeError(error: unknown, interactive: boolean): GoogleAuthError {
  if (error instanceof GoogleAuthError) return error;
  const text = error instanceof Error ? error.message.toLowerCase() : '';
  if (/client|bad client|invalid_client|extension id|not registered|redirect_uri/.test(text)) {
    return new GoogleAuthError('ERROR', 'La configuración de Google no es válida. Comprueba el Client ID y el ID de la extensión.');
  }
  if (/access_denied|not authorized|not a test user|403|verification/.test(text)) {
    return new GoogleAuthError('AUTHORIZATION_DENIED', 'Google denegó el acceso. Si la aplicación está en prueba, comprueba que tu cuenta sea usuario de prueba.');
  }
  if (/cancel|denied|rejected|did not approve|user refused/.test(text)) {
    return new GoogleAuthError('AUTHORIZATION_DENIED', 'Se canceló o rechazó la autorización de Google. Vuelve a intentarlo.');
  }
  if (/network|connection|offline|internet/.test(text)) {
    return new GoogleAuthError('ERROR', 'No se pudo conectar con Google. Comprueba tu conexión e inténtalo de nuevo.');
  }
  if (/sign.?in|signed in|login|interaction|required|no grant|not granted|no account|invalid_grant/.test(text)) {
    return new GoogleAuthError('AUTHORIZATION_REQUIRED', 'Inicia sesión en Chrome y vuelve a conectar tu cuenta de Google.');
  }
  return new GoogleAuthError('ERROR', interactive
    ? 'No se pudo completar la autorización de Google. Comprueba la sesión y la configuración de la aplicación.'
    : 'No se pudo comprobar la autorización de Google. Vuelve a intentarlo.');
}

export class GoogleAuthService {
  readonly #identity: IdentityApi;
  readonly #storage: StorageArea;
  #queue: Promise<unknown> = Promise.resolve();
  #generation = 0;
  #connecting: Promise<GoogleAuthState> | undefined;
  #disconnecting: Promise<GoogleAuthState> | undefined;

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
    try {
      const result = await this.#identity.getAuthToken({ interactive, scopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE] });
      if (typeof result.token !== 'string' || result.token.trim().length === 0) {
        throw new GoogleAuthError('AUTHORIZATION_REQUIRED', 'Google no proporcionó un token válido. Vuelve a conectar tu cuenta.');
      }
      if (result.grantedScopes !== undefined &&
          ![GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE].every((scope) => result.grantedScopes?.includes(scope))) {
        await this.#identity.removeCachedAuthToken({ token: result.token });
        throw new GoogleAuthError('INSUFFICIENT_SCOPES', 'No se concedió el permiso de Google Calendar requerido. Vuelve a conectar y acepta el permiso.');
      }
      if (result.grantedScopes === undefined) {
        await this.#identity.removeCachedAuthToken({ token: result.token });
        throw new GoogleAuthError('INSUFFICIENT_SCOPES', 'No se pudieron comprobar los permisos concedidos. Vuelve a conectar tu cuenta.');
      }
      return result.token;
    } catch (error) {
      throw describeError(error, interactive);
    }
  }

  async #finish(generation: number, error?: GoogleAuthError): Promise<GoogleAuthState> {
    return this.#serial(async () => {
      const state = await this.#read();
      if (generation !== this.#generation || !state.connectionRequested) return state;
      if (state.calendarAuthorizationRejected) return state;
      if (state.status === (error?.status ?? 'CONNECTED') && state.message === (error?.message ?? null)) return state;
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
      try {
        await this.#token(true);
      } catch (error) {
        return this.#finish(generation, describeError(error, true));
      }
      if (generation !== this.#generation) {
        await this.#identity.clearAllCachedAuthTokens();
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
    const state = await this.#serial(() => this.#read());
    if (!state.connectionRequested) {
      throw new GoogleAuthError('DISCONNECTED', 'Conecta tu cuenta de Google antes de continuar.');
    }
    if (state.calendarAuthorizationRejected) {
      throw new GoogleAuthError('AUTHORIZATION_REQUIRED', state.message ?? 'Vuelve a conectar tu cuenta de Google.');
    }

    if (this.#connecting) {
      throw new GoogleAuthError('CONNECTING', 'La autorización de Google está en curso.');
    }
    let token: string;
    try {
      token = await this.#token(false);
    } catch (error) {
      const authError = describeError(error, false);
      await this.#finish(generation, authError);
      throw authError;
    }
    const current = await this.#finish(generation);
    if (generation !== this.#generation || !current.connectionRequested) {
      await this.#identity.removeCachedAuthToken({ token });
      throw new GoogleAuthError('DISCONNECTED', 'La cuenta de Google está desconectada.');
    }
    if (current.calendarAuthorizationRejected) {
      throw new GoogleAuthError('AUTHORIZATION_REQUIRED', current.message ?? 'Vuelve a conectar tu cuenta de Google.');
    }
    return token;
  }

  /** The returned token and subject belong together and must stay in the background. */
  async getIdentityContext(): Promise<{ token: string; sub: string }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const generation = this.#generation;
      const token = await this.getAccessToken();
      let response: Response;
      try {
        response = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        throw new GoogleAuthError('ERROR', 'No se pudo verificar la identidad de Google. Comprueba tu conexión.');
      }
      if (response.status === 401) {
        if (attempt === 0) {
          await this.invalidateToken(token);
          continue;
        }
        await this.rejectCalendarAuthorization(token);
        throw new GoogleAuthError('AUTHORIZATION_REQUIRED', 'Google requiere una nueva autorización. Vuelve a conectar tu cuenta.');
      }
      if (response.status === 429 || response.status >= 500) {
        throw new GoogleAuthError('ERROR', 'No se pudo verificar la identidad de Google temporalmente. Vuelve a intentarlo.');
      }
      if (!response.ok) {
        throw new GoogleAuthError('AUTHORIZATION_REQUIRED', 'No se pudo verificar la identidad de Google. Vuelve a conectar tu cuenta.');
      }
      let value: unknown;
      try { value = await response.json(); } catch {
        throw new GoogleAuthError('AUTHORIZATION_REQUIRED', 'Google no proporcionó una identidad válida. Vuelve a conectar tu cuenta.');
      }
      if (typeof value !== 'object' || value === null || !('sub' in value) ||
          typeof value.sub !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(value.sub)) {
        throw new GoogleAuthError('AUTHORIZATION_REQUIRED', 'Google no proporcionó una identidad válida. Vuelve a conectar tu cuenta.');
      }
      const state = await this.#serial(() => this.#read());
      if (generation !== this.#generation || !state.connectionRequested) {
        await this.#identity.removeCachedAuthToken({ token });
        throw new GoogleAuthError('DISCONNECTED', 'La cuenta de Google está desconectada.');
      }
      return { token, sub: value.sub };
    }
    throw new GoogleAuthError('AUTHORIZATION_REQUIRED', 'Vuelve a conectar tu cuenta de Google.');
  }

  async getConnectionStatus(): Promise<GoogleAuthState> {
    if (this.#disconnecting) return this.#disconnecting;
    if (this.#connecting) {
      return { connectionRequested: true, status: 'CONNECTING', message: null };
    }
    const state = await this.#serial(() => this.#read());
    if (!state.connectionRequested) return state;
    if (state.calendarAuthorizationRejected) return state;
    try {
      await this.getAccessToken();
    } catch (error) {
      if (!(error instanceof GoogleAuthError)) throw error;
    }
    return this.#serial(() => this.#read());
  }

  async invalidateToken(token: string): Promise<void> {
    if (!token.trim()) throw new GoogleAuthError('ERROR', 'No se puede invalidar un token vacío.');
    const generation = this.#generation;
    await this.#identity.removeCachedAuthToken({ token });
    await this.#finish(generation, new GoogleAuthError('AUTHORIZATION_REQUIRED', 'La autorización de Google debe comprobarse de nuevo.'));
  }

  async rejectCalendarAuthorization(token: string): Promise<void> {
    const generation = this.#generation;
    await this.#identity.removeCachedAuthToken({ token });
    await this.#serial(async () => {
      const state = await this.#read();
      if (generation !== this.#generation || !state.connectionRequested) return;
      await this.#write({
        connectionRequested: true, status: 'AUTHORIZATION_REQUIRED',
        message: 'Google Calendar requiere una nueva autorización. Vuelve a conectar tu cuenta.',
        calendarAuthorizationRejected: true,
      });
    });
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
