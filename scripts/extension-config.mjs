import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export function extensionConfig(environment) {
  const manifest = JSON.parse(readFileSync('manifest.json', 'utf8'));

  if (environment === 'dev') {
    return { outDir: 'dist', archiveSuffix: '-dev', manifest };
  }
  if (environment !== 'prod') {
    throw new Error('El entorno debe ser dev o prod.');
  }

  const production = JSON.parse(readFileSync('scripts/production.json', 'utf8'));
  const key = Buffer.from(production.key, 'base64');
  const extensionId = createHash('sha256').update(key).digest('hex').slice(0, 32)
    .replace(/[0-9a-f]/g, (digit) => 'abcdefghijklmnop'[Number.parseInt(digit, 16)]);
  if (extensionId !== production.extensionId) {
    throw new Error(`La clave pública genera ${extensionId}, se esperaba ${production.extensionId}.`);
  }

  manifest.key = production.key;
  manifest.oauth2.client_id = production.clientId;
  return { outDir: 'dist-production', archiveSuffix: '', manifest };
}
