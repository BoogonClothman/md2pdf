// Main window renderer: editor, live preview, toolbar, menu/file/PDF actions.

import './styles.css';
import './doc.css';
import { renderInto, setMermaidTheme } from './render';
import { highlightMarkdown } from './highlight-markdown';
import { DEFAULT_THEME, THEMES, isThemeId } from '../shared/themes';
import {
  DocumentSessionModel,
  fileCandidate,
  isWithinSessionBudget,
  parseStoredSession,
  replaceDocumentGuarded,
  sampleCandidate,
  type DocumentCandidate,
} from '../shared/document-session';
import { MIN_PAGE_MARGIN_WITH_NUMBERS_MM, normalizePageMarginMm } from '../shared/pdf-print';
import type { PdfOptions } from '../shared/types';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const api = window.api;

const editor = $<HTMLTextAreaElement>('editor');
const editorWrap = $<HTMLElement>('editor-wrap');
const editorHighlight = $<HTMLElement>('editor-highlight');
const preview = $<HTMLElement>('preview');
const previewWrap = $<HTMLElement>('preview-wrap');
const divider = $<HTMLElement>('divider');
const split = $<HTMLElement>('split');
const statusMsg = $<HTMLElement>('status-msg');
const statusFile = $<HTMLElement>('status-file');
const statusStats = $<HTMLElement>('status-stats');
const dropOverlay = $<HTMLElement>('drop-overlay');
const themeSelect = $<HTMLSelectElement>('opt-theme');

const DEFAULT_DOC = `# md2pdf

A **desktop Markdown → PDF** converter that runs on Windows, macOS and Linux.

## Features

- Live preview with syntax highlighting
- \`KaTeX\` math: $E = mc^2$ and $$\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}$$
- Mermaid diagrams:

\`\`\`mermaid
flowchart LR
  A[Markdown] --> B{Renderer}
  B --> C[Chromium printToPDF]
  C --> D[PDF]
\`\`\`

- Tables, task lists, and more:

| Engine       | Fidelity | Notes                    |
| ------------ | -------- | ------------------------ |
| Chromium     | ★★★★★    | what you see = what prints |

- [x] Open / save files
- [x] Export to PDF (A4 / Letter / Legal)
- [ ] You name it

> Press **Ctrl+E** (⌘E on macOS) to export.
`;

// ---- session memory (localStorage) -----------------------------------------
// Persists the recovery draft plus the saved baseline across launches. A clean
// Discard purges abandoned edits; abnormal/unprompted termination keeps the
// last persisted dirty draft and restores it with dirty=true.

const STORAGE_SESSION = 'md2pdf.session';
const STORAGE_SETTINGS = 'md2pdf.settings';

interface StoredSettings {
  pageSize?: string;
  orientation?: string;
  marginMm?: number;
  pageNumbers?: boolean;
  bookmarks?: boolean;
  theme?: string;
}

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
let suppressSessionFlushOnUnload = false;

function flushSession(): boolean {
  if (suppressSessionFlushOnUnload) return true;
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const serialized = JSON.stringify(session.sessionRecord(editor.value));
  if (!isWithinSessionBudget(serialized)) {
    console.warn('session too large for localStorage; not persisted');
    status('Draft recovery unavailable: session is too large to store', true);
    return false;
  }
  try {
    localStorage.setItem(STORAGE_SESSION, serialized);
    return true;
  } catch (err) {
    console.warn('session persist failed:', err);
    status('Draft recovery unavailable: could not store session locally', true);
    return false;
  }
}

function discardSession(): void {
  suppressSessionFlushOnUnload = true;
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  try {
    localStorage.removeItem(STORAGE_SESSION);
  } catch (err) {
    console.warn('discarded session cleanup failed:', err);
  }
  try {
    localStorage.setItem(STORAGE_SESSION, JSON.stringify(session.discardedSessionRecord()));
  } catch (err) {
    console.warn('clean session write after discard failed:', err);
  }
}

function persistSession(): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushSession();
  }, 300);
}

function persistSettings(): void {
  try {
    localStorage.setItem(STORAGE_SETTINGS, JSON.stringify(readPdfOptions()));
  } catch (err) {
    console.warn('settings persist failed:', err);
  }
}

