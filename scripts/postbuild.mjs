import { cpSync, copyFileSync, rmSync } from 'node:fs';

// dist/ is the Vite output; the extension root wants viewer.html + assets/.
copyFileSync('dist/viewer.html', 'viewer.html');
rmSync('assets', { recursive: true, force: true });
cpSync('dist/assets', 'assets', { recursive: true });
