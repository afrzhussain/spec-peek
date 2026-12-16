import { defineConfig } from 'vite';

// Builds the viewer page (src/viewer.html) and its bundle into dist/.
// scripts/postbuild.mjs then copies the generated viewer.html + assets/ to the
// repo root and completes dist/ as an unpacked extension. Generated files are
// gitignored; run `npm run build` after cloning and before loading the extension.
export default defineConfig({
  root: 'src',
  // Relative asset URLs so the built viewer works when loaded from the
  // extension root or from dist/.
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
