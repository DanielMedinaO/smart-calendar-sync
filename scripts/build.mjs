import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'vite';
import { extensionConfig } from './extension-config.mjs';

const { outDir, manifest } = extensionConfig(process.argv[2]);

for (const mode of ['production', 'content', 'action']) {
  await build({ mode, build: { outDir } });
}

writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
