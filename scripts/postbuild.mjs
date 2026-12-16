import { cpSync, copyFileSync, rmSync } from 'node:fs';

// dist/ is the Vite output; the extension root wants viewer.html + assets/.
copyFileSync('dist/viewer.html', 'viewer.html');
rmSync('assets', { recursive: true, force: true });
cpSync('dist/assets', 'assets', { recursive: true });

// Also make dist/ a complete loadable extension (handy alongside the repo root).
for (const file of ['manifest.json', 'background.js', 'content.js', 'content.css']) {
  copyFileSync(file, `dist/${file}`);
}
rmSync('dist/icons', { recursive: true, force: true });
cpSync('icons', 'dist/icons', { recursive: true });
