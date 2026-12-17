import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const dir = path.dirname(fileURLToPath(import.meta.url));

// Builds the preview webview (JS + CSS + lazy renderer chunks) into
// vscode/media/. The extension host loads those files via webview.asWebviewUri,
// so output names for the entry files are fixed and hashed chunks stay local.
export default defineConfig({
  root: path.join(dir, 'webview'),
  base: './',
  publicDir: false,
  build: {
    outDir: path.join(dir, 'media'),
    emptyOutDir: true,
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: path.join(dir, 'webview', 'main.js'),
      output: {
        entryFileNames: 'main.js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        assetFileNames: (assetInfo) => {
          if (assetInfo.name && assetInfo.name.endsWith('.css')) return 'main.css';
          return 'assets/[name]-[hash][extname]';
        },
      },
    },
  },
});