function restoreSettings(): void {
  const s = readJson<StoredSettings>(STORAGE_SETTINGS);
  if (!s) return;
  const size = $<HTMLSelectElement>('opt-pagesize');
  if (['A4', 'Letter', 'Legal'].includes(s.pageSize ?? '')) size.value = s.pageSize!;
  const ori = $<HTMLSelectElement>('opt-orientation');
  if (['portrait', 'landscape'].includes(s.orientation ?? '')) ori.value = s.orientation!;
  if (typeof s.marginMm === 'number' && s.marginMm >= 0 && s.marginMm <= 50) {
    $<HTMLInputElement>('opt-margin').value = String(s.marginMm);
  }
  if (typeof s.pageNumbers === 'boolean') {
    $<HTMLInputElement>('opt-pagenums').checked = s.pageNumbers;
  }
  if (typeof s.bookmarks === 'boolean') {
    $<HTMLInputElement>('opt-bookmarks').checked = s.bookmarks;
  }
  // Theme: select is populated before restoreSettings() runs; invalid ids
  // (downgrade / hand-edited storage) keep the default selection.
  if (isThemeId(s.theme)) themeSelect.value = s.theme;
}

// ---- document render theme ------------------------------------------------
// Theme id drives three things: the data-theme attribute (doc.css token
// blocks), the mermaid diagram theme (JS state, see render.ts) and - on
// export - the PDF footer color (main process, shared/themes.ts).
let currentTheme = DEFAULT_THEME;

function applyTheme(id: string): void {
  currentTheme = id;
  document.documentElement.dataset.theme = id;
  setMermaidTheme(id);
}

// ---- state ----------------------------------------------------------------
const storedSession = parseStoredSession(readJson<unknown>(STORAGE_SESSION));
const isFirstRun = storedSession === null;
const session = new DocumentSessionModel(
  storedSession ?? { content: DEFAULT_DOC, saved: DEFAULT_DOC, path: null, eol: '\n' },
);
let reportedDirtySignature = '';

function fileName(): string {
  const p = session.path;
  if (!p) return '';
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i >= 0 ? p.slice(i + 1) : p;
}

function syncDirty(): void {
  const isDirtyNow = session.isDirty(editor.value);
  const signature = `${isDirtyNow}|${fileName()}`;
  if (signature === reportedDirtySignature) return;
  reportedDirtySignature = signature;
  api.setDirty(isDirtyNow, fileName());
}

function status(msg: string, isError = false): void {
  statusMsg.textContent = msg;
  statusMsg.classList.toggle('error', isError);
}

function updateStats(): void {
  const text = editor.value;
  const chars = text.length;
  const words = text.split(/\s+/).filter(Boolean).length;
  statusStats.textContent = `${words} words · ${chars} chars`;
  statusFile.textContent = session.path || 'untitled';
}

// ---- live preview (debounced + serialized) --------------------------------
let renderTimer: ReturnType<typeof setTimeout> | null = null;
let rendering = false;
let renderQueued = false;

async function doRender(): Promise<void> {
  if (rendering) {
    renderQueued = true;
    return;
  }
  rendering = true;
  try {
    await renderInto(preview, editor.value, session.path ?? undefined);
  } catch (err) {
    console.error(err);
  } finally {
    rendering = false;
    if (renderQueued) {
      renderQueued = false;
      void doRender();
    }
  }
}

function scheduleRender(): void {
  if (renderTimer) clearTimeout(renderTimer);
  renderTimer = setTimeout(() => void doRender(), 120);
}

// ---- file ops --------------------------------------------------------------
function commitCandidate(candidate: DocumentCandidate): void {
  session.commitCandidate(candidate);
  editor.value = candidate.content;
  updateStats();
  refreshHighlight();
  scheduleRender();
  flushSession();
  syncDirty();
  status(candidate.path ? `Opened ${candidate.label}` : 'Sample document loaded');
}

function runReplacement(prepare: () => Promise<DocumentCandidate | null>): Promise<void> {
  const token = session.beginOperation();
  return replaceDocumentGuarded<DocumentCandidate>({
    prepare,
    isDirty: () => session.isDirty(editor.value),
    confirmUnsaved: (candidate) =>
      api.confirmUnsaved(
        candidate.path ? `opening "${candidate.label}"` : 'loading the sample document',
      ),
    saveCurrent: () => saveFile(false),
    isCurrent: () => session.isCurrent(token),
    apply: commitCandidate,
    onError: (err) => status(`Open failed: ${String(err)}`, true),
  }).then(() => undefined);
}

