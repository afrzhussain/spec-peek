// Reads the version of a file at git HEAD so the Diff view can compare the
// current editor buffer against the last committed spec. Uses execFile (no
// shell) so arbitrary file paths are passed safely.
'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');

// Large specs can be several megabytes; allow plenty of room for stdout.
const MAX_BUFFER = 64 * 1024 * 1024;

// Resolve symlinks so paths compare correctly against `git rev-parse
// --show-toplevel` (for example /var vs /private/var on macOS). Falls back to
// the resolved parent directory when the file itself does not exist on disk.
async function canonicalPath(filePath) {
  try {
    return await fs.realpath(filePath);
  } catch {
    try {
      const parent = await fs.realpath(path.dirname(filePath));
      return path.join(parent, path.basename(filePath));
    } catch {
      return path.resolve(filePath);
    }
  }
}

function runGit(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf8', maxBuffer: MAX_BUFFER, timeout: 15000 },
      (error, stdout, stderr) => {
        if (error) {
          error.stderr = stderr;
          reject(error);
          return;
        }
        resolve(stdout);
      }
    );
  });
}

// Returns { baseText, baseIsNew, baseUnavailable } for `filePath`.
//   - baseText: contents at HEAD (when the file exists there)
//   - baseIsNew: file is not in HEAD, so the whole spec counts as added
//   - baseUnavailable: not inside a git repo (or git failed unexpectedly)
async function getGitBaseline(filePath) {
  if (!filePath) return { baseText: null, baseIsNew: false, baseUnavailable: true };

  let root;
  try {
    root = (await runGit(['rev-parse', '--show-toplevel'], path.dirname(filePath))).trim();
  } catch {
    return { baseText: null, baseIsNew: false, baseUnavailable: true };
  }
  if (!root) return { baseText: null, baseIsNew: false, baseUnavailable: true };

  const [realRoot, realFile] = await Promise.all([canonicalPath(root), canonicalPath(filePath)]);

  // git always uses forward slashes in its pathspecs, including on Windows.
  const relPath = path.relative(realRoot, realFile).split(path.sep).join('/');
  if (!relPath || relPath.startsWith('../')) {
    return { baseText: null, baseIsNew: false, baseUnavailable: true };
  }

  // A repo with no commits yet has no HEAD: treat every item as added.
  try {
    await runGit(['rev-parse', '--verify', 'HEAD'], root);
  } catch {
    return { baseText: null, baseIsNew: true, baseUnavailable: false };
  }

  try {
    const baseText = await runGit(['show', `HEAD:${relPath}`], root);
    return { baseText, baseIsNew: false, baseUnavailable: false };
  } catch (error) {
    const stderr = String(error.stderr || '');
    // Missing from HEAD (new or untracked file) => diff from an empty spec.
    if (/does not exist in|exists on disk, but not in|invalid object name/i.test(stderr)) {
      return { baseText: null, baseIsNew: true, baseUnavailable: false };
    }
    return { baseText: null, baseIsNew: false, baseUnavailable: true };
  }
}

module.exports = { getGitBaseline };
