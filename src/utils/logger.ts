const PREFIX = '[Smart Calendar Sync]';

/** Minimal logger. Callers must never pass tokens or personal data. */
export const logger = {
  info: (message: string): void => console.info(`${PREFIX} ${message}`),
  warn: (message: string): void => console.warn(`${PREFIX} ${message}`),
  error: (message: string): void => console.error(`${PREFIX} ${message}`),
};
