import { defineConfig } from 'vite';

// Builds the viewer page from src/ and copies the output assets to the repo
// root, where the loadable extension lives. The extension itself needs no
// build to install (Load unpacked from this folder or the release zip).
export default defineConfig({
  root: 'src',
  base: './',
  publicDir: false,
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    rollupOptions: { input: 'src/viewer.html' },
    // Chrome extensions cannot load remote code; keep everything bundled.
    modulePreload: { polyfill: false },
  },
});
