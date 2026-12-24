// Electron main process: window lifecycle, native menu, IPC, file dialogs.

import { app, BrowserWindow, dialog, ipcMain, Menu } from 'electron';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { exportToPdf } from './export';
import type { ExportRequest, ExportResult, OpenFileResult, SaveResult, UnsavedChoice } from '../shared/types';
import { normalizeLf } from '../shared/document-session';
import { applyPlatformSwitches } from './switches';
import { applySecurityPolicy } from './security';

applyPlatformSwitches(); // must run before app.whenReady()

const userDataSwitch = process.argv.find((arg) => arg.startsWith('--user-data-dir='));
if (userDataSwitch) {
  app.setPath('userData', path.resolve(userDataSwitch.slice('--user-data-dir='.length)));
}

applySecurityPolicy(path.join(__dirname, '../renderer'));

let mainWindow: BrowserWindow | null = null;
let dirty = false;
let currentFileName = '';
let forceClose = false;
let discardCloseTimer: ReturnType<typeof setTimeout> | null = null;

function clearDiscardCloseTimer(): void {
  if (discardCloseTimer) {
    clearTimeout(discardCloseTimer);
    discardCloseTimer = null;
  }
}

function buildUnsavedDialogOptions(
  fileLabel: string,
  targetDescription?: string,
): Electron.MessageBoxOptions {
  return {
    type: 'warning',
    title: 'Unsaved changes',
    message: `"${fileLabel}" has unsaved changes.`,
    detail: targetDescription ? `Choose what to do before ${targetDescription}.` : undefined,
    buttons: ['Save', 'Cancel', 'Discard'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  };
}

function closeChoiceFromIndex(index: number): UnsavedChoice {
  if (index === 0) return 'save';
  if (index === 2) return 'discard';
  return 'cancel';
}

function handleCloseChoice(choice: UnsavedChoice, win: BrowserWindow): void {
  if (choice === 'cancel') return;
  if (choice === 'save') {
    win.webContents.send('menu-action', 'save-and-close');
    return;
  }
  win.webContents.send('menu-action', 'discard-and-close');
  clearDiscardCloseTimer();
  discardCloseTimer = setTimeout(() => {
    discardCloseTimer = null;
    if (!win.isDestroyed()) {
      forceClose = true;
      win.close();
    }
  }, 3_000);
}

const preloadPath = path.join(__dirname, '../preload/preload.js');
const rendererDir = path.join(__dirname, '../renderer');

function updateTitle(): void {
  if (!mainWindow) return;
  const name = currentFileName ? `${currentFileName} — ` : '';
  mainWindow.setTitle(`${dirty ? '● ' : ''}${name}md2pdf`);
}

function sendMenu(action: string): void {
  mainWindow?.webContents.send('menu-action', action);
}

function buildMenu(): void {
  const isMac = process.platform === 'darwin';
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: 'appMenu' as const }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'Open…', accelerator: 'CmdOrCtrl+O', click: () => sendMenu('open') },
        { label: 'Save', accelerator: 'CmdOrCtrl+S', click: () => sendMenu('save') },
        { label: 'Save As…', accelerator: 'Shift+CmdOrCtrl+S', click: () => sendMenu('save-as') },
        { type: 'separator' },
        { label: 'Export to PDF…', accelerator: 'CmdOrCtrl+E', click: () => sendMenu('export') },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' },
        ...(isMac ? [{ role: 'selectAll' as const }] : [
          { type: 'separator' as const }, { role: 'selectAll' as const },
        ]),
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'togglefullscreen' },
        { type: 'separator' },
        { role: 'toggleDevTools' },
      ],
    },
    { label: 'Window', role: 'window' },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Load Sample Document',
          click: () => sendMenu('load-sample'),
        },
        { type: 'separator' },
        {
          label: 'About md2pdf',
          click: () => {
            dialog.showMessageBox({
              type: 'info',
              title: 'About md2pdf',
              message: `md2pdf v${app.getVersion()}`,
              detail: 'Markdown → PDF converter.\nChromium print pipeline (KaTeX math, Mermaid diagrams, syntax highlighting).',
            });
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 720,
    minHeight: 480,
    show: false,
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // Exit self-tests must not read/write the user's real session
      // (localStorage): use an in-memory partition while autotesting.
      ...(autoExitMode ? { partition: 'md2pdf-autotest' } : {}),
    },
  });

  mainWindow.loadFile(path.join(rendererDir, 'index.html')).catch((err) => {
    // Load failures are surfaced via did-fail-load; swallow to avoid an
    // unhandled rejection killing the process under
    // --unhandled-rejections=strict.
    console.error('main window load failed:', err);
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());

  mainWindow.on('close', (e) => {
    if (forceClose || !dirty || !mainWindow) return;
    e.preventDefault();
    const win = mainWindow;
    const response = dialog.showMessageBoxSync(win, buildUnsavedDialogOptions(currentFileName || 'Untitled'));
    handleCloseChoice(closeChoiceFromIndex(response), win);
  });

  mainWindow.on('closed', () => {
    clearDiscardCloseTimer();
    mainWindow = null;
    // Reset so a future window (macOS re-activate) gets its own
    // unsaved-changes dialog instead of being force-closed silently.
    forceClose = false;
    dirty = false;
    currentFileName = '';
  });
}

