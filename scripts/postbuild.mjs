// Runs after `vite build`. Vite outputs a self-contained viewer page under
// dist/; this script:
//   1. copies the built viewer.html + assets/ to the repo root so the extension
//      can be loaded unpacked from the root folder after a build (both are
//      gitignored generated files), and
//   2. copies the static extension files and icons into dist/ so dist/ is also
//      a complete loadable extension — the release workflow zips dist/.
import { cpSync, copyFileSync, rmSync } from 'node:fs';

// dist/ is the Vite output; the extension root wants viewer.html + assets/.
copyFileSync('dist/viewer.html', 'viewer.html');
rmSync('assets', { recursive: true, force: true });
cpSync('dist/assets', 'assets', { recursive: true });

// Make dist/ a complete loadable extension.
for (const file of ['manifest.json', 'background.js', 'content.js', 'content.css']) {
  copyFileSync(file, `dist/${file}`);
}
rmSync('dist/icons', { recursive: true, force: true });
cpSync('icons', 'dist/icons', { recursive: true });