function openFile(path?: string): Promise<void> {
  return runReplacement(async () => {
    const res = path ? await api.fileOpenPath(path) : await api.fileOpen();
    return res ? fileCandidate(res.path, res.content) : null;
  });
}

function loadSampleDocument(): Promise<void> {
  return runReplacement(async () => sampleCandidate(DEFAULT_DOC));
}

async function saveFile(forceDialog = false): Promise<boolean> {
  const outcome = await session.enqueueSave({
    content: editor.value,
    targetPath: forceDialog ? null : session.path,
    suggestedName: session.path || 'untitled.md',
    write: (target, content, suggestedName) => api.fileSave(target, content, suggestedName),
  });
  if (outcome.canceled) return false;
  if (!outcome.ok) {
    status(`Save failed: ${outcome.error ?? 'unknown error'}`, true);
    return false;
  }
  if (!outcome.applied) return false;
  updateStats();
  flushSession();
  syncDirty();
  const cleanNow = !session.isDirty(editor.value);
  status(cleanNow ? `Saved ${fileName()}` : 'Saved snapshot; newer edits remain unsaved');
  return cleanNow;
}

function syncMarginConstraint(): void {
  const pageNumbers = $<HTMLInputElement>('opt-pagenums').checked;
  const marginInput = $<HTMLInputElement>('opt-margin');
  marginInput.min = String(pageNumbers ? MIN_PAGE_MARGIN_WITH_NUMBERS_MM : 0);
  marginInput.value = String(normalizePageMarginMm(marginInput.value, pageNumbers));
}

function readPdfOptions(): PdfOptions {
  const pageNumbers = $<HTMLInputElement>('opt-pagenums').checked;
  return {
    pageSize: $<HTMLSelectElement>('opt-pagesize').value as PdfOptions['pageSize'],
    orientation: $<HTMLSelectElement>('opt-orientation').value as PdfOptions['orientation'],
    marginMm: normalizePageMarginMm($<HTMLInputElement>('opt-margin').value, pageNumbers),
    pageNumbers,
    bookmarks: $<HTMLInputElement>('opt-bookmarks').checked,
    theme: currentTheme,
  };
}

async function exportPdf(): Promise<void> {
  const base = (fileName() || 'untitled').replace(/\.(md|markdown|mdown|mkd|txt)$/i, '');
  status('Exporting PDF…');
  $<HTMLButtonElement>('btn-export').disabled = true;
  try {
    const res = await api.pdfExport({
      markdown: editor.value,
      options: readPdfOptions(),
      suggestedName: `${base}.pdf`,
      baseDir: session.path ?? undefined,
    });
    if (res.canceled) {
      status('Export canceled');
    } else if (res.error) {
      status(`Export failed: ${res.error}`, true);
    } else {
      status(`Exported → ${res.path}`);
    }
  } finally {
    $<HTMLButtonElement>('btn-export').disabled = false;
  }
}

// ---- menu actions ----------------------------------------------------------
api.onMenu((action) => {
  if (action.startsWith('open:')) {
    void openFile(action.slice('open:'.length));
    return;
  }
  switch (action) {
    case 'open':
      void openFile();
      break;
    case 'save':
      void saveFile(false);
      break;
    case 'save-as':
      void saveFile(true);
      break;
    case 'save-and-close':
      void saveFile(false).then((ok) => {
        if (ok) api.forceClose();
      });
      break;
    case 'discard-and-close':
      discardSession();
      api.forceClose();
      break;
    case 'export':
      void exportPdf();
      break;
    case 'load-sample':
      void loadSampleDocument();
      break;
  }
});

// ---- toolbar ---------------------------------------------------------------
$<HTMLButtonElement>('btn-open').addEventListener('click', () => void openFile());
$<HTMLButtonElement>('btn-save').addEventListener('click', () => void saveFile(false));
$<HTMLButtonElement>('btn-export').addEventListener('click', () => void exportPdf());

// Export settings survive restarts.
for (const id of ['opt-pagesize', 'opt-orientation', 'opt-bookmarks']) {
  $(id).addEventListener('change', persistSettings);
}
for (const id of ['opt-margin', 'opt-pagenums']) {
  $(id).addEventListener('change', () => {
    syncMarginConstraint();
    persistSettings();
  });
}

// Theme options come from the shared registry (single source of truth, keeps
// the dropdown from drifting from shared/themes.ts and doc.css blocks).
for (const t of THEMES) themeSelect.add(new Option(t.label, t.id));
themeSelect.addEventListener('change', () => {
  applyTheme(themeSelect.value);
  persistSettings();
  // Mermaid bakes colors into its SVG at render time - CSS tokens update
  // live, but diagrams need a re-render to follow the new theme.
  scheduleRender();
});

