import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

import { defineBuild } from './scripts/build-version.mjs';

export default defineConfig({
  define: defineBuild('web'),
  root: fileURLToPath(new URL('./apps/web/', import.meta.url)),
  build: {
    outDir: fileURLToPath(new URL('./dist/web/', import.meta.url)),
    emptyOutDir: true,
  },
});
