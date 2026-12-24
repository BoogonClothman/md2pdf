// Automated verification (run via `npm run verify`):
//   1. Exports PDFs and checks magic/size PLUS pdfjs geometry: A4/Letter-landscape
//      page boxes, @page page-number footers, non-overlap under clamped margins,
//      bookmark outlines (generateTaggedPDF path), wide code/table text retention,
//      header repetition and absence of print URL suffixes; DOM print overflow.
//   2. Main window UI checks: themes, KaTeX geometry, security guards, screenshot.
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
import { MIN_PAGE_MARGIN_WITH_NUMBERS_MM } from '../shared/pdf-print';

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

interface PdfTextItem {
  str: string;
  x: number;
  y: number;
  h: number;
}

interface PdfInspection {
  numPages: number;
  pageSizes: { w: number; h: number }[];
  pageItems: PdfTextItem[][];
  outlineTitles: string[];
}

interface OutlineNodeLike {
  title: string;
  items?: OutlineNodeLike[];
}

function flattenOutlineTitles(nodes: OutlineNodeLike[] | null | undefined): string[] {
  if (!nodes) return [];
  return nodes.flatMap((n) => [n.title, ...flattenOutlineTitles(n.items)]);
}

async function inspectPdf(pdfPath: string): Promise<PdfInspection> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({
    data: Uint8Array.from(await readFile(pdfPath)),
    verbosity: 0,
  });
  try {
    const doc = await task.promise;
    const pageSizes: { w: number; h: number }[] = [];
    const pageItems: PdfTextItem[][] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const vp = page.getViewport({ scale: 1 });
      pageSizes.push({ w: vp.width, h: vp.height });
      const tc = await page.getTextContent();
      pageItems.push(
        tc.items
          .filter((item) => 'str' in item && item.str.trim().length > 0)
          .map((item) => ({
            str: (item as { str: string }).str,
            x: (item as unknown as { transform: number[] }).transform[4],
            y: (item as unknown as { transform: number[] }).transform[5],
            h: (item as unknown as { height: number }).height,
          })),
      );
    }
    const outline = (await doc.getOutline()) as unknown as OutlineNodeLike[] | null;
    return { numPages: doc.numPages, pageSizes, pageItems, outlineTitles: flattenOutlineTitles(outline) };
  } finally {
    await task.destroy();
  }
}

function isFooterItem(item: PdfTextItem): boolean {
  return item.y < 80 && /^\d+\s*\/\s*\d+$/.test(item.str.trim());
}

const STRESS_ROWS = Array.from({ length: 60 }, (_, i) => {
  const n = String(i).padStart(3, '0');
  return `| r${n} | c2v | c3v | c4v | c5v | c6v | c7v | c8v | c9v | K${n} |`;
}).join('\n');

const LONG_CODE_LINE = `const s = "${'aB3dEf9z'.repeat(36)}LONGCODETAIL";`;

const PAGINATION_STRESS_MD = [
  '# Pagination Geometry Fixture',
  '',
  '## Long Code Block',
  '',
  '```js',
  LONG_CODE_LINE,
  ...Array.from({ length: 90 }, (_, i) => `console.log(${i}, "row-${i}");`),
  '// LASTCODEMARK',
  '```',
  '',
  '## Wide and Long Table',
  '',
  '| HD1 | HD2 | HD3 | HD4 | HD5 | HD6 | HD7 | HD8 | HD9 | HD10 |',
  '|---|---|---|---|---|---|---|---|---|---|',
  STRESS_ROWS,
  '',
  '## Links And Tail',
  '',
  `[普通链接](https://example.com/${'abc'.repeat(80)})`,
  '',
  ...Array.from({ length: 15 }, (_, i) => `Paragraph ${i + 1}: ordinary body text for pagination flow and widow control.`),
  '',
  'ENDOFDOCMARK',
].join('\n');