// ---- IPC -----------------------------------------------------------------

ipcMain.handle('file:open', async (): Promise<OpenFileResult | null> => {
  if (!mainWindow) return null;
  const ret = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile'],
    filters: [
      { name: 'Markdown', extensions: ['md', 'markdown', 'mdown', 'mkd', 'txt'] },
      { name: 'All Files', extensions: ['*'] },
    ],
  });
  if (ret.canceled || ret.filePaths.length === 0) return null;
  const p = ret.filePaths[0];
  return { path: p, content: await readFile(p, 'utf8') };
});

ipcMain.handle('file:open-path', async (_e, p: string): Promise<OpenFileResult> => ({
  path: p,
  content: await readFile(p, 'utf8'),
}));

ipcMain.handle(
  'file:save',
  async (_e, filePath: string | null, content: string, suggestedName?: string): Promise<SaveResult> => {
    try {
      let target = filePath;
      if (!target) {
        if (!mainWindow) return { canceled: true };
        const ret = await dialog.showSaveDialog(mainWindow, {
          defaultPath: suggestedName || 'untitled.md',
          filters: [{ name: 'Markdown', extensions: ['md'] }],
        });
        if (ret.canceled || !ret.filePath) return { canceled: true };
        target = ret.filePath;
      }
      await writeFile(target, content, 'utf8');
      return { canceled: false, path: target };
    } catch (err) {
      return { canceled: false, error: String(err) };
    }
  },
);

ipcMain.handle('dialog:confirm-unsaved', async (event, targetDescription?: unknown): Promise<UnsavedChoice> => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win !== mainWindow) return 'cancel';
  const hint = typeof targetDescription === 'string' ? targetDescription.slice(0, 200) : undefined;
  const ret = await dialog.showMessageBox(win, buildUnsavedDialogOptions(currentFileName || 'Untitled', hint));
  return closeChoiceFromIndex(ret.response);
});

ipcMain.handle('pdf:export', async (_e, req: ExportRequest): Promise<ExportResult> => {
  return exportToPdf(req, mainWindow);
});

ipcMain.on('set-dirty', (_e, isDirty: boolean, fileName?: string) => {
  dirty = isDirty;
  if (fileName !== undefined) currentFileName = fileName;
  updateTitle();
});

ipcMain.on('force-close', () => {
  clearDiscardCloseTimer();
  forceClose = true;
  mainWindow?.close();
});

// ---- App lifecycle --------------------------------------------------------

const pendingOpens: string[] = [];

// Collect .md files passed on the command line (GUI file association etc.).
function collectArgvFiles(argv: string[]): void {
  for (const arg of argv) {
    if (/\.(md|markdown|mdown|mkd|txt)$/i.test(arg)) pendingOpens.push(path.resolve(arg));
  }
}

