import {defineConfig} from 'vite';
import {fileURLToPath} from 'node:url';
import { defineBuild } from './scripts/build-version.mjs';

export default defineConfig({
  define: defineBuild('desk'),
  root: fileURLToPath(new URL('./apps/web/desk/', import.meta.url)),
  build: {outDir:fileURLToPath(new URL('./dist/desk/web/', import.meta.url)),emptyOutDir:true}
});
