import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { extensionConfig } from './extension-config.mjs';

const { outDir, archiveSuffix, manifest: expectedManifest } = extensionConfig(process.argv[2]);
const source = resolve(outDir);
const manifest = JSON.parse(readFileSync(resolve(source, 'manifest.json'), 'utf8'));
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));

if (manifest.manifest_version !== 3 || manifest.version !== version || !/^\d+(\.\d+){1,3}$/.test(version)) {
  throw new Error('La versión del manifest MV3 debe coincidir con package.json.');
}

if (!isDeepStrictEqual(manifest, expectedManifest)) {
  throw new Error(`El manifest de ${outDir} no coincide con la configuración del entorno.`);
}

const assets = readdirSync(resolve(source, 'assets'));
if (assets.length === 0 || assets.some((file) => !/^[\w.-]+\.(js|css)$/.test(file))) {
  throw new Error(`${outDir}/assets contiene archivos inesperados.`);
}
const files = [
  'manifest.json',
  'index.html',
  'background.js',
  'content.js',
  'action-content.js',
  'icons/icon-16.png',
  'icons/icon-48.png',
  'icons/icon-128.png',
  'icons/logo.svg',
  'icons/google.svg',
  ...assets.map((file) => `assets/${file}`),
].sort();

for (const file of files) {
  const path = resolve(source, file);
  if (!lstatSync(path).isFile()) throw new Error(`Archivo inválido: ${file}`);
  if (file.endsWith('.js') && readFileSync(path, 'utf8').includes('[SmartSync]')) {
    throw new Error(`El paquete contiene logs de desarrollo: ${file}`);
  }
}
const archive = resolve(`smart-calendar-sync-${version}${archiveSuffix}.zip`);
rmSync(archive, { force: true });
execFileSync('zip', ['-q', '-X', archive, ...files], { cwd: source, stdio: 'inherit' });
execFileSync('unzip', ['-tq', archive], { stdio: 'inherit' });
console.log(archive);
