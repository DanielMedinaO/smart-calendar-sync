import type { StorageArea } from './storage.service';

const KEY = 'schoolpackHmacKey';
const LINK = 'authorizedSyncDestination';
const CONTEXT = 'authorizedSyncContext';
const HEX_256 = /^[a-f0-9]{64}$/;

export interface SyncDestination {
  googleSub: string;
  studentFingerprint: string;
}

function isDestination(value: unknown): value is SyncDestination {
  return typeof value === 'object' && value !== null &&
    'googleSub' in value && typeof value.googleSub === 'string' && value.googleSub.length > 0 &&
    'studentFingerprint' in value && typeof value.studentFingerprint === 'string' &&
    HEX_256.test(value.studentFingerprint);
}

function isLegacyDestination(value: unknown): boolean {
  return typeof value === 'object' && value !== null &&
    'googleSub' in value && typeof value.googleSub === 'string' && value.googleSub.length > 0 &&
    (!('studentFingerprint' in value) || value.studentFingerprint === undefined);
}

export class AccountLinkingService {
  readonly #storage: StorageArea;
  #key: Promise<CryptoKey> | undefined;

  constructor(storage: StorageArea) {
    this.#storage = storage;
  }

  async #getKey(): Promise<CryptoKey> {
    this.#key ??= (async () => {
      let value = (await this.#storage.get(KEY))[KEY];
      if (value === undefined) {
        value = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
        await this.#storage.set({ [KEY]: value });
        if ((await this.#storage.get(KEY))[KEY] !== value) throw new Error('No se pudo guardar la clave local.');
      }
      if (typeof value !== 'string' || !HEX_256.test(value)) throw new Error('La clave local de identidad es inválida.');
      const bytes = new Uint8Array(value.match(/../g)!.map((byte) => Number.parseInt(byte, 16)));
      return crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    })().catch((error: unknown) => {
      this.#key = undefined;
      throw error;
    });
    return this.#key;
  }

  async fingerprint(documentNumber: string): Promise<string> {
    if (!/^[A-Za-z0-9]{3,40}$/.test(documentNumber)) throw new Error('El identificador de SchoolPack no es válido.');
    const signature = await crypto.subtle.sign('HMAC', await this.#getKey(),
      new TextEncoder().encode(`schoolpack-student:v1:${documentNumber.toUpperCase()}`));
    return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  async get(): Promise<SyncDestination | null> {
    const value = (await this.#storage.get(LINK))[LINK];
    if (value === undefined) return null;
    // Link saved by an earlier version without a valid student fingerprint: not authorized,
    // but left in storage; the next confirmed sync overwrites it.
    if (isLegacyDestination(value)) return null;
    if (!isDestination(value)) throw new Error('La autorización de sincronización almacenada es inválida.');
    return value;
  }

  async matches(destination: SyncDestination): Promise<boolean> {
    const saved = await this.get();
    return saved?.googleSub === destination.googleSub && saved.studentFingerprint === destination.studentFingerprint;
  }

  async authorize(destination: SyncDestination): Promise<void> {
    if (!isDestination(destination)) throw new Error('El destino de sincronización es inválido.');
    await this.#storage.remove(CONTEXT);
    await this.#storage.set({ [LINK]: destination });
    if (!await this.matches(destination)) throw new Error('No se pudo guardar la autorización de sincronización.');
  }

  async unlink(): Promise<void> {
    await this.#storage.remove([LINK, CONTEXT]);
  }

  async context(destination: SyncDestination, create: boolean): Promise<string | null> {
    if (!await this.matches(destination)) return null;
    let value = (await this.#storage.get(CONTEXT))[CONTEXT];
    if (value === undefined && create) {
      value = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
      await this.#storage.set({ [CONTEXT]: value });
    }
    if (value === undefined) return null;
    if (typeof value !== 'string' || !HEX_256.test(value)) throw new Error('El contexto de sincronización almacenado es inválido.');
    if (!await this.matches(destination) || (await this.#storage.get(CONTEXT))[CONTEXT] !== value) return null;
    return value;
  }
}
