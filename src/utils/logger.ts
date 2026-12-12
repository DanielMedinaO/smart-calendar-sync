const PREFIX = '[SmartSync]';

/** Minimal logger. Callers must never pass tokens or personal data. */
export const logger = {
  info: (message: string): void => { if (!import.meta.env.PROD) console.info(`${PREFIX} ${message}`); },
  warn: (message: string): void => { if (!import.meta.env.PROD) console.warn(`${PREFIX} ${message}`); },
  error: (message: string): void => { if (!import.meta.env.PROD) console.error(`${PREFIX} ${message}`); },
};
