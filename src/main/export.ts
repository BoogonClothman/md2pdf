// PDF export: renders the markdown through the same Chromium pipeline as the
// preview, in a hidden BrowserWindow, then calls webContents.printToPDF().
//
// Handshake with the export page:
//   page  --export-ready-->  main          (listeners registered)
//   main  --export-payload-> page          (markdown + metadata)
//   page  --export-done--->  main          (mermaid/fonts/images settled)
//   main  calls printToPDF()

import { BrowserWindow, dialog, ipcMain } from 'electron';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildPrintPageCss } from '../shared/pdf-print';
import type { ExportRequest, ExportResult } from '../shared/types';

const PAGE_SIZES = {
  A4: { width: 794, height: 1123 },
  Letter: { width: 816, height: 1056 },
  Legal: { width: 816, height: 1344 },
} as const;

export async function exportToPdf(
  req: ExportRequest,
  owner?: BrowserWindow | null,
): Promise<ExportResult> {
  // 1. Ask where to save (skipped when no owner window, e.g. verify run).
  let outPath: string;
  if (owner) {
    const ret = await dialog.showSaveDialog(owner, {
      defaultPath: req.suggestedName,
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (ret.canceled || !ret.filePath) return { canceled: true };
    outPath = ret.filePath;
  } else {
    outPath = req.suggestedName;
  }

  // 2. Hidden window runs the export page (same renderer stack as the preview).
  const size = PAGE_SIZES[req.options.pageSize];
  const landscape = req.options.orientation === 'landscape';
  const win = new BrowserWindow({
    show: false,
    width: landscape ? size.height : size.width,
    height: landscape ? size.width : size.height,
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  let readyHandler: (() => void) | null = null;
  let doneHandler: (() => void) | null = null;
  const cleanup = (): void => {
    if (readyHandler) ipcMain.removeListener('export-ready', readyHandler);
    if (doneHandler) ipcMain.removeListener('export-done', doneHandler);
    if (!win.isDestroyed()) win.destroy();
  };

  try {
    const readyPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('export timed out after 30s')), 30_000);
      readyHandler = (): void => {
        clearTimeout(timer);
        resolve();
      };
      ipcMain.once('export-ready', readyHandler as () => void);
      win.webContents.once('did-fail-load', (_e, _code, desc) => {
        clearTimeout(timer);
        reject(new Error(`failed to load export page: ${desc}`));
      });
    });

    const donePromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('export render timed out after 30s')), 30_000);
      doneHandler = (): void => {
        clearTimeout(timer);
        resolve();
      };
      ipcMain.once('export-done', doneHandler as () => void);
    });

    const load = win.loadFile(path.join(__dirname, '../renderer/export.html'));
    // If an error path destroys the window before load settles, this rejection
    // would otherwise be unhandled (crashes under --unhandled-rejections=strict).
    load.catch(() => {});

    await readyPromise;
    // Injected @page owns mm margins and page-number margin boxes; printToPDF
    // margins below stay 0 so the two never stack. Paper dimensions belong to
    // printToPDF pageSize (preferCSSPageSize:false); @page sets only the size
    // orientation keyword (a named portrait size would override landscape).
    await win.webContents.insertCSS(buildPrintPageCss(req.options));
    win.webContents.send('export-payload', {
      markdown: req.markdown,
      title: req.suggestedName.replace(/\.pdf$/i, ''),
      baseDir: req.baseDir,
      theme: req.options.theme,
    });
    await donePromise;
    await load;

    // 3. Print to PDF.
    const pdf = await win.webContents.printToPDF({
      printBackground: true,
      pageSize: req.options.pageSize,
      landscape,
      preferCSSPageSize: false,
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      displayHeaderFooter: false,
      // Chromium 156 builds the PDF outline from the tagged structure tree:
      // generateDocumentOutline alone produces NO /Outlines (verified with pdfjs).
      generateDocumentOutline: req.options.bookmarks,
      generateTaggedPDF: req.options.bookmarks,
    });

    // 4. Write the file.
    await writeFile(outPath, pdf);
    return { canceled: false, path: outPath };
  } catch (err) {
    return { canceled: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    cleanup();
  }
}