const TINY_MARGIN_MD = Array.from(
  { length: 90 },
  (_, i) => `Line ${i + 1} body text for footer non-overlap verification under tight page margins.`,
).join('\n\n');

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

  // ---- 1c. PDF geometry, bookmarks, pagination & footer non-overlap -------
  if (!result.error) {
    const baseInfo = await inspectPdf(pdfPath);
    const s0 = baseInfo.pageSizes[0];
    ok = await check(
      baseInfo.numPages >= 1 && Math.abs(s0.w - 595.28) < 3 && Math.abs(s0.h - 841.89) < 3,
      `A4 portrait MediaBox matches paper size (${s0.w.toFixed(1)} x ${s0.h.toFixed(1)} pt)`,
    ) && ok;
    ok = await check(
      baseInfo.outlineTitles.includes('md2pdf verification') &&
        baseInfo.outlineTitles.includes('Math (KaTeX)') &&
        baseInfo.outlineTitles.includes('Code highlighting'),
      `bookmarks:true produces nested heading outline via tagged PDF (entries=${baseInfo.outlineTitles.length})`,
    ) && ok;
    const p1Footer = baseInfo.pageItems[0].filter(isFooterItem);
    const p1Body = baseInfo.pageItems[0].filter((i) => !isFooterItem(i));
    const footerOk =
      p1Footer.length >= 1 &&
      p1Body.length > 0 &&
      Math.max(...p1Footer.map((i) => i.y + i.h)) < Math.min(...p1Body.map((i) => i.y));
    ok = await check(footerOk, `page-number footer renders inside bottom margin without touching body text`) && ok;
  }

  if (!darkResult.error) {
    const darkInfo = await inspectPdf(darkPdfPath);
    const darkFooter = darkInfo.pageItems[0].filter(isFooterItem);
    ok = await check(
      darkFooter.length >= 1 && darkInfo.pageItems[0].some((i) => i.str.includes('md2pdf verification')),
      `dark theme @page margin-box page number renders (${darkFooter.map((i) => i.str.trim()).join(',')})`,
    ) && ok;
  }

  const landscapePdfPath = path.join(OUT_DIR, 'verify-letter-landscape.pdf');
  const landscapeRes = await exportToPdf(
    {
      markdown: SAMPLE,
      options: { ...PDF_OPTS, pageSize: 'Letter', orientation: 'landscape', bookmarks: false },
      suggestedName: landscapePdfPath,
    },
    null,
  );
  ok = await check(!landscapeRes.error, `Letter landscape export completes (${landscapeRes.error ?? 'ok'})`) && ok;
  if (!landscapeRes.error) {
    const lInfo = await inspectPdf(landscapePdfPath);
    const ls = lInfo.pageSizes[0];
    ok = await check(
      Math.abs(ls.w - 792) < 3 && Math.abs(ls.h - 612) < 3,
      `Letter landscape MediaBox is 792 x 612 pt despite injected @page (${ls.w.toFixed(1)} x ${ls.h.toFixed(1)} pt)`,
    ) && ok;
    ok = await check(
      lInfo.outlineTitles.length === 0,
      `bookmarks:false produces no PDF outline (entries=${lInfo.outlineTitles.length})`,
    ) && ok;
  }

  const stressPdfPath = path.join(OUT_DIR, 'verify-pagination-stress.pdf');
  const stressRes = await exportToPdf(
    { markdown: PAGINATION_STRESS_MD, options: PDF_OPTS, suggestedName: stressPdfPath },
    null,
  );
  ok = await check(!stressRes.error, `pagination stress export completes (${stressRes.error ?? 'ok'})`) && ok;
  if (!stressRes.error) {
    const st = await inspectPdf(stressPdfPath);
    const pageStrings = st.pageItems.map((items) => items.map((i) => i.str).join(''));
    const compactAll = pageStrings.join('').replace(/\s+/g, '');
    const missingRowTokens: string[] = [];
    for (let i = 0; i < 60; i++) {
      const tok = `K${String(i).padStart(3, '0')}`;
      if (!compactAll.includes(tok)) missingRowTokens.push(tok);
    }
    ok = await check(
      st.numPages >= 3 && missingRowTokens.length === 0,
      `all 60 rows and last table column survive to PDF across pages (pages=${st.numPages}, missing=${missingRowTokens.join(',') || 'none'})`,
    ) && ok;
    ok = await check(
      compactAll.includes('LONGCODETAIL') && compactAll.includes('LASTCODEMARK') && compactAll.includes('ENDOFDOCMARK'),
      `long code line tail and end-of-document sentinels are present (no silent right/bottom clipping)`,
    ) && ok;
    const headerPages = pageStrings.filter((s) => s.includes('HD10')).length;
    ok = await check(
      headerPages >= 2,
      `long table repeats its thead header on subsequent pages (${headerPages} pages contain HD10)`,
    ) && ok;
    ok = await check(
      !compactAll.includes('abcabcabcabc'),
      `print does not append long raw URL strings after links`,
    ) && ok;
    ok = await check(
      st.outlineTitles.includes('Pagination Geometry Fixture') && st.outlineTitles.includes('Wide and Long Table'),
      `stress PDF outline includes H1 and H2 headings (${st.outlineTitles.slice(0, 4).join(' | ')})`,
    ) && ok;
  }

  const tinyMarginPdfPath = path.join(OUT_DIR, 'verify-tiny-margin.pdf');
  const tinyMarginRes = await exportToPdf(
    {
      markdown: TINY_MARGIN_MD,
      options: { ...PDF_OPTS, marginMm: 0, pageNumbers: true },
      suggestedName: tinyMarginPdfPath,
    },
    null,
  );
  ok = await check(!tinyMarginRes.error, `tiny-margin export completes (${tinyMarginRes.error ?? 'ok'})`) && ok;
  if (!tinyMarginRes.error) {
    const tm = await inspectPdf(tinyMarginPdfPath);
    const f = tm.pageItems[0].filter(isFooterItem);
    const b = tm.pageItems[0].filter((i) => !isFooterItem(i));
    const minClearancePt = MIN_PAGE_MARGIN_WITH_NUMBERS_MM / 25.4 * 72;
    const separated =
      f.length >= 1 &&
      b.length > 0 &&
      Math.max(...f.map((i) => i.y + i.h)) < Math.min(...b.map((i) => i.y)) &&
      Math.min(...b.map((i) => i.y)) >= minClearancePt - 2;
    ok = await check(
      separated,
      `marginMm=0 with pageNumbers clamps bottom margin to ${MIN_PAGE_MARGIN_WITH_NUMBERS_MM}mm; footer and full-page body stay disjoint`,
    ) && ok;
  }

  const noNumsPdfPath = path.join(OUT_DIR, 'verify-margin0-no-pagenums.pdf');
  const noNumsRes = await exportToPdf(
    {
      markdown: TINY_MARGIN_MD,
      options: { ...PDF_OPTS, marginMm: 0, pageNumbers: false },
      suggestedName: noNumsPdfPath,
    },
    null,
  );
  if (!noNumsRes.error) {
    const nn = await inspectPdf(noNumsPdfPath);
    ok = await check(
      nn.pageItems[0].filter(isFooterItem).length === 0,
      `marginMm=0 with pageNumbers:false keeps 0mm margin and emits no page-number footer`,
    ) && ok;
  } else {
    ok = await check(false, `margin0 no-page-numbers export failed (${noNumsRes.error})`) && ok;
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

  // ---- 3b. DOM layout under print media: no horizontal overflow ----------
  const prevEditorValue = await win.webContents.executeJavaScript(`document.getElementById('editor').value`);
  await win.webContents.executeJavaScript(`
    (() => {
      const ed = document.getElementById('editor');
      ed.value = ${JSON.stringify(PAGINATION_STRESS_MD)};
      ed.dispatchEvent(new Event('input'));
      return true;
    })()`);
  const stressRendered = await (async () => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const rows = await win.webContents.executeJavaScript(
        `document.querySelectorAll('#preview table tbody tr').length`,
      );
      if (rows >= 60) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })();
  ok = await check(stressRendered, `stress table rendered into preview DOM`) && ok;

  const printableWidthPx = Math.round(((210 - 40) / 25.4) * 96);
  let overflowInfo: { count: number; offenders: string[]; fontSize: string } = {
    count: -1,
    offenders: ['measurement did not run'],
    fontSize: '',
  };
  try {
    if (!win.webContents.debugger.isAttached()) win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
      width: printableWidthPx,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { media: 'print' });
    await new Promise((r) => setTimeout(r, 200));
    overflowInfo = await win.webContents.executeJavaScript(`(() => {
      const art = document.getElementById('preview');
      const cs = getComputedStyle(art);
      const contentWidth = art.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const left = art.getBoundingClientRect().left + parseFloat(cs.paddingLeft);
      const offenders = [];
      for (const el of art.querySelectorAll('pre, table')) {
        const r = el.getBoundingClientRect();
        if (el.scrollWidth > el.clientWidth + 2 || r.right > left + contentWidth + 2 || r.left < left - 2) {
          offenders.push(el.tagName + '(scroll=' + el.scrollWidth + '/' + el.clientWidth + ',right=' + Math.round(r.right - left) + '/' + Math.round(contentWidth) + ')');
        }
      }
      return { count: offenders.length, offenders: offenders.slice(0, 5), fontSize: cs.fontSize };
    })()`);
  } finally {
    try {
      await win.webContents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { media: 'screen' });
      if (win.webContents.debugger.isAttached()) win.webContents.debugger.detach();
    } catch {
      /* window teardown must still proceed */
    }
    await win.webContents.executeJavaScript(`
      (() => {
        const ed = document.getElementById('editor');
        ed.value = ${JSON.stringify(prevEditorValue)};
        ed.dispatchEvent(new Event('input'));
        return true;
      })()`).catch(() => {});
    await new Promise((r) => setTimeout(r, 350));
  }
  ok = await check(
    stressRendered && overflowInfo.count === 0 && overflowInfo.fontSize === '15px',
    `print-media DOM has zero horizontal overflow on pre/table and matches screen font size (offenders=${overflowInfo.offenders.join(', ') || 'none'}, fontSize=${overflowInfo.fontSize})`,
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
  ok = await check(pngSize > 10_000, `window screenshot captured (${pngSize} bytes)`) && ok;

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
