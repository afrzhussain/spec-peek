// Spec Peek VS Code extension.
//
// Opens a side-by-side webview with a live preview of the active
// OpenAPI/Swagger file. The webview bundles Kong's spec renderer and diffs the
// current editor buffer against the file at git HEAD. One preview panel is
// kept alive at a time; opening preview from another spec reuses it.
'use strict';

const path = require('node:path');
const vscode = require('vscode');
const { getGitBaseline } = require('./git.js');

const VIEW_TYPE = 'specPeek.preview';

// Same quick check as the Chrome content script: look for a top-level
// `openapi:` / `swagger:` key without parsing the entire file in the host.
const SPEC_KEY_RE = /(?:^|[{,])\s*["']?(?:openapi|swagger)["']?\s*:/m;

let preview = null; // active preview session { panel, document, ... }
let contextValue; // last value set for the specPeek.isSpec context key
let contextTimer = null;

function looksLikeOpenApi(text) {
  return SPEC_KEY_RE.test(text || '');
}

// True when the document is a YAML/JSON file with a top-level OpenAPI/Swagger
// key (used for the editor title button and to validate the command target).
function isSpecDocument(document) {
  if (!document) return false;
  if (document.uri.scheme === 'git' || document.uri.scheme === 'output') return false;
  const name = document.fileName || document.uri.path || '';
  const eligible = /\.(ya?ml|json)$/i.test(name) || ['yaml', 'json', 'jsonc'].includes(document.languageId);
  if (!eligible) return false;
  return looksLikeOpenApi(document.getText());
}

function getConfig() {
  const cfg = vscode.workspace.getConfiguration('specPeek');
  const autoRefresh = cfg.get('preview.autoRefresh', true);
  const rawDebounce = Number(cfg.get('preview.debounceMs', 400));
  const debounceMs = Number.isFinite(rawDebounce) ? Math.max(100, Math.min(5000, rawDebounce)) : 400;
  return { autoRefresh: Boolean(autoRefresh), debounceMs };
}

// Label shown in the preview header: workspace-relative path when possible.
function getDocumentLabel(document) {
  const folder = vscode.workspace.getWorkspaceFolder(document.uri);
  if (folder) {
    const rel = path.relative(folder.uri.fsPath, document.uri.fsPath);
    if (rel && !rel.startsWith('..')) return rel.split(path.sep).join('/');
  }
  return document.fileName || path.basename(document.uri.path || '') || 'Spec';
}

function updatePanelTitle(session, document) {
  const name = path.basename(document.fileName || document.uri.path || 'Spec');
  session.panel.title = `Spec Peek: ${name}`;
}

// Build the HTML for the preview webview. All scripts/styles come from the
// extension's media/ directory via webview.asWebviewUri; no remote code.
function getWebviewHtml(webview, extensionUri) {
  const mediaRoot = vscode.Uri.joinPath(extensionUri, 'media');
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'main.js'));
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'main.css'));
  const csp = [
    "default-src 'none'",
    `img-src ${webview.cspSource} data: https:`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `font-src ${webview.cspSource} data:`,
    `script-src ${webview.cspSource}`,
    `worker-src ${webview.cspSource} blob:`,
    // Try It and external $refs can make network requests from the webview;
    // API servers still need to allow CORS for "Try It" responses to be read.
    'connect-src https: http:',
  ].join('; ');

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="${csp}" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <link rel="stylesheet" href="${styleUri}" />
    <title>Spec Peek</title>
  </head>
  <body>
    <header class="bar">
      <div class="where">
        <h1 id="path" class="path"></h1>
      </div>
      <nav class="toggle" role="tablist" aria-label="View">
        <button id="tab-full" role="tab" aria-selected="true">Full</button>
        <button id="tab-diff" role="tab" aria-selected="false">Diff</button>
        <button id="tab-raw" role="tab" aria-selected="false">Raw</button>
      </nav>
    </header>
    <main>
      <div id="status" class="status" role="status" hidden></div>
      <div id="rendered" class="pane"></div>
      <pre id="raw" class="pane source" hidden></pre>
    </main>
    <script type="module" src="${scriptUri}"></script>
  </body>