app.whenReady().then(() => {
  collectArgvFiles(process.argv.slice(1));
  buildMenu();
  createWindow();
  mainWindow?.webContents.on('did-finish-load', () => {
    for (const p of pendingOpens.splice(0)) sendMenu(`open:${p}`);
    const onAutotestError = (err: unknown): void => {
      console.error('autotest failed:', err);
      app.exit(1);
    };
    if (autoMemoryMode) void runMemoryTest(autoMemoryMode).catch(onAutotestError);
    else if (autoExitMode) void runAutoExit(autoExitMode).catch(onAutotestError);
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// ---- Automated exit self-test ----------------------------------------------
// `MD2PDF_AUTOTEST_EXIT=clean|dirty` lets the verify harness spawn the REAL
// app and assert the process exits cleanly (guards against regressions like
// the renderer beforeunload double-guard that used to hang `npm run dev`).
const autoExitMode = process.env.MD2PDF_AUTOTEST_EXIT;

function waitForWindowClose(win: BrowserWindow, action: () => void, timeoutMs = 8_000): Promise<boolean> {
  return new Promise((resolve) => {
    if (win.isDestroyed()) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => resolve(false), timeoutMs);
    win.once('closed', () => {
      clearTimeout(timer);
      resolve(true);
    });
    action();
  });
}

async function runAutoExit(mode: string): Promise<void> {
  const win = mainWindow;
  if (!win) return;
  let action: () => void;
  if (mode === 'dirty') {
    await win.webContents.executeJavaScript(`
      const ed = document.getElementById('editor');
      ed.value += '\\nautotest edit';
      ed.dispatchEvent(new Event('input'));
      true;`);
    await new Promise((r) => setTimeout(r, 700)); // persist debounce is 300ms
    console.log('AUTOTEST: closing dirty window (real discard-and-close path)');
    action = () => handleCloseChoice('discard', win);
  } else {
    console.log('AUTOTEST: closing clean window');
    action = () => win.close();
  }

  const closed = await waitForWindowClose(win, action);
  console.log(`AUTOTEST: window closed=${closed}`);
  app.exit(closed ? 0 : 1);
}

// ---- Automated session-memory self-test ------------------------------------
// `MD2PDF_AUTOTEST_MEMORY=write|read|clear` drives the REAL init/restore/
// persist path (same userData store a user would get) across three process
// runs: write a marker draft -> relaunch and assert it came back -> clear.
const autoMemoryMode = process.env.MD2PDF_AUTOTEST_MEMORY;

async function pollRenderer(win: BrowserWindow, expression: string, timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await win.webContents.executeJavaScript(expression).catch(() => false)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

async function openProbeFile(win: BrowserWindow, filePath: string): Promise<boolean> {
  const expected = normalizeLf(await readFile(filePath, 'utf8'));
  sendMenu(`open:${filePath}`);
  return pollRenderer(win, `document.getElementById('editor').value === ${JSON.stringify(expected)}`);
}

async function runMemoryTest(phase: string): Promise<void> {
  const win = mainWindow;
  if (!win) return;
  if (phase === 'write') {
    await win.webContents.executeJavaScript(`
      (() => {
        const ed = document.getElementById('editor');
        ed.value = 'MEMORY-PROBE-MARKER';
        ed.dispatchEvent(new Event('input'));
        const m = document.getElementById('opt-margin');
        m.value = '33';
        m.dispatchEvent(new Event('change'));
        return true;
      })()`);
    await new Promise((r) => setTimeout(r, 700)); // persist debounce is 300ms
    console.log('MEMTEST write ok');
    app.exit(0);
  } else if (phase === 'read') {
    const r = await win.webContents.executeJavaScript(`
      (() => ({
        marker: document.getElementById('editor').value.includes('MEMORY-PROBE-MARKER'),
        margin: document.getElementById('opt-margin').value,
        status: document.getElementById('status-msg').textContent,
      }))()`);
    console.log(`MEMTEST read ${JSON.stringify(r)}`);
    app.exit(r.marker === true && r.margin === '33' ? 0 : 1);
  } else if (phase === 'clear') {
    await win.webContents.executeJavaScript('localStorage.clear(); true');
    console.log('MEMTEST cleared');
    app.exit(0);
  } else if (phase === 'abrupt-draft') {
    await win.webContents.executeJavaScript(`
      (() => {
        const ed = document.getElementById('editor');
        ed.value = 'ABRUPT-DRAFT-MARKER\\n' + ed.value;
        ed.dispatchEvent(new Event('input'));
        return true;
      })()`);
    await new Promise((r) => setTimeout(r, 700));
    const stored = await win.webContents.executeJavaScript(
      `(localStorage.getItem('md2pdf.session') || '').includes('ABRUPT-DRAFT-MARKER')`,
    );
    console.log(`MEMTEST abrupt-draft stored=${stored}`);
    app.exit(stored === true ? 0 : 1);
  } else if (phase === 'check-abrupt-draft') {
    const ok = await pollRenderer(
      win,
      `document.getElementById('editor').value.includes('ABRUPT-DRAFT-MARKER') &&
       document.getElementById('status-msg').textContent.toLowerCase().includes('unsaved draft')`,
    ) && win.getTitle().startsWith('●');
    console.log(`MEMTEST check-abrupt-draft ok=${ok} title=${JSON.stringify(win.getTitle())}`);
    app.exit(ok ? 0 : 1);
  } else if (phase === 'save-close' || phase === 'discard-close' || phase === 'cancel-close') {
    const probeFile = process.env.MD2PDF_AUTOTEST_FILE;
    if (!probeFile || !(await openProbeFile(win, probeFile))) {
      console.error(`MEMTEST ${phase}: failed to open probe file`);
      app.exit(2);
      return;
    }
    const marker =
      phase === 'save-close'
        ? 'SAVED-CLOSE-MARKER'
        : phase === 'discard-close'
          ? 'DISCARDED-DRAFT-MARKER'
          : 'CANCEL-CLOSE-MARKER';
    await win.webContents.executeJavaScript(`
      (() => {
        const ed = document.getElementById('editor');
        ed.value += ${JSON.stringify('\\n' + marker)};
        ed.dispatchEvent(new Event('input'));
        return true;
      })()`);
    await new Promise((r) => setTimeout(r, 700));

    if (phase === 'cancel-close') {
      handleCloseChoice('cancel', win);
      await new Promise((r) => setTimeout(r, 300));
      const stillDirty = await win.webContents.executeJavaScript(
        `document.getElementById('editor').value.includes(${JSON.stringify(marker)})`,
      );
      const ok = !win.isDestroyed() && stillDirty === true && win.getTitle().startsWith('●');
      console.log(`MEMTEST cancel-close windowKeptOpen=${ok}`);
      app.exit(ok ? 0 : 1);
      return;
    }

    const closed = await waitForWindowClose(win, () =>
      handleCloseChoice(phase === 'save-close' ? 'save' : 'discard', win),
    );
    console.log(`MEMTEST ${phase} window closed=${closed}`);
    app.exit(closed ? 0 : 1);
  } else if (phase === 'check-discard-clean') {
    const probeFile = process.env.MD2PDF_AUTOTEST_FILE;
    if (!probeFile) {
      app.exit(2);
      return;
    }
    const expected = normalizeLf(await readFile(probeFile, 'utf8'));
    const value = await win.webContents.executeJavaScript(`document.getElementById('editor').value`);
    const title = win.getTitle();
    const ok = value === expected && !title.startsWith('●') && !String(value).includes('DISCARDED-DRAFT-MARKER');
    console.log(`MEMTEST check-discard-clean ${JSON.stringify({ ok, title })}`);
    app.exit(ok ? 0 : 1);
  } else if (phase === 'content-replace-guard') {
    const probeA = process.env.MD2PDF_AUTOTEST_FILE;
    const probeB = process.env.MD2PDF_AUTOTEST_FILE_2;
    if (!probeA || !probeB || !(await openProbeFile(win, probeA))) {
      app.exit(2);
      return;
    }
    await win.webContents.executeJavaScript(`
      (() => {
        const ed = document.getElementById('editor');
        ed.value += '\\nDIRTY-REPLACE-MARKER';
        ed.dispatchEvent(new Event('input'));
        return true;
      })()`);
    await new Promise((r) => setTimeout(r, 200));

    let mockResponse = 1; // Cancel first, then Discard
    let confirmCalls = 0;
    const originalShow = dialog.showMessageBox;
    dialog.showMessageBox = (async () => {
      confirmCalls += 1;
      return { response: mockResponse, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;

    let openCancelKeptOld = false;
    let openDiscardAppliedB = false;
    let sampleDiscardAppliedSample = false;
    try {
      const startCalls = confirmCalls;
      sendMenu(`open:${probeB}`);
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && confirmCalls === startCalls) {
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) => setTimeout(r, 150));
      const afterCancel = await win.webContents.executeJavaScript(`(() => ({
        dirtyKept: document.getElementById('editor').value.includes('DIRTY-REPLACE-MARKER'),
        fileKept: document.getElementById('status-file').textContent,
      }))()`);
      openCancelKeptOld = afterCancel.dirtyKept === true && afterCancel.fileKept === probeA;

      mockResponse = 2; // Discard -> open B must commit
      sendMenu(`open:${probeB}`);
      const expectedB = normalizeLf(await readFile(probeB, 'utf8'));
      openDiscardAppliedB = await pollRenderer(
        win,
        `document.getElementById('editor').value === ${JSON.stringify(expectedB)} &&
         document.getElementById('status-file').textContent === ${JSON.stringify(probeB)}`,
      );

      await win.webContents.executeJavaScript(`
        (() => {
          const ed = document.getElementById('editor');
          ed.value += '\\nSAMPLE-DIRTY-MARKER';
          ed.dispatchEvent(new Event('input'));
          return true;
        })()`);
      mockResponse = 2; // Discard -> sample commits and clears path
      sendMenu('load-sample');
      sampleDiscardAppliedSample = await pollRenderer(
        win,
        `document.getElementById('editor').value.startsWith('# md2pdf') &&
         document.getElementById('status-file').textContent === 'untitled'`,
      );
    } finally {
      dialog.showMessageBox = originalShow;
    }
    const ok = openCancelKeptOld && openDiscardAppliedB && sampleDiscardAppliedSample && confirmCalls === 3;
    console.log(
      `MEMTEST content-replace-guard ${JSON.stringify({ ok, openCancelKeptOld, openDiscardAppliedB, sampleDiscardAppliedSample, confirmCalls })}`,
    );
    app.exit(ok ? 0 : 1);
  } else if (phase === 'sample-save-as') {
    const probeFile = process.env.MD2PDF_AUTOTEST_FILE;
    if (!probeFile || !(await openProbeFile(win, probeFile))) {
      app.exit(2);
      return;
    }
    sendMenu('load-sample'); // clean doc: no confirm dialog needed
    const sampleLoaded = await pollRenderer(
      win,
      `document.getElementById('status-file').textContent === 'untitled' &&
       document.getElementById('editor').value.startsWith('# md2pdf')`,
    );
    let saveDialogCalls = 0;
    let lastDefaultPath: unknown = null;
    const originalSaveDialog = dialog.showSaveDialog;
    dialog.showSaveDialog = (async (...args: unknown[]) => {
      const opts = args[args.length - 1] as Electron.SaveDialogOptions;
      saveDialogCalls += 1;
      lastDefaultPath = opts.defaultPath;
      return { canceled: true };
    }) as unknown as typeof dialog.showSaveDialog;
    try {
      sendMenu('save');
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && saveDialogCalls === 0) {
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) => setTimeout(r, 100));
    } finally {
      dialog.showSaveDialog = originalSaveDialog;
    }
    const ok = sampleLoaded && saveDialogCalls === 1 && lastDefaultPath === 'untitled.md';
    console.log(`MEMTEST sample-save-as ${JSON.stringify({ ok, sampleLoaded, saveDialogCalls, lastDefaultPath })}`);
    app.exit(ok ? 0 : 1);
  } else if (phase === 'discard-purge-quota') {
    await win.webContents.executeJavaScript(`
      (() => {
        const ed = document.getElementById('editor');
        ed.value = 'STALE-DIRTY-KEY';
        ed.dispatchEvent(new Event('input'));
        return true;
      })()`);
    await new Promise((r) => setTimeout(r, 700));
    const seeded = await win.webContents.executeJavaScript(
      `(localStorage.getItem('md2pdf.session') || '').includes('STALE-DIRTY-KEY')`,
    );
    await win.webContents.executeJavaScript(`
      (() => {
        const orig = Storage.prototype.setItem;
        Storage.prototype.setItem = function (k, v) {
          if (k === 'md2pdf.session') throw new DOMException('quota', 'QuotaExceededError');
          return orig.call(this, k, v);
        };
        return true;
      })()`);
    const closed = await waitForWindowClose(win, () => handleCloseChoice('discard', win));
    console.log(`MEMTEST discard-purge-quota seeded=${seeded} closed=${closed}`);
    app.exit(seeded === true && closed ? 0 : 1);
  } else if (phase === 'check-no-stale-session') {
    const state = await win.webContents.executeJavaScript(`(() => ({
      hasSessionKey: localStorage.getItem('md2pdf.session') !== null,
      editorHasStale: document.getElementById('editor').value.includes('STALE-DIRTY-KEY'),
    }))()`);
    const ok = state.hasSessionKey === false && state.editorHasStale === false && !win.getTitle().startsWith('●');
    console.log(`MEMTEST check-no-stale-session ${JSON.stringify({ ok, ...state, title: win.getTitle() })}`);
    app.exit(ok ? 0 : 1);
  } else {
    app.exit(2);
  }
}

app.on('open-file', (_e, p) => {
  // macOS Finder file association
  pendingOpens.push(p);
  if (mainWindow) {
    mainWindow.webContents.once('did-finish-load', () => sendMenu(`open:${p}`));
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
