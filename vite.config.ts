import { defineConfig } from 'vitest/config'

/**
 * Three builds share this config (see the "build" script):
 *  - default mode: popup (index.html) + background service worker (ES module).
 *  - "content" and "action" modes: standalone content scripts with no imports/exports.
 *    It is built separately so the bundler never extracts shared chunks into it.
 */
export default defineConfig(({ mode }) => {
  if (mode === 'content' || mode === 'action') {
    return {
      publicDir: false,
      build: {
        outDir: 'dist',
        emptyOutDir: false,
        lib: {
          entry: mode === 'content' ? 'src/content/index.ts' : 'src/content/action-index.ts',
          formats: ['iife'],
          name: mode === 'content' ? 'SmartCalendarSyncContent' : 'SmartCalendarSyncActionContent',
          fileName: () => mode === 'content' ? 'content.js' : 'action-content.js',
        },
      },
    }
  }

  return {
    base: './',
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      rollupOptions: {
        input: {
          index: 'index.html',
          background: 'src/background/index.ts',
        },
        output: {
          entryFileNames: (chunk: { name: string }) =>
            chunk.name === 'background' ? 'background.js' : 'assets/[name]-[hash].js',
        },
      },
    },
    test: {
      environment: 'node',
      include: ['tests/**/*.test.ts'],
    },
  }
})