</html>`;
}

// Read the editor text and cached git HEAD baseline into a payload for the
// webview. The cache is invalidated on save and when the panel is revealed.
async function buildPayload(session) {
  if (session.disposed) return null;
  const document = session.document;
  const uri = document.uri.toString();

  if (!session.baseline || session.baseline.uri !== uri) {
    const filePath = document.uri.scheme === 'file' ? document.uri.fsPath : null;
    const result = await getGitBaseline(filePath);
    if (session.disposed || session.document.uri.toString() !== uri) return null;
    session.baseline = { uri, result };
  }
  if (session.disposed || session.document.uri.toString() !== uri || document.isClosed) return null;

  return {
    uri: uri,
    text: document.getText(),
    baseText: session.baseline.result.baseText,
    baseIsNew: session.baseline.result.baseIsNew,
    baseUnavailable: session.baseline.result.baseUnavailable,
    path: getDocumentLabel(document),
    fileName: path.basename(document.fileName || document.uri.path || 'Spec'),
    seq: ++session.seq,
  };
}

// Schedule an update to the preview. Rapid edits are coalesced with a debounce;
// `immediate` is used on open/save/reveal. Stale async responses are ignored.
function scheduleUpdate(session, { immediate = false, forceBaseline = false } = {}) {
  if (session.disposed) return;
  if (session.timer) {
    clearTimeout(session.timer);
    session.timer = null;
  }

  const run = async () => {
    session.timer = null;
    if (session.disposed) return;
    if (forceBaseline) session.baseline = null;
    const requestId = ++session.requestId;
    const document = session.document;
    if (!document) return;

    session.busy = true;
    let payload = null;
    try {
      if (!document.isClosed) payload = await buildPayload(session);
    } catch (err) {
      console.error('[Spec Peek] Could not build preview payload:', err);
    } finally {
      session.busy = false;
    }
    if (session.disposed || requestId !== session.requestId) return;

    // If the document closed while the panel is still open, keep showing the
    // last payload instead of clearing the preview.
    if (!payload) payload = session.payload;
    if (!payload) return;

    session.payload = payload;
    if (session.ready) {
      session.panel.webview.postMessage({ type: 'update', payload });
    }
  };

  if (immediate) {
    run();
  } else {
    session.timer = setTimeout(run, getConfig().debounceMs);
  }
}

// Open (or switch) the single preview panel for the active spec editor.
function openPreview(context) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    // When focus is in the webview, reuse the open preview if there is one.
    if (preview && !preview.disposed) {
      preview.panel.reveal(undefined, true);
      scheduleUpdate(preview, { immediate: true, forceBaseline: true });
      return;
    }
    vscode.window.showWarningMessage('Spec Peek: Open an OpenAPI/Swagger spec file first.');
    return;
  }
  if (!isSpecDocument(editor.document)) {
    vscode.window.showWarningMessage('Spec Peek: Open an OpenAPI/Swagger spec file first.');
    return;
  }
  const document = editor.document;

  if (preview && !preview.disposed) {
    const sameDocument = preview.documentUri === document.uri.toString();
    preview.document = document;
    preview.documentUri = document.uri.toString();
    preview.baseline = null;
    if (!sameDocument) {
      preview.payload = null;
      preview.requestId += 1; // discard any in-flight update for the old file
    }
    updatePanelTitle(preview, document);
    if (!preview.panel.visible) preview.panel.reveal(undefined, true);
    scheduleUpdate(preview, { immediate: true, forceBaseline: true });
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    VIEW_TYPE,
    `Spec Peek: ${path.basename(document.fileName || document.uri.path || 'Spec')}`,
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
    {
      enableScripts: true,
      enableFindWidget: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
      // Reload the webview when revealed again: keeps memory low for big specs.
      retainContextWhenHidden: false,
    }
  );

  const session = {
    panel,
    document,
    documentUri: document.uri.toString(),
    baseline: null,
    payload: null,
    ready: false,
    busy: false,
    timer: null,
    requestId: 0,
    seq: 0,
    disposed: false,
  };
  preview = session;

  panel.webview.html = getWebviewHtml(panel.webview, context.extensionUri);

  panel.webview.onDidReceiveMessage((message) => {
    if (session.disposed || !message || message.type !== 'ready') return;
    session.ready = true;
    // An in-flight update will post its fresh payload when it finishes.
    if (session.busy) return;
    if (session.payload) {
      panel.webview.postMessage({ type: 'update', payload: session.payload });
    } else {
      scheduleUpdate(session, { immediate: true });
    }
  });

  panel.onDidChangeViewState((event) => {
    if (session.disposed) return;
    if (!event.webviewPanel.visible) {
      // With retainContextWhenHidden: false the webview is torn down while
      // hidden; wait for its next 'ready' message before posting updates.
      session.ready = false;
      return;
    }
    scheduleUpdate(session, { immediate: true, forceBaseline: true });
  });

  panel.onDidDispose(() => {
    session.disposed = true;
    if (session.timer) clearTimeout(session.timer);
    session.timer = null;
    session.payload = null;
    session.baseline = null;
    if (preview === session) preview = null;
  });

  scheduleUpdate(session, { immediate: true });
}

// Show/hide the editor title button for actual OpenAPI/Swagger documents.
function updateContextKey() {
  if (contextTimer) {
    clearTimeout(contextTimer);
    contextTimer = null;
  }
  const editor = vscode.window.activeTextEditor;
  const value = Boolean(editor && isSpecDocument(editor.document));
  if (value === contextValue) return;
  contextValue = value;
  vscode.commands.executeCommand('setContext', 'specPeek.isSpec', value);
}

function scheduleContextUpdate() {
  if (contextTimer) clearTimeout(contextTimer);
  contextTimer = setTimeout(updateContextKey, 250);
}

function activate(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand('specPeek.openPreview', () => openPreview(context))
  );

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(() => updateContextKey())
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      const doc = event.document;
      const activeEditor = vscode.window.activeTextEditor;
      if (activeEditor && activeEditor.document.uri.toString() === doc.uri.toString()) {
        scheduleContextUpdate();
      }

      const session = preview;
      if (!session || session.documentUri !== doc.uri.toString()) return;
      if (session.document !== doc) session.document = doc;
      if (doc.isClosed) return;
      if (!getConfig().autoRefresh) return; // refresh on save only
      scheduleUpdate(session);
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((doc) => {
      const session = preview;
      if (!session || session.documentUri !== doc.uri.toString()) return;
      if (session.document !== doc) session.document = doc;
      // HEAD may have changed while editing; refresh the baseline and preview.
      session.baseline = null;
      scheduleUpdate(session, { immediate: true, forceBaseline: true });
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration('specPeek.preview')) return;
      if (preview && getConfig().autoRefresh) scheduleUpdate(preview);
    })
  );

  context.subscriptions.push({
    dispose: () => {
      if (contextTimer) clearTimeout(contextTimer);
      contextTimer = null;
      if (preview && !preview.disposed) preview.panel.dispose();
    },
  });

  updateContextKey();
}

function deactivate() {
  if (contextTimer) clearTimeout(contextTimer);
  contextTimer = null;
  if (preview && !preview.disposed) preview.panel.dispose();
}

module.exports = { activate, deactivate };