// ---- editor ----------------------------------------------------------------
// Syntax highlighting for the markdown source: the textarea's text is
// transparent and #editor-highlight (a <pre> stacked behind it, see
// styles.css) shows highlightMarkdown() output for the same text. Alignment
// relies on identical layout rules + mirrored scrollTop + the trailing-
// newline compensation inside refreshHighlight().

function refreshHighlight(): void {
  const text = editor.value;
  const html = highlightMarkdown(text);
  // Chromium draws no line box for a <pre>'s final trailing newline while the
  // textarea does: for a document ending in "\n" the layers would differ by
  // one line (and scroll out of sync) without appending one here.
  editorHighlight.innerHTML = html + (text.endsWith('\n') ? '\n' : '');
  editorHighlight.scrollTop = editor.scrollTop;
}

let highlightTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleHighlight(): void {
  if (highlightTimer) return; // throttle, not debounce: colors keep up while typing
  highlightTimer = setTimeout(() => {
    highlightTimer = null;
    refreshHighlight();
  }, 50);
}

editor.addEventListener('scroll', () => {
  editorHighlight.scrollTop = editor.scrollTop;
});

editor.addEventListener('input', () => {
  syncDirty();
  updateStats();
  scheduleRender();
  scheduleHighlight();
  persistSession();
});

editor.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const { selectionStart: s, selectionEnd: end } = editor;
    editor.setRangeText('  ', s, end, 'end');
    editor.dispatchEvent(new Event('input'));
  }
});

// Preview links: never navigate the app window (main-process will-navigate
// guards this too); http(s)/mailto links open in the system browser.
preview.addEventListener('click', (e) => {
  const a = (e.target as HTMLElement).closest('a');
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute('href') || '';
  if (/^(https?|mailto):/i.test(href)) api.openExternal(href);
});

// ---- split divider drag ----------------------------------------------------
let dragging = false;
divider.addEventListener('mousedown', () => {
  dragging = true;
  divider.classList.add('dragging');
  document.body.style.cursor = 'col-resize';
});
window.addEventListener('mousemove', (e) => {
  if (!dragging) return;
  const rect = split.getBoundingClientRect();
  const pct = ((e.clientX - rect.left) / rect.width) * 100;
  const clamped = Math.max(15, Math.min(85, pct));
  // Explicit element refs: split.children has the divider in the middle, so
  // positional destructuring would flex the divider instead of the preview.
  editorWrap.style.flex = `0 0 ${clamped}%`;
  previewWrap.style.flex = `0 0 ${100 - clamped}%`;
});
window.addEventListener('mouseup', () => {
  if (!dragging) return;
  dragging = false;
  divider.classList.remove('dragging');
  document.body.style.cursor = '';
});

// ---- drag & drop -----------------------------------------------------------
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth += 1;
  dropOverlay.classList.add('visible');
});
window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropOverlay.classList.remove('visible');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  dropOverlay.classList.remove('visible');
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  const p = api.getPathForFile(file);
  if (p) void openFile(p);
});

// Unsaved-changes guard lives ONLY in the main process (BrowserWindow 'close'
// dialog). A renderer-side beforeunload here would conflict with it: after
// the user picks "Discard", main calls forceClose+close, but beforeunload
// still sees dirty=true and Electron silently blocks the close -> window
// never closes, app.quit() hangs, `npm run dev` never returns.

// ---- init ------------------------------------------------------------------
editor.value = storedSession ? storedSession.content : DEFAULT_DOC;
restoreSettings();
// Apply the selected theme (select defaults to DEFAULT_THEME when nothing
// was stored) before the first render.
applyTheme(themeSelect.value);
syncMarginConstraint();
updateStats();
refreshHighlight(); // paint tokens before the first preview render
syncDirty();
void doRender();
window.addEventListener('unload', () => {
  if (!suppressSessionFlushOnUnload) flushSession(); // last-chance flush
});
status(
  isFirstRun
    ? 'Ready — Ctrl+O open · Ctrl+S save · Ctrl+E export PDF'
    : session.isDirty(editor.value)
      ? 'Unsaved draft recovered from last session (not yet saved to disk)'
      : `Session restored${session.path ? ` (${fileName()})` : ''}`,
);
