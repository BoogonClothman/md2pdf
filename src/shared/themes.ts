// Document render themes: single source of truth for the theme whitelist.
//
// Three consumers share this table:
//   - renderer: toolbar dropdown (label), data-theme attribute (id);
//   - render.ts: mermaid diagram theme (mermaidTheme) - mermaid config is JS,
//     CSS variables cannot reach it;
//   - main/export.ts: PDF page-number footer color (footerColor) - main injects
//     an @page bottom-center CSS rule for printToPDF and bakes in this color.
//
// The CSS side lives in doc.css as `html[data-theme='...']` override blocks;
// keep ids in sync with those blocks. Deliberately NO mermaid/electron imports
// here: this module is bundled into both the main process and the renderer.

/** mermaid 11 theme names we use (subset of mermaid's config union). */
export type MermaidThemeName = 'default' | 'dark' | 'neutral';

export interface ThemeDef {
  /** Value of documentElement.dataset.theme; must match the doc.css block. */
  id: string;
  /** Toolbar dropdown label. */
  label: string;
  mermaidTheme: MermaidThemeName;
  /** Color of the page-number footer text (injected @page bottom-center rule). */
  footerColor: string;
}

/** Whitelist of shipped themes. First entry is the default.
 *  Ids must match the `html[data-theme='...']` blocks in renderer/doc.css;
 *  mermaidTheme/footerColor are JS-side values: Mermaid takes a JS theme config
 *  and the footer @page rule is assembled as CSS text by main. */
export const THEMES: readonly ThemeDef[] = [
  { id: 'github-light', label: 'GitHub Light', mermaidTheme: 'default', footerColor: '#666' },
  { id: 'github-dark', label: 'GitHub Dark', mermaidTheme: 'dark', footerColor: '#8b949e' },
  { id: 'serif-print', label: 'Serif Print', mermaidTheme: 'neutral', footerColor: '#555555' },
  { id: 'vscode-dark', label: 'VS Code Dark+', mermaidTheme: 'dark', footerColor: '#8a8a8a' },
];

export const DEFAULT_THEME: string = THEMES[0].id;

/** Type guard for theme ids (stored settings, export payloads). */
export function isThemeId(v: unknown): v is string {
  return typeof v === 'string' && THEMES.some((t) => t.id === v);
}

/** Look up a theme; unknown ids fall back to the default (never throws). */
export function themeById(id: string): ThemeDef {
  return THEMES.find((t) => t.id === id) ?? THEMES[0];
}
