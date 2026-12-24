// Automated verification (run via `npm run verify`):
//   1. Exports light and dark sample PDFs (size/magic checks).
//   2. Boots the main window UI, checks themes, KaTeX geometry and security guards.
//   3. Spawns the REAL app with isolated temporary userData directories to verify
//      clean/discard close, session memory, abnormal-exit draft recovery, and real
//      close Save / Discard / Cancel plus replacement guard semantics.
// Exits 0 on success, 1 on any failure.

import { app, BrowserWindow } from 'electron';
import { spawn } from 'node:child_process';
import { readFile, stat, mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { exportToPdf } from './export';
import { applyPlatformSwitches } from './switches';
import { applySecurityPolicy } from './security';
import type { PdfOptions } from '../shared/types';
import { DEFAULT_THEME } from '../shared/themes';

applyPlatformSwitches(); // must run before app.whenReady()
applySecurityPolicy(path.join(__dirname, '../renderer'));

const OUT_DIR = path.resolve(__dirname, '../../../verify-md2pdf');

const SAMPLE = `# md2pdf verification

## Math (KaTeX)

Inline: $E = mc^2$ — display:

$$\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}$$

## Diagram (Mermaid)

\`\`\`mermaid
sequenceDiagram
  participant U as User
  participant G as GUI
  participant C as Chromium
  U->>G: Write markdown
  G->>C: printToPDF()
  C-->>U: report.pdf
\`\`\`

## Code highlighting

\`\`\`typescript
export function greet(name: string): string {
  return \`Hello, \${name}!\`;
}
\`\`\`

## Table

| Feature    | Status |
| ---------- | ------ |
| KaTeX      | ✓      |
| Mermaid    | ✓      |
| Page nums  | ✓      |

- [x] Task list item
`;

const PDF_OPTS: PdfOptions = {
  pageSize: 'A4',
  orientation: 'portrait',
  marginMm: 20,
  pageNumbers: true,
  bookmarks: true,
  theme: DEFAULT_THEME,
};

// Keep the process alive after the hidden export window is destroyed
// (without a listener, Electron auto-quits when all windows close).
app.on('window-all-closed', () => {});

async function check(cond: boolean, label: string): Promise<boolean> {
  if (cond) {
    console.log(`  PASS  ${label}`);
  } else {
    console.error(`  FAIL  ${label}`);
  }
  return cond;
}

async function main(): Promise<void> {
  await mkdir(OUT_DIR, { recursive: true });
  let ok = true;

  // ---- 1. PDF export pipeline ------------------------------------------
  const pdfPath = path.join(OUT_DIR, 'verify-output.pdf');
  const result = await exportToPdf(
    { markdown: SAMPLE, options: PDF_OPTS, suggestedName: pdfPath },
    null,
  );

  ok = await check(!result.error, `export completes without error${result.error ? ` (${result.error})` : ''}`) && ok;
  if (!result.error) {
    const st = await stat(pdfPath);
    ok = await check(st.size > 5_000, `PDF non-trivial size (${st.size} bytes)`) && ok;
    const head = (await readFile(pdfPath)).subarray(0, 5).toString('latin1');
    ok = await check(head === '%PDF-', `PDF magic bytes (${head})`) && ok;
  }

  // ---- 1b. Dark-theme export (payload theme -> export page -> footer) -----
  // Exercises the full dark chain: data-theme on the export page, mermaid
  // re-init, printBackground with a dark canvas, per-theme footer color.
  const darkPdfPath = path.join(OUT_DIR, 'verify-output-dark.pdf');
  const darkResult = await exportToPdf(
    {
      markdown: SAMPLE,
      options: { ...PDF_OPTS, theme: 'github-dark' },
      suggestedName: darkPdfPath,
    },
    null,
  );
  ok = await check(
    !darkResult.error,
    `dark-theme export completes without error${darkResult.error ? ` (${darkResult.error})` : ''}`,
  ) && ok;
  if (!darkResult.error) {
    const st = await stat(darkPdfPath);
    ok = await check(st.size > 5_000, `dark PDF non-trivial size (${st.size} bytes)`) && ok;
    const head = (await readFile(darkPdfPath)).subarray(0, 5).toString('latin1');
    ok = await check(head === '%PDF-', `dark PDF magic bytes (${head})`) && ok;
  }

  // ---- 2. GUI smoke test (real main window + screenshot) -----------------
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // In-memory partition: hermetic first-run state (fresh localStorage),
      // so content assertions don't depend on the user's real session.
      partition: 'md2pdf-verify',
    },
  });
  await win.loadFile(path.join(__dirname, '../renderer/index.html'));
  await new Promise((r) => setTimeout(r, 1500)); // let preview render

  const errors = await win.webContents.executeJavaScript(
    `window.__err || null`,
  ).catch(() => null);
  ok = await check(!errors, 'renderer has no uncaught errors') && ok;

  const hasPreview = await win.webContents.executeJavaScript(
    `document.getElementById('preview').children.length > 0`,
  );
  ok = await check(hasPreview === true, 'live preview rendered content') && ok;

  // ---- 2b. Theme switch (dropdown -> data-theme -> computed colors) -------
  const themeSwitch = await win.webContents.executeJavaScript(`(async () => {
    const sel = document.getElementById('opt-theme');
    const options = Array.from(sel.options).map(o => o.value);
    const before = getComputedStyle(document.getElementById('preview')).color;
    sel.value = 'github-dark';
    sel.dispatchEvent(new Event('change'));
    await new Promise(r => setTimeout(r, 300)); // applyTheme is sync; settle layout
    const after = getComputedStyle(document.getElementById('preview')).color;
    const editorBg = getComputedStyle(document.getElementById('editor-wrap')).backgroundColor;
    return {
      options,
      themeAttr: document.documentElement.dataset.theme,
      before, after,
      editorBg,
      stored: JSON.parse(localStorage.getItem('md2pdf.settings') || '{}').theme ?? null,
    };
  })()`);
  ok = await check(
    themeSwitch.options.length >= 4 &&
      themeSwitch.options[0] === 'github-light' &&
      themeSwitch.themeAttr === 'github-dark',
    `theme dropdown populated + data-theme applied (options=${JSON.stringify(themeSwitch.options)}, attr=${themeSwitch.themeAttr})`,
  ) && ok;
  ok = await check(
    themeSwitch.before !== themeSwitch.after &&
      themeSwitch.after === 'rgb(230, 237, 243)',
    `preview follows theme (before=${themeSwitch.before}, after=${themeSwitch.after})`,
  ) && ok;
  ok = await check(
    themeSwitch.editorBg === 'rgb(255, 255, 255)',
    `editor pane stays light under dark theme (${themeSwitch.editorBg})`,
  ) && ok;
  ok = await check(
    themeSwitch.stored === 'github-dark',
    `theme persisted to settings (${themeSwitch.stored})`,
  ) && ok;

  // ---- 3. KaTeX superscript geometry (regression: katex 0.6 CSS mismatch) --
  const sup = await win.webContents.executeJavaScript(`(() => {
    const k = document.querySelector('#preview .katex-html');
    if (!k) return { found: false };
    const base = Array.from(k.querySelectorAll('span')).find(
      s => s.children.length === 0 && s.textContent === 'c');
    const two = Array.from(k.querySelectorAll('span')).find(
      s => s.children.length === 0 && s.textContent === '2');
    if (!base || !two) return { found: false };
    const b = base.getBoundingClientRect(), t = two.getBoundingClientRect();
    return { found: true, supAbove: t.bottom <= b.bottom, delta: b.bottom - t.bottom };
  })()`);
  ok = await check(
    sup.found === true && sup.supAbove === true && sup.delta > 1,
    `KaTeX superscript sits above baseline (delta=${typeof sup.delta === 'number' ? sup.delta.toFixed(1) : 'n/a'}px)`,
  ) && ok;

  // ---- 4. Security guards (untrusted markdown must not reach remote) ----
  const nav = await win.webContents.executeJavaScript(`
    window.location.assign('https://example.com/');
    new Promise((r) => setTimeout(() => r(window.location.protocol), 700))
  `);
  ok = await check(
    nav === 'file:',
    `renderer-initiated navigation blocked (protocol=${nav})`,
  ) && ok;

  const pop = await win.webContents.executeJavaScript(`
    (() => { const w = window.open('https://example.com/');
             if (w) w.close(); return w ? 'opened' : 'denied'; })()
  `);
  ok = await check(pop === 'denied', `window.open denied (${pop})`) && ok;

  const img = await win.webContents.capturePage();
  const png = path.join(OUT_DIR, 'verify-window.png');
  await import('node:fs/promises').then((fs) => fs.writeFile(png, img.toPNG()));
  const pngSize = (await stat(png)).size;
  ok = await check(pngSize > 10_000, `window screenshot captured (${pngSize} bytes)`);

  win.destroy();

  // ---- 5. App exit + session lifecycle: spawn the REAL app (isolated userData)
  const appRoot = path.resolve(__dirname, '../..');
  const tail = (s: string): string => JSON.stringify(s.slice(-300));
  const runRealApp = (
    userDataDir: string,
    extraEnv: Record<string, string | undefined>,
    timeoutMs = 25_000,
  ): Promise<{ code: number | null; signal: string | null; timedOut: boolean; out: string }> =>
    new Promise((resolve) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_OPTIONS: '--unhandled-rejections=strict',
      };
      for (const key of [
        'MD2PDF_AUTOTEST_EXIT',
        'MD2PDF_AUTOTEST_MEMORY',
        'MD2PDF_AUTOTEST_FILE',
        'MD2PDF_AUTOTEST_FILE_2',
      ]) {
        delete env[key];
      }
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }

      const child = spawn(process.execPath, [appRoot, `--user-data-dir=${userDataDir}`], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let settled = false;
      child.stdout.on('data', (d: Buffer) => (out += d));
      child.stderr.on('data', (d: Buffer) => (out += d));
      const finish = (r: { code: number | null; signal: string | null; timedOut: boolean }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ...r, out });
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish({ code: null, signal: null, timedOut: true });
      }, timeoutMs);
      child.on('error', (e) => {
        out += `\nspawn error: ${e.message}`;
        finish({ code: null, signal: null, timedOut: false });
      });
      child.on('exit', (code, signal) => finish({ code, signal, timedOut: false }));
    });

  const testAppExit = async (mode: 'clean' | 'dirty'): Promise<{ ok: boolean; detail: string }> => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'md2pdf-exit-test-'));
    try {
      const r = await runRealApp(dir, { MD2PDF_AUTOTEST_EXIT: mode }, 15_000);
      const pass = r.code === 0 && !r.timedOut && r.out.includes('AUTOTEST');
      return {
        ok: pass,
        detail: `${mode}: exit=${r.code}${r.signal ? ` signal=${r.signal}` : ''}${r.timedOut ? ' HUNG' : ''}${pass ? '' : ` ${tail(r.out)}`}`,
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  const runSessionPhase = async (
    phase: string,
    userDataDir: string,
    probeFile?: string,
    probeFile2?: string,
  ): Promise<{ ok: boolean; detail: string }> => {
    const r = await runRealApp(userDataDir, {
      MD2PDF_AUTOTEST_MEMORY: phase,
      MD2PDF_AUTOTEST_FILE: probeFile,
      MD2PDF_AUTOTEST_FILE_2: probeFile2,
    });
    const pass = r.code === 0 && !r.timedOut;
    return {
      ok: pass,
      detail: `${phase}: exit=${r.code}${r.timedOut ? ' HUNG' : ''}${pass ? '' : ` ${tail(r.out)}`}`,
    };
  };

  const sessionTmp = await mkdtemp(path.join(os.tmpdir(), 'md2pdf-session-test-'));
  try {
    const exitClean = await testAppExit('clean');
    ok = await check(exitClean.ok, `app exits after clean close - ${exitClean.detail}`) && ok;
    const exitDirty = await testAppExit('dirty');
    ok = await check(
      exitDirty.ok,
      `app exits via discard-and-close after dirty edit (session purge + close handshake) - ${exitDirty.detail}`,
    ) && ok;

    const memDir = path.join(sessionTmp, 'memory');
    const memWrite = await runSessionPhase('write', memDir);
    const memRead = await runSessionPhase('read', memDir);
    ok = await check(
      memWrite.ok && memRead.ok,
      `session memory restores marker draft and settings across launches - write(${memWrite.detail}) read(${memRead.detail})`,
    ) && ok;

    const abruptDir = path.join(sessionTmp, 'abrupt');
    const abruptWrite = await runSessionPhase('abrupt-draft', abruptDir);
    const abruptRead = await runSessionPhase('check-abrupt-draft', abruptDir);
    ok = await check(
      abruptWrite.ok,
      `abrupt termination persists dirty draft before process exit - ${abruptWrite.detail}`,
    ) && ok;
    ok = await check(
      abruptRead.ok,
      `abnormal exit restores dirty draft with ● title and recovery notice on next launch - ${abruptRead.detail}`,
    ) && ok;

    const saveProbe = path.join(sessionTmp, 'save-probe.md');
    const saveOriginal = '第一行\r\n第二行\r\n';
    await writeFile(saveProbe, saveOriginal, 'utf8');
    const saveClose = await runSessionPhase('save-close', path.join(sessionTmp, 'save-ud'), saveProbe);
    const savedBytes = await readFile(saveProbe, 'utf8');
    const noBareLf = !savedBytes.replace(/\r\n/g, '').includes('\n');
    ok = await check(
      saveClose.ok && savedBytes.includes('SAVED-CLOSE-MARKER') && savedBytes.includes('第一行\r\n') && noBareLf,
      `dirty close -> Save writes editor snapshot to original file and preserves CRLF - ${saveClose.detail}`,
    ) && ok;

    const cancelProbe = path.join(sessionTmp, 'cancel-probe.md');
    const cancelOriginal = 'keep\r\nme\r\n';
    await writeFile(cancelProbe, cancelOriginal, 'utf8');
    const cancelClose = await runSessionPhase('cancel-close', path.join(sessionTmp, 'cancel-ud'), cancelProbe);
    ok = await check(
      cancelClose.ok && (await readFile(cancelProbe, 'utf8')) === cancelOriginal,
      `dirty close -> Cancel keeps window open, dirty state and disk file unchanged - ${cancelClose.detail}`,
    ) && ok;

    const discardProbe = path.join(sessionTmp, 'discard-probe.md');
    const discardOriginal = 'ORIGINAL-DISK\r\nSECOND\r\n';
    await writeFile(discardProbe, discardOriginal, 'utf8');
    const discardDir = path.join(sessionTmp, 'discard-ud');
    const discardClose = await runSessionPhase('discard-close', discardDir, discardProbe);
    ok = await check(
      discardClose.ok && (await readFile(discardProbe, 'utf8')) === discardOriginal,
      `dirty close -> Discard closes cleanly without writing unsaved edits to disk - ${discardClose.detail}`,
    ) && ok;
    const afterDiscard = await runSessionPhase('check-discard-clean', discardDir, discardProbe);
    ok = await check(
      afterDiscard.ok,
      `Discard close does not resurrect abandoned draft on next launch (restores clean baseline, no ●) - ${afterDiscard.detail}`,
    ) && ok;

    const replaceA = path.join(sessionTmp, 'replace-a.md');
    const replaceB = path.join(sessionTmp, 'replace-b.md');
    await writeFile(replaceA, 'CONTENT-A\n', 'utf8');
    await writeFile(replaceB, 'CONTENT-B\r\n', 'utf8');
    const replaceGuard = await runSessionPhase(
      'content-replace-guard',
      path.join(sessionTmp, 'replace-guard-ud'),
      replaceA,
      replaceB,
    );
    ok = await check(
      replaceGuard.ok,
      `real open:/Load Sample replacement guard honors Cancel and Discard (Cancel keeps old draft; Discard commits candidate and sample clears path) - ${replaceGuard.detail}`,
    ) && ok;

    const sampleSaveProbe = path.join(sessionTmp, 'sample-save-probe.md');
    const sampleSaveOriginal = 'MUST-NOT-OVERWRITE-ME\r\n';
    await writeFile(sampleSaveProbe, sampleSaveOriginal, 'utf8');
    const sampleSaveAs = await runSessionPhase(
      'sample-save-as',
      path.join(sessionTmp, 'sample-save-ud'),
      sampleSaveProbe,
    );
    ok = await check(
      sampleSaveAs.ok && (await readFile(sampleSaveProbe, 'utf8')) === sampleSaveOriginal,
      `Load Sample clears currentPath so Ctrl+S opens Save As (untitled.md) and never writes original file - ${sampleSaveAs.detail}`,
    ) && ok;

    const quotaDir = path.join(sessionTmp, 'quota-ud');
    const quotaDiscard = await runSessionPhase('discard-purge-quota', quotaDir);
    const quotaCheck = await runSessionPhase('check-no-stale-session', quotaDir);
    ok = await check(
      quotaDiscard.ok && quotaCheck.ok,
      `Discard removes stale dirty session key first even when setItem throws QuotaExceededError - ${quotaDiscard.detail} / ${quotaCheck.detail}`,
    ) && ok;
  } finally {
    await rm(sessionTmp, { recursive: true, force: true });
  }

  console.log(ok ? '\nALL CHECKS PASSED' : '\nSOME CHECKS FAILED');
  console.log(`outputs in ${OUT_DIR}`);
  app.exit(ok ? 0 : 1);
}

app.whenReady().then(() => void main()).catch((err) => {
  console.error(err);
  app.exit(1);
});
