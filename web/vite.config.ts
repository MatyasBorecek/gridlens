import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import { classicScript, sampleData } from './vite-plugins.js';

const sampleDir = fileURLToPath(new URL('./sample/export', import.meta.url));

export default defineConfig({
  // Relative asset paths: the build works from any folder, any sub-path of a static host and from `file://`.
  base: './',
  // A missing `data/manifest.json` must be a real 404 in dev, not the index page.
  appType: 'mpa',
  plugins: [tailwindcss(), sampleData(sampleDir), classicScript()],
  server: {
    // The dashboard imports browser-safe modules from the core library in `../src`.
    fs: { allow: ['..'] },
  },
  build: {
    target: 'es2022',
    // Small enough to keep in one file; one classic script is what lets the build open from `file://`.
    chunkSizeWarningLimit: 1500,
    rolldownOptions: {
      output: {
        format: 'iife',
        codeSplitting: false,
      },
    },
  },
});
