// Shared print-page geometry rules for PDF export and toolbar constraints.
// Pure module: no Electron or DOM imports (unit-tested in Node and used in main).

import { themeById } from './themes';
import type { PdfOptions } from './types';

export const MIN_PAGE_MARGIN_MM = 0;
export const MIN_PAGE_MARGIN_WITH_NUMBERS_MM = 10;
export const MAX_PAGE_MARGIN_MM = 50;

export function normalizePageMarginMm(value: unknown, pageNumbers: boolean): number {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : NaN;
  const min = pageNumbers ? MIN_PAGE_MARGIN_WITH_NUMBERS_MM : MIN_PAGE_MARGIN_MM;
  if (!Number.isFinite(n)) return min;
  return Math.min(MAX_PAGE_MARGIN_MM, Math.max(min, n));
}

export function buildPrintPageCss(
  options: Pick<PdfOptions, 'marginMm' | 'pageNumbers' | 'theme' | 'orientation'>,
): string {
  const margin = normalizePageMarginMm(options.marginMm, options.pageNumbers);
  // Size uses the orientation keyword only: paper dimensions come from
  // printToPDF pageSize (preferCSSPageSize:false), while an explicit named
  // portrait size (e.g. size: A4) would override landscape orientation.
  const orientation = options.orientation === 'landscape' ? 'landscape' : 'portrait';
  const footer = options.pageNumbers
    ? ` @bottom-center { content: counter(page) " / " counter(pages); font-family: sans-serif; font-size: 8pt; color: ${themeById(options.theme).footerColor}; }`
    : '';
  // --doc-bg lives on html (root) per theme block, so @page inherits the themed
  // paper color and paints margins too (avoids dark body box on white margins).
  return `@page { size: ${orientation}; margin: ${margin}mm ${margin}mm ${margin}mm ${margin}mm; background: var(--doc-bg);${footer} }`;
}
