import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPrintPageCss,
  normalizePageMarginMm,
} from '../src/shared/pdf-print';
import { themeById } from '../src/shared/themes';

test('page margin clamping allows 0mm only when page numbers are off', () => {
  assert.equal(normalizePageMarginMm(0, false), 0);
  assert.equal(normalizePageMarginMm(2, false), 2);
  assert.equal(normalizePageMarginMm(-4, false), 0);

  assert.equal(normalizePageMarginMm(0, true), 10);
  assert.equal(normalizePageMarginMm(5, true), 10);
  assert.equal(normalizePageMarginMm(12, true), 12);
});

test('page margin clamping handles upper bound and invalid values deterministically', () => {
  assert.equal(normalizePageMarginMm(80, false), 50);
  assert.equal(normalizePageMarginMm(80, true), 50);
  assert.equal(normalizePageMarginMm(Number.NaN, true), 10);
  assert.equal(normalizePageMarginMm('', false), 0);
  assert.equal(normalizePageMarginMm('  ', true), 10);
  assert.equal(normalizePageMarginMm('15', true), 15);
  assert.equal(normalizePageMarginMm(undefined, false), 0);
  assert.equal(normalizePageMarginMm(Infinity, false), 0);
});

test('print page CSS uses orientation keyword only, never a named paper size', () => {
  const css = buildPrintPageCss({
    marginMm: 20,
    pageNumbers: true,
    theme: 'github-dark',
    orientation: 'landscape',
  });
  assert.ok(css.startsWith('@page { size: landscape;'));
  assert.ok(css.includes('background: var(--doc-bg);'));
  assert.ok(!css.includes('size: A4'));
  assert.ok(css.includes('margin: 20mm 20mm 20mm 20mm;'));
  assert.ok(css.includes('content: counter(page) " / " counter(pages);'));
  assert.ok(css.includes(`color: ${themeById('github-dark').footerColor};`));
  assert.ok(!css.includes('footerTemplate'));
});

test('print page CSS emits portrait size keyword for portrait orientation', () => {
  const css = buildPrintPageCss({
    marginMm: 20,
    pageNumbers: true,
    theme: 'github-light',
    orientation: 'portrait',
  });
  assert.ok(css.startsWith('@page { size: portrait;'));
});

test('print page CSS omits bottom-center footer content when page numbers are off', () => {
  const css = buildPrintPageCss({
    marginMm: 0,
    pageNumbers: false,
    theme: 'unknown-theme',
    orientation: 'portrait',
  });
  assert.equal(
    css,
    '@page { size: portrait; margin: 0mm 0mm 0mm 0mm; background: var(--doc-bg); }',
  );
  assert.ok(!css.includes('@bottom-center'));
  assert.equal(themeById('unknown-theme').id, themeById('github-light').id);
});

test('print page CSS re-clamps marginMm supplied over IPC even if UI was bypassed', () => {
  const css = buildPrintPageCss({
    marginMm: 1,
    pageNumbers: true,
    theme: 'github-light',
    orientation: 'portrait',
  });
  assert.ok(css.includes('margin: 10mm 10mm 10mm 10mm;'));
});
